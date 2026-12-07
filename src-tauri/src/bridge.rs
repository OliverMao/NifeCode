// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 OliverMao — NifeCode, 见仓库根目录 LICENSE
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::mpsc::Sender;
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager, State};

pub const PORT: u16 = 7317;

#[derive(Default)]
pub struct BridgeState(
    pub Mutex<serde_json::Value>,
    /// /save 等待前端回结果用的通道（同一时刻只允许一个保存请求）
    pub Mutex<Option<Sender<serde_json::Value>>>,
);

#[tauri::command]
pub fn bridge_set_state(st: State<BridgeState>, state: serde_json::Value) {
    *st.0.lock().unwrap() = state;
}

/// 前端保存完（或失败）后把结果送回这里，HTTP 那边才回包
#[tauri::command]
pub fn bridge_save_result(st: State<BridgeState>, res: serde_json::Value) {
    if let Some(tx) = st.1.lock().unwrap().take() {
        let _ = tx.send(res);
    }
}

pub fn spawn(app: AppHandle) {
    std::thread::spawn(move || {
        let listener = match TcpListener::bind(("127.0.0.1", PORT)) {
            Ok(l) => l,
            Err(e) => {
                eprintln!("[bridge] 端口 {PORT} 绑定失败：{e}");
                return;
            }
        };
        for stream in listener.incoming().flatten() {
            let app = app.clone();
            std::thread::spawn(move || {
                let _ = handle(stream, app);
            });
        }
    });
}

fn find(hay: &[u8], needle: &[u8]) -> Option<usize> {
    hay.windows(needle.len()).position(|w| w == needle)
}

/// 返回 (body 起始位置, body 长度)；请求头不完整时返回 None
fn parse_head(buf: &[u8]) -> Option<(usize, usize)> {
    let pos = find(buf, b"\r\n\r\n")?;
    let head = String::from_utf8_lossy(&buf[..pos]).to_ascii_lowercase();
    let cl = head
        .lines()
        .find_map(|l| {
            l.strip_prefix("content-length:")
                .and_then(|v| v.trim().parse::<usize>().ok())
        })
        .unwrap_or(0);
    if buf.len() < pos + 4 + cl {
        return None;
    }
    Some((pos + 4, cl))
}

fn handle(mut stream: TcpStream, app: AppHandle) -> std::io::Result<()> {
    let mut buf = Vec::new();
    let mut tmp = [0u8; 8192];

    let (start, content_len) = loop {
        if let Some(v) = parse_head(&buf) {
            break v;
        }
        match stream.read(&mut tmp) {
            Ok(0) => break (0, 0),
            Ok(n) => buf.extend_from_slice(&tmp[..n]),
            Err(_) => return Ok(()),
        }
    };

    if start == 0 {
        return respond(&mut stream, 400, "bad request");
    }

    let head = String::from_utf8_lossy(&buf[..start]).to_string();
    let end = (start + content_len).min(buf.len());
    let body = &buf[start..end];

    let mut req = head.lines().next().unwrap_or("").split_whitespace();
    let method = req.next().unwrap_or("");
    let path = req.next().unwrap_or("/");

    // GET 没 body 是正常的（/state），POST 没 body 说明调用方写错了
    let json: serde_json::Value = if body.is_empty() {
        if method == "GET" {
            serde_json::Value::Null
        } else {
            return respond(&mut stream, 400, "请求体为空");
        }
    } else {
        match serde_json::from_slice(body) {
            Ok(v) => v,
            Err(e) => {
                eprintln!(
                    "[bridge] JSON 解析失败: {e} (cl={content_len} buflen={} start={start})",
                    buf.len()
                );
                // 别悄悄吃掉：body 写错（比如 GBK 编码带着中文）必须让调用方看见
                return respond(
                    &mut stream,
                    400,
                    "请求体不是合法 JSON（含中文时请以 UTF-8 写入临时文件）",
                );
            }
        }
    };

    // 视频预览走独立的流式出口：一次播放会发很多 Range 请求，别把它们写进日志
    if method == "GET" && path.starts_with("/media?") {
        return serve_media(&mut stream, &head, path);
    }

    eprintln!("[bridge] {method} {path}");

    match (method, path) {
        ("GET", "/state") => {
            let st = app.state::<BridgeState>();
            let v = st.0.lock().unwrap().clone();
            return respond_json(&mut stream, 200, &v);
        }
        ("POST", "/open") => {
            if let Err(e) = app.emit("bridge:open", json.clone()) {
                eprintln!("[bridge] emit open 失败: {e}");
            }
        }
        ("POST", "/diff") => {
            if let Err(e) = app.emit("bridge:diff", json.clone()) {
                eprintln!("[bridge] emit diff 失败: {e}");
            }
        }
        ("POST", "/save") => {
            // 别先回 ok 再偷偷失败：在这儿等前端把真正写盘的结果送回来
            let (tx, rx) = std::sync::mpsc::channel();
            *app.state::<BridgeState>().1.lock().unwrap() = Some(tx);
            if let Err(e) = app.emit("bridge:save", json.clone()) {
                eprintln!("[bridge] emit save 失败: {e}");
            }
            return match rx.recv_timeout(std::time::Duration::from_secs(60)) {
                Ok(v) => respond_json(&mut stream, 200, &v),
                Err(_) => respond(&mut stream, 504, "等待前端保存结果超时（60 秒）"),
            };
        }
        ("POST", "/workspace") => {
            if let Err(e) = app.emit("bridge:workspace", json.clone()) {
                eprintln!("[bridge] emit workspace 失败: {e}");
            }
        }
        ("GET", p) if p.starts_with("/media?") => return serve_media(&mut stream, &head, p),
        _ => return respond(&mut stream, 404, "not found"),
    }
    respond_json(&mut stream, 200, &serde_json::json!({ "ok": true }))
}

fn respond(stream: &mut TcpStream, code: u16, msg: &str) -> std::io::Result<()> {
    let body = format!("{{\"ok\":false,\"error\":\"{msg}\"}}");
    let resp = format!(
        "HTTP/1.1 {code} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    stream.write_all(resp.as_bytes())
}

fn respond_json(stream: &mut TcpStream, code: u16, v: &serde_json::Value) -> std::io::Result<()> {
    let body = v.to_string();
    let resp = format!(
        "HTTP/1.1 {code} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    stream.write_all(resp.as_bytes())
}

// ---------- 视频预览：/media 流式出口 ----------

/// `%E4%B8%AD` / `%20` → 原字符。`+` 不当空格（路径里真的有 +，前端用 encodeURIComponent 也不会发 +）
fn urldecode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(b.len());
    let hex = |c: u8| (c as char).to_digit(16).map(|d| d as u8);
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let (Some(h), Some(l)) = (hex(b[i + 1]), hex(b[i + 2])) {
                out.push(h * 16 + l);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}

/// 只支持单段 Range（浏览器拖进度条就是这种）：`bytes=100-200`、`bytes=100-`、`bytes=-200`
fn parse_range(v: &str, size: u64) -> Option<(u64, u64)> {
    if size == 0 {
        return None;
    }
    let rest = v.trim().strip_prefix("bytes=")?;
    let (a, b) = rest.split_once('-')?;
    if a.is_empty() {
        let n: u64 = b.trim().parse().ok()?;
        if n == 0 {
            return None;
        }
        Some((size.saturating_sub(n), size - 1))
    } else {
        let start: u64 = a.trim().parse().ok()?;
        let end = if b.trim().is_empty() {
            size - 1
        } else {
            b.trim().parse::<u64>().ok()?.min(size - 1)
        };
        if start > end {
            return None;
        }
        Some((start, end))
    }
}

fn media_type(path: &str) -> &'static str {
    let ext = path.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    match ext.as_str() {
        "mp4" | "m4v" => "video/mp4",
        "webm" => "video/webm",
        "ogv" | "ogg" => "video/ogg",
        "mov" => "video/quicktime",
        "mkv" => "video/x-matroska",
        "avi" => "video/x-msvideo",
        _ => "application/octet-stream",
    }
}

/// 远端文件大小缓存（host:port:path → 大小）：一次播放会发好几个 Range，
/// 每次都去 ssh 问一遍大小，在 200ms RTT 的链路上光确认大小就要多等好几拍
fn size_cache() -> &'static std::sync::Mutex<std::collections::HashMap<String, (u64, std::time::Instant)>> {
    static CACHE: std::sync::OnceLock<std::sync::Mutex<std::collections::HashMap<String, (u64, std::time::Instant)>>> =
        std::sync::OnceLock::new();
    CACHE.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
}

fn remote_size(host: &str, port: u16, path: &str) -> Option<u64> {
    let key = format!("{host}:{port}:{path}");
    if let Some((size, at)) = size_cache().lock().ok()?.get(&key) {
        if at.elapsed() < std::time::Duration::from_secs(60) {
            return Some(*size);
        }
    }
    let out = crate::fsops::ssh_exec(host, port, &format!("wc -c < {}", crate::fsops::shq(path))).ok()?;
    let size = String::from_utf8_lossy(&out).trim().parse::<u64>().ok()?;
    let mut g = size_cache().lock().ok()?;
    if g.len() > 200 {
        g.clear(); // 看过的视频多到这种程度了，重头算比无限长大强
    }
    g.insert(key, (size, std::time::Instant::now()));
    Some(size)
}

/// 视频/音频预览的出口：本地直接读盘、远端跑一条 ssh 只吐需要的那一段。
/// 支持 Range，所以拖进度条只传那一块，不会把整个文件背到内存里。
fn serve_media(stream: &mut TcpStream, head: &str, target: &str) -> std::io::Result<()> {
    let query = target.splitn(2, '?').nth(1).unwrap_or("");
    let mut path = String::new();
    let mut host: Option<String> = None;
    let mut port: u16 = 22;
    for kv in query.split('&') {
        let mut it = kv.splitn(2, '=');
        let k = it.next().unwrap_or("");
        let v = urldecode(it.next().unwrap_or(""));
        match k {
            "path" => path = v,
            "host" if !v.is_empty() => host = Some(v),
            "port" => port = v.parse().unwrap_or(22),
            _ => {}
        }
    }
    if path.is_empty() {
        return respond(stream, 400, "缺少 path 参数");
    }

    let size = match &host {
        None => std::fs::metadata(&path).map(|m| m.len()),
        Some(h) => remote_size(h, port, &path).ok_or_else(|| std::io::Error::other("无法读取远端文件大小")),
    };
    let size = match size {
        Ok(s) => s,
        Err(e) => return respond(stream, 404, &format!("打开失败：{e}")),
    };

    let range = head
        .lines()
        .find_map(|l| l.to_ascii_lowercase().strip_prefix("range:").map(|v| v.to_string()));
    let (start, end, code) = match range.as_deref().and_then(|v| parse_range(v, size)) {
        Some((s, e)) => (s, e, "206 Partial Content"),
        // 有 Range 但解析不出来 / 超出文件末尾：回 416，浏览器会自己退回去重请求
        None if range.is_some() && size > 0 => {
            let resp = format!(
                "HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */{size}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            );
            return stream.write_all(resp.as_bytes());
        }
        None => (0, size.saturating_sub(1), "200 OK"),
    };
    let len = if size == 0 { 0 } else { end - start + 1 };

    let hdr = format!(
        "HTTP/1.1 {code}\r\nContent-Type: {}\r\nContent-Length: {len}\r\nContent-Range: bytes {start}-{end}/{size}\r\nAccept-Ranges: bytes\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n",
        media_type(&path)
    );
    stream.write_all(hdr.as_bytes())?;
    if size == 0 {
        return Ok(());
    }

    match &host {
        None => {
            use std::io::{Read, Seek, SeekFrom};
            let mut f = std::fs::File::open(&path)?;
            f.seek(SeekFrom::Start(start))?;
            // 客户端关掉/拖走的时候写会失败，直接退出就行（文件句柄自己会关）
            match std::io::copy(&mut f.take(len), stream) {
                Ok(_) => Ok(()),
                Err(_) => Ok(()),
            }
        }
        Some(h) => {
            // 只传要的那一段：整文件就直接 cat，否则从 start+1 字节起切 len 字节
            let cmd = if start == 0 && len == size {
                format!("cat -- {}", crate::fsops::shq(&path))
            } else {
                format!(
                    "tail -c +{} -- {} | head -c {len}",
                    start + 1,
                    crate::fsops::shq(&path)
                )
            };
            let mut child = match crate::fsops::ssh_command(h, port)
                // 视频/图片本身就是压缩过的：再压一遍只是白烧远端 CPU
                .arg("-o")
                .arg("Compression=no")
                .arg(h)
                .arg(cmd)
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::null())
                .spawn()
            {
                Ok(c) => c,
                Err(e) => return respond(stream, 500, &format!("无法启动 ssh：{e}")),
            };
            let copied = match child.stdout.take() {
                Some(mut out) => std::io::copy(&mut out, stream).is_ok(),
                None => false,
            };
            // 播放器拖走/关掉时要把 ssh 收掉，否则每拖一下就漏一个进程
            let _ = child.kill();
            let _ = child.wait();
            let _ = copied;
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_full_request() {
        let req = b"POST /open HTTP/1.1\r\nContent-Length: 5\r\n\r\nhello";
        let (start, len) = parse_head(req).expect("应能解析");
        assert_eq!(len, 5);
        assert_eq!(&req[start..start + len], b"hello");
    }

    #[test]
    fn incomplete_head_returns_none() {
        assert!(parse_head(b"POST /open HTTP/1.1\r\n").is_none());
    }

    #[test]
    fn partial_body_returns_none() {
        let req = b"POST /open HTTP/1.1\r\nContent-Length: 50\r\n\r\nhi";
        assert!(parse_head(req).is_none());
    }

    #[test]
    fn get_without_body() {
        let req = b"GET /state HTTP/1.1\r\nHost: x\r\n\r\n";
        let (start, len) = parse_head(req).unwrap();
        assert_eq!(len, 0);
        assert_eq!(start, req.len());
    }

    #[test]
    fn range_headers() {
        let size = 1000u64;
        assert_eq!(parse_range("bytes=0-", size), Some((0, 999)));
        assert_eq!(parse_range("bytes=100-199", size), Some((100, 199)));
        assert_eq!(parse_range("bytes=-50", size), Some((950, 999)));
        // 末尾写超了：夹到最后一个字节（浏览器会按 Content-Range 算）
        assert_eq!(parse_range("bytes=900-99999", size), Some((900, 999)));
        // 越界 / 语法不对 / 空文件：一律当不可满足（回 416）
        assert_eq!(parse_range("bytes=2000-3000", size), None);
        assert_eq!(parse_range("bytes=x-y", size), None);
        assert_eq!(parse_range("items=0-1", size), None);
        assert_eq!(parse_range("bytes=0-", 0), None);
    }

    #[test]
    fn urldecode_paths() {
        assert_eq!(urldecode("D%3A%2Fa%20b%2Fc.txt"), "D:/a b/c.txt");
        assert_eq!(urldecode("%E4%B8%AD%E6%96%87.log"), "中文.log");
        // 路径里的 + 就是加号，不是空格
        assert_eq!(urldecode("a+b%2Bc"), "a+b+c");
        // 残缺的 % 序列原样留着，不要吞字符
        assert_eq!(urldecode("100%zz"), "100%zz");
    }
}
