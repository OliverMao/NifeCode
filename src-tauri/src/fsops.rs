// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 OliverMao — NifeCode, 见仓库根目录 LICENSE
use base64::Engine;
use serde::Serialize;
use std::process::Command;

const B64: base64::engine::GeneralPurpose = base64::engine::general_purpose::STANDARD;

#[derive(Serialize)]
pub struct Entry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
}

#[derive(Serialize)]
pub struct ReadFile {
    pub content: String,
    pub mtime: u64,
    pub size: u64,        // 字节数（前端给大文件预览显示用）
    pub encoding: String, // 猜出来的编码，保存时按它写回去
    pub huge: bool,       // 大于 8MB：前端以只读方式打开
    pub binary: bool,     // 看起来是二进制：前端要像 VS Code 那样问一句"仍然打开吗"
    pub truncated: bool,  // 超过调用方给的 max_bytes：只回了大小，没传内容
}

/// 像不像二进制：开头 8KB 里有 NUL，或者控制字符超过 10%（GBK/UTF-8 的高位字节不算）
pub(crate) fn looks_binary(bytes: &[u8]) -> bool {
    let head = &bytes[..bytes.len().min(8192)];
    if head.contains(&0) {
        return true;
    }
    let bad = head
        .iter()
        .filter(|b| **b < 0x09 || (**b > 0x0d && **b < 0x20) || **b == 0x7f)
        .count();
    !head.is_empty() && bad * 10 > head.len()
}

/// 文本解码。forced 是用户手动指定的编码（重新打开时用）
pub(crate) fn decode_bytes(bytes: &[u8], forced: Option<&str>) -> (String, String) {
    // 先看 BOM，这个最权威
    if forced.is_none() {
        if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
            return (String::from_utf8_lossy(&bytes[3..]).to_string(), "utf-8".into());
        }
        if bytes.starts_with(&[0xFF, 0xFE]) {
            let (s, _, _) = encoding_rs::UTF_16LE.decode(&bytes[2..]);
            return (s.to_string(), "utf-16le".into());
        }
        if bytes.starts_with(&[0xFE, 0xFF]) {
            let (s, _, _) = encoding_rs::UTF_16BE.decode(&bytes[2..]);
            return (s.to_string(), "utf-16be".into());
        }
    }
    if let Some(label) = forced {
        let enc = encoding_rs::Encoding::for_label(label.as_bytes()).unwrap_or(encoding_rs::UTF_8);
        let (s, _, _) = enc.decode(bytes);
        return (s.to_string(), enc.name().to_lowercase());
    }
    if let Ok(s) = std::str::from_utf8(bytes) {
        return (s.to_string(), "utf-8".into());
    }
    // 不是合法 UTF-8：中文 Windows 上基本都是 GBK（GB18030 超集，顺手也认了）
    let (s, _, gbk_bad) = encoding_rs::GBK.decode(bytes);
    if !gbk_bad {
        return (s.to_string(), "gbk".into());
    }
    (String::from_utf8_lossy(bytes).to_string(), "utf-8".into())
}

pub(crate) fn encode_text(text: &str, encoding: &str) -> Result<Vec<u8>, String> {
    match encoding {
        "gbk" => {
            let (bytes, _, bad) = encoding_rs::GBK.encode(text);
            if bad {
                return Err("内容包含 GBK 无法表示的字符，请改用 UTF-8 保存".into());
            }
            Ok(bytes.into_owned())
        }
        "utf-16le" => {
            let mut out = vec![0xFF, 0xFE];
            for u in text.encode_utf16() {
                out.extend_from_slice(&u.to_le_bytes());
            }
            Ok(out)
        }
        "utf-16be" => {
            let mut out = vec![0xFE, 0xFF];
            for u in text.encode_utf16() {
                out.extend_from_slice(&u.to_be_bytes());
            }
            Ok(out)
        }
        _ => Ok(text.as_bytes().to_vec()),
    }
}

pub(crate) fn shq(s: &str) -> String {
    format!("'{}'", s.replace('\'', r"'\''"))
}

fn mtime_ms(m: &std::fs::Metadata) -> u64 {
    m.modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

// 每台机器用的私钥（可选，-i）。必须按「主机+端口」分开存：
// 同一个 IP 不同端口可能是两台机器（端口转发），各自一把 key，共用一个全局值就会拿错钥匙
static IDENTITY: std::sync::OnceLock<std::sync::Mutex<std::collections::HashMap<String, String>>> =
    std::sync::OnceLock::new();

fn identities() -> &'static std::sync::Mutex<std::collections::HashMap<String, String>> {
    IDENTITY.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
}

fn ident_key(target: &str, port: u16) -> String {
    format!("{}:{}", target.to_lowercase(), port)
}

/// 断开连接时把常驻通道里的 ssh 进程收掉
#[tauri::command]
pub async fn ssh_close() {
    crate::session::close_all();
}

#[tauri::command]
pub fn ssh_set_identity(target: String, port: u16, key: Option<String>) {
    let slot = ident_key(&target, port);
    let mut g = identities().lock().unwrap();
    match key.filter(|k| !k.trim().is_empty()) {
        Some(k) => {
            g.insert(slot, k);
        }
        None => {
            g.remove(&slot);
        }
    }
}

pub(crate) fn current_identity(target: &str, port: u16) -> Option<String> {
    identities().lock().unwrap().get(&ident_key(target, port)).cloned()
}

/// NifeCode 自己的 known_hosts。不跟系统 %USERPROFILE%\.ssh\known_hosts 混用：
/// 系统那份被 Xshell / git / 其它终端共用，任一边改一条都会波及另一边
fn our_known_hosts() -> Option<std::path::PathBuf> {
    let home = std::env::var("USERPROFILE").or_else(|_| std::env::var("HOME")).ok()?;
    Some(std::path::PathBuf::from(home).join(".ssh").join("nifecode_known_hosts"))
}

/// 这条记录在 known_hosts 里的名字：22 端口写 host，其它端口写 [host]:port（跟 ssh 自己的写法一致）
fn host_alias(target: &str, port: u16) -> String {
    if port == 22 {
        target.to_string()
    } else {
        format!("[{target}]:{port}")
    }
}

/// 指纹相关的 ssh 参数。执行通道 / 终端 / 端口转发三处都要带上，
/// 否则同一个主机在不同通道里各存一份指纹、互相看不见
pub(crate) fn known_host_args(target: &str, port: u16) -> Vec<String> {
    let Some(kh) = our_known_hosts() else { return Vec::new() };
    if let Some(dir) = kh.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    vec![
        "-o".into(),
        format!("UserKnownHostsFile={}", kh.to_string_lossy().replace('\\', "/")),
        "-o".into(),
        // 同名 IP 换端口/换机器也能连：指纹按「主机:端口」分开存
        format!("HostKeyAlias={}", host_alias(target, port)),
        "-o".into(),
        // 再按 IP 存一条会跟「同 IP 不同端口的另一台机器」撞车
        "CheckHostIP=no".into(),
    ]
}

/// 删掉我们自己 known_hosts 里 host:port 那一条（机器重装、同 IP 换了端口/机器时，
/// ssh 会报 "REMOTE HOST IDENTIFICATION HAS CHANGED" 直接拒绝连接）
#[tauri::command]
pub fn ssh_forget_host(target: String, port: u16) -> Result<(), String> {
    let kh = our_known_hosts().ok_or("找不到 HOME 目录")?;
    if !kh.exists() {
        return Ok(()); // 没有记录，本来就不该冲突
    }
    let mut c = Command::new("ssh-keygen");
    crate::proc::hide_console(&mut c);
    // -R 既能删明文条目，也能删 hashed 条目（HashKnownHosts 开着时）
    let out = c
        .arg("-R")
        .arg(host_alias(&target, port))
        .arg("-f")
        .arg(&kh)
        .output()
        .map_err(|e| format!("无法调用 ssh-keygen：{e}"))?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
    }
    Ok(())
}

// ---------- 密码：存 Windows 凭据管理器（DPAPI 保护），不落 localStorage ----------
const KEYRING_SERVICE: &str = "dev.nife.code";

fn cred_user(target: &str, port: u16) -> String {
    format!("{target}#{port}")
}

pub(crate) fn lookup_password(target: &str, port: u16) -> Option<String> {
    keyring::Entry::new(KEYRING_SERVICE, &cred_user(target, port))
        .ok()
        .and_then(|e| e.get_password().ok())
}

#[tauri::command]
pub async fn ssh_has_password(target: String, port: u16) -> bool {
    lookup_password(&target, port).is_some()
}

#[tauri::command]
pub async fn ssh_save_password(target: String, port: u16, password: String) -> Result<(), String> {
    let entry = keyring::Entry::new(KEYRING_SERVICE, &cred_user(&target, port))
        .map_err(|e| format!("打开凭据存储失败：{e}"))?;
    if password.is_empty() {
        let _ = entry.delete_credential();
        return Ok(());
    }
    entry
        .set_password(&password)
        .map_err(|e| format!("保存密码到 Windows 凭据管理器失败：{e}"))
}

#[tauri::command]
pub async fn ssh_forget_password(target: String, port: u16) {
    if let Ok(e) = keyring::Entry::new(KEYRING_SERVICE, &cred_user(&target, port)) {
        let _ = e.delete_credential();
    }
}

/// 有密码就走 SSH_ASKPASS（本程序自己当助手），否则 BatchMode
pub(crate) fn secret_env(target: &str, port: u16) -> Vec<(String, String)> {
    match lookup_password(target, port) {
        None => Vec::new(),
        Some(pw) => {
            let exe = std::env::current_exe()
                .map(|p| p.to_string_lossy().to_string())
                .unwrap_or_default();
            vec![
                ("SSH_ASKPASS".into(), exe),
                ("SSH_ASKPASS_REQUIRE".into(), "force".into()),
                ("NIFECODE_ASKPASS".into(), pw),
            ]
        }
    }
}

fn ssh_args(target: &str, port: u16) -> Vec<String> {
    let mut v: Vec<String> = vec![
        "-o".into(), "ConnectTimeout=8".into(),
        "-o".into(), "StrictHostKeyChecking=accept-new".into(),
        // 常驻通道大部分时间是闲着的：靠 keepalive 保活，同时让"对端已经没了"能在 ~15s 内被发现，
        // 而不是让读操作无限期挂着（这是之前界面卡死的根因之一）
        "-o".into(), "ServerAliveInterval=5".into(),
        "-o".into(), "ServerAliveCountMax=3".into(),
        // 密码错了只试一次：默认会连试 3 次密码 + keyboard-interactive，
        // 每次都要重新拉起 askpass，输错密码要等 10 秒才报错
        "-o".into(), "NumberOfPasswordPrompts=1".into(),
    ];
    v.extend(known_host_args(target, port));
    let has_pw = lookup_password(target, port).is_some();
    if !has_pw {
        v.insert(0, "-o".into());
        v.insert(1, "BatchMode=yes".into());
    } else if current_identity(target, port).is_none() {
        // 只存了密码、没配私钥：别再去探测 publickey，省一个往返（2.2s → 1.8s）
        v.push("-o".into());
        v.push("PreferredAuthentications=password,keyboard-interactive".into());
    }
    // Windows 的 OpenSSH 多路复用不稳（实测会 Connection reset by peer），默认关闭；
    // 想试可以设 NIFECODE_MULTIPLEX=1
    if std::env::var("NIFECODE_MULTIPLEX").is_ok() {
        if let Some(dir) = control_dir() {
            let _ = std::fs::create_dir_all(&dir);
            v.push("-o".into());
            v.push("ControlMaster=auto".into());
            v.push("-o".into());
            let sock = dir.join("nifecode-%C");
            // ssh 在 Windows 上对反斜杠路径支持不稳，统一换成正斜杠
            v.push(format!("ControlPath={}", sock.to_string_lossy().replace('\\', "/")));
            v.push("-o".into());
            v.push("ControlPersist=120".into());
        }
    }
    // 压一下：消息本身是 base64（比原文长 33%），文本压缩能拿回 3~5 倍；
    // 远端 CPU 很弱（老 VPS、树葆派）时可设 NIFECODE_NO_COMPRESS=1 关掉
    if std::env::var("NIFECODE_NO_COMPRESS").is_err() {
        v.push("-C".into());
    }
    if let Some(key) = current_identity(target, port) {
        v.push("-i".into());
        v.push(key);
    }
    v.push("-p".into());
    v.push(port.to_string());
    v
}

fn control_dir() -> Option<std::path::PathBuf> {
    let home = std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .ok()?;
    Some(std::path::PathBuf::from(home).join(".ssh"))
}

/// 造一个带好所有参数/环境（私钥、密码 askpass）的 ssh 命令
pub(crate) fn ssh_command(target: &str, port: u16) -> Command {
    let mut command = Command::new("ssh");
    crate::proc::hide_console(&mut command);
    command.args(ssh_args(target, port));
    for (k, v) in secret_env(target, port) {
        command.env(k, v);
    }
    command
}

pub(crate) fn ssh_exec(target: &str, port: u16, cmd: &str) -> Result<Vec<u8>, String> {
    ssh_exec_lane(target, port, cmd, false)
}

/// 后台轮询专用：走 Bg 通道，和人的操作互不排队
pub(crate) fn ssh_exec_bg(target: &str, port: u16, cmd: &str) -> Result<Vec<u8>, String> {
    ssh_exec_lane(target, port, cmd, true)
}

fn ssh_exec_lane(target: &str, port: u16, cmd: &str, bg: bool) -> Result<Vec<u8>, String> {
    // 优先走常驻通道：一次握手，之后每条命令只花一个往返
    let r = if bg { crate::session::exec_bg(target, port, cmd) } else { crate::session::exec(target, port, cmd) };
    match r {
        Ok((0, out)) => return Ok(out),
        Ok((code, out)) => {
            let msg = String::from_utf8_lossy(&out).trim().to_string();
            return Err(if msg.is_empty() {
                format!("远端命令失败（退出码 {code}）")
            } else {
                msg
            });
        }
        Err(e) => {
            // 认证类错误回落也没用（只会把同样的认证再试一遍，慢一倍，还可能触发 fail2ban）
            let low = e.to_lowercase();
            if low.contains("permission denied")
                || low.contains("authentication failed")
                || low.contains("host key verification failed")
            {
                return Err(e);
            }
            /* 其它原因（比如远端没有 bash）才回落成一次性 ssh */
        }
    }
    let out = ssh_command(target, port)
        .arg(target)
        .arg(cmd)
        .output()
        .map_err(|e| format!("无法启动 ssh 客户端：{e}"))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(if err.is_empty() { format!("ssh 命令失败：{cmd}") } else { err });
    }
    Ok(out.stdout)
}

fn remote_mtime(host: &str, port: u16, path: &str) -> Result<u64, String> {
    // GNU stat 与 BSD stat 各试一次；远端 mtime 精度为秒
    let cmd = format!(
        "stat -c %Y -- {} 2>/dev/null || stat -f %m {}",
        shq(path),
        shq(path)
    );
    let raw = ssh_exec(host, port, &cmd)?;
    let s = String::from_utf8_lossy(&raw).trim().to_string();
    s.parse::<u64>()
        .map(|secs| secs * 1000)
        .map_err(|_| format!("无法读取修改时间：{path}"))
}

fn sort_entries(v: &mut [Entry]) {
    v.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
}

#[tauri::command]
pub async fn read_dir(host: Option<String>, port: u16, path: String) -> Result<Vec<Entry>, String> {
    match host {
        None => local_entries(&path),
        Some(h) => {
            let raw = ssh_exec(&h, port, &format!("ls -p1A -- {}", shq(&path)))?;
            Ok(parse_names(&path, &raw))
        }
    }
}

fn local_entries(path: &str) -> Result<Vec<Entry>, String> {
    let mut out = Vec::new();
    for e in std::fs::read_dir(path).map_err(|e| format!("{path}: {e}"))? {
        let e = match e { Ok(e) => e, Err(_) => continue };
        let is_dir = e.file_type().map(|t| t.is_dir()).unwrap_or(false);
        out.push(Entry {
            name: e.file_name().to_string_lossy().to_string(),
            path: e.path().to_string_lossy().replace('\\', "/"),
            is_dir,
        });
    }
    sort_entries(&mut out);
    Ok(out)
}

/// `ls -p1A` 的输出（每行一个名字，目录带尾 `/`）→ Entry 列表
fn parse_names(dir: &str, raw: &[u8]) -> Vec<Entry> {
    let base = dir.trim_end_matches('/');
    let mut out: Vec<Entry> = String::from_utf8_lossy(raw)
        .lines()
        .map(|l| l.trim_end_matches('\r'))
        .filter(|l| !l.is_empty() && *l != "." && *l != "..")
        .map(|l| {
            let is_dir = l.ends_with('/');
            let name = l.trim_end_matches('/').to_string();
            Entry { path: format!("{base}/{name}"), name, is_dir }
        })
        .collect();
    sort_entries(&mut out);
    out
}

/// 一个目录的内容 + 它自己的 mtime（文件树按目录签名用）
#[derive(Serialize)]
pub struct DirListing {
    pub path: String,
    pub mtime: u64,
    pub entries: Vec<Entry>,
}

/// 一次读多个目录。文件树刷新以前是“每个展开的目录一次 ssh 往返”，
/// 13 个目录在 237ms 的链路上就是 3 秒；现在不管展开多少目录都是一趟。
/// 每条目录顺手把自己的 mtime 带回来，下一轮轮询只重读真的变了的那个。
#[tauri::command]
pub async fn read_dirs(host: Option<String>, port: u16, paths: Vec<String>) -> Result<Vec<DirListing>, String> {
    if paths.is_empty() {
        return Ok(Vec::new());
    }
    match host {
        None => Ok(local_dir_listings(&paths)),
        Some(h) => {
            let mut cmd = String::new();
            for p in &paths {
                let q = shq(p);
                // \001M <mtime> <dir> 是这个目录的头，后面紧跟它的名字列表；
                // \001 不会被当普通文件名列头
                cmd.push_str(&format!(
                    "printf '\\001M %s %s\\n' \"$(stat -c %Y -- {q} 2>/dev/null || stat -f %m -- {q} 2>/dev/null || echo 0)\" {q}; ls -p1A -- {q} 2>/dev/null; "
                ));
            }
            let raw = ssh_exec(&h, port, &cmd)?;
            Ok(parse_dir_listings(&paths, &raw))
        }
    }
}

fn local_dir_listings(paths: &[String]) -> Vec<DirListing> {
    paths
        .iter()
        .map(|p| DirListing {
            path: p.clone(),
            mtime: std::fs::metadata(p).map(|m| mtime_ms(&m)).unwrap_or(0),
            entries: local_entries(p).unwrap_or_default(),
        })
        .collect()
}

fn parse_dir_listings(paths: &[String], raw: &[u8]) -> Vec<DirListing> {
    let mut out: Vec<DirListing> = paths
        .iter()
        .map(|p| DirListing { path: p.clone(), mtime: 0, entries: Vec::new() })
        .collect();
    let text = String::from_utf8_lossy(raw);
    let mut idx = usize::MAX;
    for line in text.split('\n') {
        let line = line.trim_end_matches('\r');
        if let Some(rest) = line.strip_prefix('\u{1}') {
            if let Some(m) = rest.strip_prefix("M ") {
                let mut it = m.splitn(2, ' ');
                let mt = it.next().and_then(|v| v.parse::<u64>().ok()).unwrap_or(0);
                let dir = it.next().unwrap_or("");
                if let Some(i) = paths.iter().position(|p| p == dir) {
                    out[i].mtime = mt * 1000;
                    idx = i;
                }
            }
            continue;
        }
        if line.is_empty() || idx == usize::MAX {
            continue;
        }
        let is_dir = line.ends_with('/');
        let name = line.trim_end_matches('/').to_string();
        if name.is_empty() {
            continue;
        }
        let base = out[idx].path.trim_end_matches('/').to_string();
        out[idx].entries.push(Entry { path: format!("{base}/{name}"), name, is_dir });
    }
    for d in out.iter_mut() {
        sort_entries(&mut d.entries);
    }
    out
}

/// 打开文本文件。`max_bytes` 是调用方愿意接收的上限（默认 HARD_MAX_BYTES）：
/// 超过就**只回大小、不传内容**，让前端先问一句要不要传（远端在 200ms RTT
/// 的链路上白传 50MB 是最贵的错误）。本机也一样，不读盘。
#[tauri::command]
pub async fn read_file(
    host: Option<String>,
    port: u16,
    path: String,
    encoding: Option<String>,
    max_bytes: Option<u64>,
) -> Result<ReadFile, String> {
    let max = max_bytes.unwrap_or(HARD_MAX_BYTES);
    match host {
        None => {
            let meta = std::fs::metadata(&path).map_err(|e| format!("{path}: {e}"))?;
            let size = meta.len();
            let huge = size > MAX_OPEN_BYTES;
            if size > max {
                return Ok(ReadFile {
                    content: String::new(),
                    mtime: mtime_ms(&meta),
                    size,
                    encoding: encoding.unwrap_or_else(|| "utf-8".into()),
                    huge,
                    binary: false,
                    truncated: true,
                });
            }
            let bytes = std::fs::read(&path).map_err(|e| e.to_string())?;
            let (content, encoding) = decode_bytes(&bytes, encoding.as_deref());
            // 带 BOM 的 UTF-16 里天然有 NUL，别误判成二进制
            let binary = !encoding.starts_with("utf-16") && looks_binary(&bytes);
            Ok(ReadFile { content, mtime: mtime_ms(&meta), size, encoding, huge, binary, truncated: false })
        }
        Some(h) => {
            // 一次 ssh 同时拿：大小 + mtime + 内容（每次 exec 在他们那种 237ms RTT 的链路上一来一回就是 3 秒）
            let q = shq(&path);
            let cmd = format!(
                "f={q}; if [ -r \"$f\" ]; then s=$(wc -c < \"$f\"); y=$(stat -c %Y -- \"$f\" 2>/dev/null || stat -f %m -- \"$f\" 2>/dev/null || echo 0); echo \"M=$s ${{y%% *}}\"; if [ \"$s\" -le {MAX} ]; then base64 -w0 -- \"$f\" 2>/dev/null || base64 \"$f\"; else echo TOOBIG; fi; else echo \"M=ERR 0\"; fi",
                q = q,
                MAX = max
            );
            let raw = ssh_exec(&h, port, &cmd)?;
            let text = String::from_utf8_lossy(&raw).to_string();
            let (size, mtime) = text
                .lines()
                .next()
                .and_then(|l| l.strip_prefix("M="))
                .and_then(|rest| {
                    let mut it = rest.split_whitespace();
                    Some((it.next()?.parse::<u64>().ok()?, it.next()?.parse::<u64>().ok()?))
                })
                .ok_or_else(|| format!("无法读取 {} 的信息（文件可能不存在）", path))?;
            let huge = size > MAX_OPEN_BYTES;
            let rest = text.splitn(2, '\n').nth(1).unwrap_or("");
            // 超限时远端只回一行 TOOBIG，没有内容
            let truncated = size > max || rest.trim_start().starts_with("TOOBIG");
            let body = if truncated { "" } else { rest.trim() };
            let bytes = B64.decode(body).ok();
            let (content, encoding) = match &bytes {
                Some(b) => decode_bytes(b, encoding.as_deref()),
                None => (body.to_string(), "utf-8".into()),
            };
            let binary = !truncated && !encoding.starts_with("utf-16") && bytes.as_deref().is_some_and(looks_binary);
            Ok(ReadFile { content, mtime: mtime * 1000, size, encoding, huge, binary, truncated })
        }
    }
}

/// explorer.exe / start 只认反斜杠：喂 `D:/a/b` 它当无效路径，直接打开"此电脑"或用户目录
#[cfg(windows)]
fn win_native(path: &str) -> String {
    path.replace('/', "\\")
}

/// 用系统默认程序打开（本机才有）
#[tauri::command]
pub fn fs_open(path: String) -> Result<(), String> {
    if !std::path::Path::new(&path).exists() {
        return Err(format!("路径不存在：{path}"));
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        std::process::Command::new("cmd")
            .args(["/C", "start", "", &win_native(&path)])
            .creation_flags(0x08000000)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(not(windows))]
    {
        std::process::Command::new("xdg-open").arg(&path).spawn().map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub async fn write_file(
    host: Option<String>,
    port: u16,
    path: String,
    content: String,
    encoding: String,
) -> Result<u64, String> {
    // 按打开时的编码写回去：GBK 文件写成 UTF-8 会把别人的工具搞乱
    let bytes = encode_text(&content, &encoding)?;
    match host {
        None => {
            std::fs::write(&path, &bytes).map_err(|e| format!("{path}: {e}"))?;
            let meta = std::fs::metadata(&path).map_err(|e| e.to_string())?;
            Ok(mtime_ms(&meta))
        }
        Some(h) => {
            // 内容 base64 后跟命令一起走常驻通道，不再单开一个 ssh + stdin 管道
            let q = shq(&path);
            let payload = crate::session::b64_encode(&bytes);
            let cmd = format!(
                "printf '%s' '{payload}' | base64 -d > {q} && (stat -c %Y -- {q} 2>/dev/null || stat -f %m -- {q} 2>/dev/null || echo 0)"
            );
            let out = ssh_exec(&h, port, &cmd)?;
            Ok(String::from_utf8_lossy(&out)
                .trim()
                .parse::<u64>()
                .unwrap_or(0)
                * 1000)
        }
    }
}

/// 一次拿多个文件的 mtime（轮询外部改动用），远端只跑一条命令
#[tauri::command]
pub async fn stat_files(host: Option<String>, port: u16, paths: Vec<String>) -> Result<Vec<u64>, String> {
    match host {
        None => Ok(paths
            .iter()
            .map(|p| std::fs::metadata(p).map(|m| mtime_ms(&m)).unwrap_or(0))
            .collect()),
        Some(h) => {
            if paths.is_empty() {
                return Ok(Vec::new());
            }
            let list: Vec<String> = paths.iter().map(|p| shq(p)).collect();
            let cmd = format!(
                "stat -c '%Y %n' -- {} 2>/dev/null || stat -f '%m %N' -- {} 2>/dev/null || true",
                list.join(" "),
                list.join(" ")
            );
            // 轮询走后台通道：它每 5~10 秒就跑一次，不能占着人操作的通道
            let raw = ssh_exec_bg(&h, port, &cmd)?;
            let mut map: std::collections::HashMap<String, u64> = std::collections::HashMap::new();
            for line in String::from_utf8_lossy(&raw).lines() {
                if let Some((secs, name)) = line.trim().split_once(' ') {
                    if let Ok(s) = secs.parse::<u64>() {
                        map.insert(name.trim().to_string(), s * 1000);
                    }
                }
            }
            Ok(paths.iter().map(|p| *map.get(p).unwrap_or(&0)).collect())
        }
    }
}

#[tauri::command]
pub async fn stat_file(host: Option<String>, port: u16, path: String) -> Result<u64, String> {
    match host {
        None => std::fs::metadata(&path)
            .map(|m| mtime_ms(&m))
            .map_err(|e| format!("{path}: {e}")),
        Some(h) => remote_mtime(&h, port, &path),
    }
}

/// 文件大小（字节）：视频预览的标题要显示一下，不值得为它把文件读进内存
#[tauri::command]
pub async fn file_size(host: Option<String>, port: u16, path: String) -> Result<u64, String> {
    match host {
        None => std::fs::metadata(&path)
            .map(|m| m.len())
            .map_err(|e| format!("{path}: {e}")),
        Some(h) => {
            let out = ssh_exec(&h, port, &format!("wc -c < {}", shq(&path)))?;
            String::from_utf8_lossy(&out)
                .trim()
                .parse::<u64>()
                .map_err(|e| format!("{path}: {e}"))
        }
    }
}

/// 本机用户目录（选文件夹弹窗的起始位置；Windows 上就是 %USERPROFILE%）
#[tauri::command]
pub fn home_dir() -> Option<String> {
    std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .ok()
        .map(|h| h.replace('\\', "/"))
}

/// 在 Windows 资源管理器里定位/打开（远端没有这个能力，前端会隐藏菜单项）
#[tauri::command]
pub fn fs_reveal(path: String) -> Result<(), String> {
    let p = std::path::Path::new(&path);
    if !p.exists() {
        return Err(format!("路径不存在：{path}"));
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let native = win_native(&path);
        let mut cmd = std::process::Command::new("explorer.exe");
        if p.is_dir() {
            cmd.arg(&native);
        } else {
            // /select, 和路径必须连在一起，参数里的空格交给系统解析
            cmd.raw_arg(format!("/select,\"{native}\""));
        }
        crate::proc::hide_console(&mut cmd);
        // explorer.exe 总是返回非 0，能启动就算成功
        cmd.spawn().map_err(|e| e.to_string())?;
        Ok(())
    }
    #[cfg(not(windows))]
    {
        Err("仅 Windows 支持".into())
    }
}

#[tauri::command]
pub async fn ssh_home(target: String, port: u16) -> Result<String, String> {
    let raw = ssh_exec(&target, port, "echo $HOME")?;
    let home = String::from_utf8_lossy(&raw).trim().to_string();
    if home.is_empty() {
        return Err(format!("无法获取 {target} 的 HOME 目录"));
    }
    Ok(home)
}

// ---------- 全项目搜索 ----------

#[derive(Serialize)]
pub struct SearchHit {
    pub path: String,
    pub line: u32,
    /// 命中在这行里的起始字符位置（0 基）和长度（字符数）；远端正则搜拿不到，前端退回子串高亮
    pub col: u32,
    pub len: u32,
    pub text: String,
}

const MAX_OPEN_BYTES: u64 = 8 * 1024 * 1024;
/// 默认上限：调用方没传 max_bytes 时用这个
const HARD_MAX_BYTES: u64 = 96 * 1024 * 1024;

/// 大小给人看：45.2 MB / 812 KB
fn fmt_bytes(n: u64) -> String {
    if n < 1024 {
        format!("{n} B")
    } else if n < 1024 * 1024 {
        format!("{:.1} KB", n as f64 / 1024.0)
    } else if n < 1024 * 1024 * 1024 {
        format!("{:.1} MB", n as f64 / 1024.0 / 1024.0)
    } else {
        format!("{:.2} GB", n as f64 / 1024.0 / 1024.0 / 1024.0)
    }
}

const SKIP_DIRS: [&str; 9] = [".git", "node_modules", "target", "dist", "build", ".venv", "__pycache__", ".idea", ".next"];

/// 在原始字节里找子串（先扫首字节，避免每个位置都 memcmp）
fn has_bytes(hay: &[u8], needle: &[u8]) -> bool {
    let Some((&first, rest)) = needle.split_first() else { return false };
    if hay.len() < needle.len() {
        return false;
    }
    let mut i = 0;
    while let Some(p) = hay[i..].iter().position(|&b| b == first) {
        let at = i + p;
        let end = at + needle.len();
        if end > hay.len() {
            return false;
        }
        if &hay[at + 1..end] == rest {
            return true;
        }
        i = at + 1;
    }
    false
}

/// 本地递归：走 ignore 的遍历器，.gitignore / .ignore / git 全局忽略统统生效（跟 ripgrep 一个引擎）
fn walker(root: &std::path::Path) -> impl Iterator<Item = ignore::DirEntry> {
    ignore::WalkBuilder::new(root)
        .hidden(false) // .github / .vscode 这类还是要能搜到
        .require_git(false) // 不是 git 仓库的目录也认 .gitignore
        .sort_by_file_name(|a, b| a.cmp(b))
        .build()
        .filter_map(|e| e.ok())
        .filter(|e| e.file_type().map(|t| t.is_file()).unwrap_or(false))
}

/// 搜索用的匹配器：普通子串（可忽略大小写、可整词）或正则。错误（正则写错）直接给前端看
struct Matcher {
    re: Option<regex::Regex>,
    needle: String,
    lower: String,
    ci: bool,
    whole: bool,
}

impl Matcher {
    fn new(query: &str, ci: bool, whole: bool, regex: bool) -> Result<Self, String> {
        if regex {
            // 整词 = 两边加 ；用户自己写正则时也可能带括号，用 (?:) 包一层别破坏优先级
            let pat = if whole { format!(r"\b(?:{query})\b") } else { query.to_string() };
            let re = regex::RegexBuilder::new(&pat)
                .case_insensitive(ci)
                .build()
                .map_err(|e| format!("正则表达式有误：{e}"))?;
            return Ok(Self { re: Some(re), needle: String::new(), lower: String::new(), ci, whole });
        }
        Ok(Self {
            re: None,
            needle: query.to_string(),
            lower: query.to_lowercase(),
            ci,
            whole,
        })
    }

    /// 这行里所有命中的（起始字符下标, 字符长度）
    fn find_all(&self, line: &str) -> Vec<(usize, usize)> {
        let mut out = Vec::new();
        if let Some(re) = &self.re {
            for m in re.find_iter(line) {
                let start = line[..m.start()].chars().count();
                out.push((start, m.as_str().chars().count()));
            }
            return out;
        }
        if self.needle.is_empty() {
            return out;
        }
        // 忽略大小写时在 lowercase 副本上找：区间按字符算，普通文本完全对得上
        let (hay, nee) = if self.ci { (line.to_lowercase(), self.lower.clone()) } else { (line.to_string(), self.needle.clone()) };
        let is_word = |c: char| c.is_alphanumeric() || c == '_';
        let mut from = 0;
        while let Some(at) = hay[from..].find(&nee) {
            let start = from + at;
            let end = start + nee.len();
            let ok = !self.whole
                || (hay[..start].chars().next_back().map(|c| !is_word(c)).unwrap_or(true)
                    && hay[end..].chars().next().map(|c| !is_word(c)).unwrap_or(true));
            if ok {
                out.push((hay[..start].chars().count(), nee.chars().count()));
            }
            from = end.max(start + 1);
            if from >= hay.len() {
                break;
            }
        }
        out
    }
}

/// 包含/排除用的 glob 集合。逗号或分号分隔，语义照 VS Code：
/// `**` 跨目录、`*` 不跨、`?` 一个字符；没有 `/` 的写法（如 `*.ts`）当作 `**/*.ts`
struct Globs {
    include: Vec<regex::Regex>,
    exclude: Vec<regex::Regex>,
}

impl Globs {
    fn new(include: &str, exclude: &str) -> Self {
        let build = |s: &str| -> Vec<regex::Regex> {
            s.split([',', ';'])
                .map(|x| x.trim())
                .filter(|x| !x.is_empty())
                .filter_map(|x| regex::Regex::new(&glob_to_re(x)).ok())
                .collect()
        };
        Self { include: build(include), exclude: build(exclude) }
    }

    /// rel 是相对搜索根、用 / 分隔的路径
    fn allows(&self, rel: &str) -> bool {
        if !self.include.is_empty() && !self.include.iter().any(|r| r.is_match(rel)) {
            return false;
        }
        !self.exclude.iter().any(|r| r.is_match(rel))
    }
}

/// glob → 正则：`**/` 可以一个目录都没有，`**` 任意深度，`*` 不跨目录
fn glob_to_re(pat: &str) -> String {
    let pat = if pat.contains('/') { pat.to_string() } else { format!("**/{pat}") };
    let b = pat.as_bytes();
    let mut out = String::from("^");
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            b'*' => {
                if i + 1 < b.len() && b[i + 1] == b'*' {
                    i += 2;
                    if i < b.len() && b[i] == b'/' {
                        out.push_str("(?:.*/)?"); // **/ 也匹配根上的文件
                        i += 1;
                    } else {
                        out.push_str(".*");
                    }
                } else {
                    out.push_str("[^/]*");
                    i += 1;
                }
            }
            b'?' => {
                out.push_str("[^/]");
                i += 1;
            }
            _ => {
                let ch = pat[i..].chars().next().unwrap();
                if "\\^$.|+()[]{}".contains(ch) {
                    out.push('\\');
                }
                out.push(ch);
                i += ch.len_utf8();
            }
        }
    }
    out.push('$');
    out
}

fn walk_search(root: &std::path::Path, m: &Matcher, globs: &Globs, max: usize, out: &mut Vec<SearchHit>) {
    // 只有最朴素的那种（区分大小写、非正则）才能用字节预筛，省掉整份解码
    let needle: Option<Vec<u8>> = if m.re.is_none() && !m.ci { Some(m.needle.clone().into_bytes()) } else { None };
    for e in walker(root) {
        if out.len() >= max {
            return;
        }
        let Ok(meta) = e.metadata() else { continue };
        if meta.len() > 2 * 1024 * 1024 {
            continue; // shortcut: 搜索跳过 2MB 以上的文件
        }
        let Ok(bytes) = std::fs::read(e.path()) else { continue };
        if bytes.iter().take(4096).any(|&b| b == 0) {
            continue; // 二进制
        }
        // 先在原始字节里找一遍：没命中就不做编码探测和解码（大仓里绝大多数文件都是这一支）
        if let Some(n) = &needle {
            if !has_bytes(&bytes, n) {
                continue;
            }
        }
        let rel = e.path().strip_prefix(root).map(|r| r.to_string_lossy().replace('\\', "/")).unwrap_or_default();
        if !globs.allows(&rel) {
            continue;
        }
        let (text, _) = decode_bytes(&bytes, None);
        for (i, line) in text.lines().enumerate() {
            // 每处命中算一行（和 VS Code 的匹配计数一致）；超长行按 200 字符截断
            let shown: String = line.trim_end().chars().take(200).collect();
            for (col, len) in m.find_all(&shown) {
                out.push(SearchHit {
                    path: e.path().to_string_lossy().replace('\\', "/"),
                    line: (i + 1) as u32,
                    col: col as u32,
                    len: len as u32,
                    text: shown.clone(),
                });
                if out.len() >= max {
                    return;
                }
            }
        }
    }
}

/// 大小写跟随原文：全大写 → 全大写；全小写 → 全小写；首字母大写 → 首字母大写；其它原样
fn match_case(matched: &str, rep: &str) -> String {
    let letters: Vec<char> = matched.chars().filter(|c| c.is_alphabetic()).collect();
    if letters.is_empty() {
        return rep.to_string();
    }
    if letters.iter().all(|c| c.is_uppercase()) {
        return rep.to_uppercase();
    }
    if letters.iter().all(|c| c.is_lowercase()) {
        return rep.to_lowercase();
    }
    let mut it = rep.chars();
    match it.next() {
        Some(first) => first.to_uppercase().collect::<String>() + &it.as_str().to_lowercase(),
        None => String::new(),
    }
}

/// 把文本里所有命中的换成 replacement，返回（新文本, 换了几处）。命中不跨行，行尾原样保留
fn replace_text(text: &str, m: &Matcher, replacement: &str, preserve_case: bool) -> (String, usize) {
    let mut count = 0;
    let mut out = String::with_capacity(text.len() + 16);
    for line in text.split_inclusive('\n') {
        let (body, eol) = match line.strip_suffix("\r\n") {
            Some(b) => (b, "\r\n"),
            None => match line.strip_suffix('\n') {
                Some(b) => (b, "\n"),
                None => (line, ""),
            },
        };
        let spans = m.find_all(body);
        if spans.is_empty() {
            out.push_str(line);
            continue;
        }
        let chars: Vec<char> = body.chars().collect();
        let mut at = 0;
        for (col, len) in spans {
            let end = (col + len).min(chars.len());
            let rep = if preserve_case {
                match_case(&chars[col.min(end)..end].iter().collect::<String>(), replacement)
            } else {
                replacement.to_string()
            };
            out.extend(&chars[at..col.min(end)]);
            out.push_str(&rep);
            at = end;
            count += 1;
        }
        out.extend(&chars[at.min(chars.len())..]);
        out.push_str(eol);
    }
    (out, count)
}

/// 把本地文件里的 query 换成 replacement，返回动过的文件（相对路径）
/// 本地替换。`only` 非空时只动这几个文件（逐文件替换用）
fn walk_replace(
    root: &std::path::Path,
    m: &Matcher,
    to: &str,
    preserve_case: bool,
    globs: &Globs,
    only: &[String],
    max: usize,
) -> Vec<String> {
    let mut changed = Vec::new();
    for e in walker(root) {
        if changed.len() >= max {
            break;
        }
        let rel = e.path().strip_prefix(root).map(|r| r.to_string_lossy().replace('\\', "/")).unwrap_or_default();
        if !only.is_empty() {
            if !only.iter().any(|p| p == &rel) {
                continue;
            }
        } else if !globs.allows(&rel) {
            continue;
        }
        let Ok(meta) = e.metadata() else { continue };
        if meta.len() > 2 * 1024 * 1024 {
            continue;
        }
        let Ok(bytes) = std::fs::read(e.path()) else { continue };
        if bytes.iter().take(4096).any(|&b| b == 0) {
            continue;
        }
        let (text, enc) = decode_bytes(&bytes, None);
        let (next, n) = replace_text(&text, m, to, preserve_case);
        if n == 0 {
            continue;
        }
        let Ok(out) = encode_text(&next, &enc) else { continue };
        if std::fs::write(e.path(), out).is_ok() {
            changed.push(rel);
        }
    }
    changed
}

/// 只改一处命中（搜索结果里那一行的那个区间）：先校对原文还是原来的样子，变过就报错不用乱改
#[tauri::command]
pub async fn replace_at(
    host: Option<String>,
    port: u16,
    path: String,
    line: u32,
    col: u32,
    len: u32,
    expect: String,
    replacement: String,
    preserve_case: bool,
) -> Result<(), String> {
    let file = read_file(host.clone(), port, path.clone(), None, None).await?;
    let mut out = String::with_capacity(file.content.len() + 16);
    let mut hit_line = false;
    for (i, l) in file.content.split_inclusive('\n').enumerate() {
        if i as u32 + 1 != line {
            out.push_str(l);
            continue;
        }
        hit_line = true;
        let (body, eol) = match l.strip_suffix("\r\n") {
            Some(b) => (b, "\r\n"),
            None => match l.strip_suffix('\n') {
                Some(b) => (b, "\n"),
                None => (l, ""),
            },
        };
        let chars: Vec<char> = body.chars().collect();
        let start = col as usize;
        let end = (start + len as usize).min(chars.len());
        if start > chars.len() || chars[start..end].iter().collect::<String>() != expect {
            return Err("该行已发生变化，请重新搜索后再替换".into());
        }
        let rep = if preserve_case { match_case(&expect, &replacement) } else { replacement.clone() };
        out.extend(&chars[..start]);
        out.push_str(&rep);
        out.extend(&chars[end..]);
        out.push_str(eol);
    }
    if !hit_line {
        return Err("文件中已无此行，文件可能已被修改".into());
    }
    write_file(host, port, path, out, file.encoding).await?;
    Ok(())
}

/// 快速打开（Ctrl+P）用的文件清单，返回相对工作区的路径
#[tauri::command]
pub async fn list_files(
    host: Option<String>,
    port: u16,
    root: String,
    max: usize,
) -> Result<Vec<String>, String> {
    let max = max.clamp(100, 50000);
    match host {
        None => {
            let base = std::path::PathBuf::from(&root);
            let mut out: Vec<String> = walker(&base)
                .filter_map(|e| e.path().strip_prefix(&base).ok().map(|r| r.to_string_lossy().replace('\\', "/")))
                .take(max)
                .collect();
            out.sort();
            Ok(out)
        }
        Some(h) => {
            // 远端优先用 git（自带 .gitignore 生效），不是仓库就退回 find
            let git = format!(
                "cd {r} && git ls-files -z -co --exclude-standard 2>/dev/null | tr '\\0' '\\n' | head -n {max}",
                r = shq(&root),
                max = max
            );
            let mut out = ssh_exec(&h, port, &git)?;
            let mut lines: Vec<String> = String::from_utf8_lossy(&out)
                .lines()
                .map(|l| l.trim_end_matches('\r').to_string())
                .filter(|l| !l.is_empty())
                .collect();
            if lines.is_empty() {
                let mut cmd = format!("cd {} && find . -type f", shq(&root));
                for d in SKIP_DIRS {
                    cmd.push_str(&format!(" -not -path '*/{d}/*'"));
                }
                cmd.push_str(&format!(" | head -n {max} | sed 's|^\\./||'"));
                out = ssh_exec(&h, port, &cmd)?;
                lines = String::from_utf8_lossy(&out)
                    .lines()
                    .map(|l| l.trim_end_matches('\r').to_string())
                    .filter(|l| !l.is_empty())
                    .collect();
            }
            Ok(lines)
        }
    }
}

const SKIP_REPO_DIRS: [&str; 8] = [".git", "node_modules", "target", "dist", "build", "vendor", ".venv", "__pycache__"];

fn walk_repos(dir: &std::path::Path, rel: &str, depth: u32, max_depth: u32, budget: &mut i32, out: &mut Vec<String>) {
    if *budget <= 0 {
        return;
    }
    *budget -= 1;
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    let mut subs: Vec<(String, std::path::PathBuf)> = Vec::new();
    let mut is_repo = false;
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().to_string();
        if name == ".git" {
            is_repo = true;
            continue;
        }
        if e.file_type().map(|t| t.is_dir()).unwrap_or(false) {
            subs.push((name, e.path()));
        }
    }
    if is_repo {
        out.push(rel.to_string());
    }
    if depth >= max_depth {
        return;
    }
    for (name, path) in subs {
        if name.starts_with('.') || SKIP_REPO_DIRS.contains(&name.as_str()) {
            continue;
        }
        let child = if rel.is_empty() { name.clone() } else { format!("{rel}/{name}") };
        walk_repos(&path, &child, depth + 1, max_depth, budget, out);
    }
}

/// 找 git 仓库（SCM 面板的下拉框）：本地在进程内遍历，远端一条 find 搞定
///
/// 以前是前端递归 read_dir：每个目录一次 IPC / 一次 ssh 往返，300 个目录在 237ms RTT 上要几分钟
#[tauri::command]
pub async fn find_repos(host: Option<String>, port: u16, root: String, depth: u32) -> Result<Vec<String>, String> {
    let depth = depth.clamp(1, 3);
    match host {
        None => {
            let mut out = Vec::new();
            let mut budget = 300i32;
            walk_repos(std::path::Path::new(&root), "", 0, depth, &mut budget, &mut out);
            Ok(out)
        }
        Some(h) => {
            let cmd = format!(
                "cd {} && find . -maxdepth {} -name .git -prune -print 2>/dev/null | head -100",
                shq(&root),
                depth
            );
            let raw = ssh_exec(&h, port, &cmd)?;
            let mut out = Vec::new();
            for line in String::from_utf8_lossy(&raw).lines() {
                // 形如 ./sub/.git 或 ./.git
                let Some(dir) = line.trim().strip_suffix("/.git") else { continue };
                let rel = dir.strip_prefix("./").unwrap_or(dir);
                out.push(if rel == "." { String::new() } else { rel.to_string() });
            }
            Ok(out)
        }
    }
}

/// 图片 / PDF / docx 这类预览要原始字节：一次调用同时回「字节」和「磁盘上的大小」
#[derive(Serialize)]
pub struct BinaryFile {
    pub content: String, // base64
    pub size: u64,       // 标题栏显示的大小（来自 stat，不是拿 base64 反算）
}

const BINARY_LIMIT: u64 = 32 * 1024 * 1024;

/// 图片/PDF/Office 预览：把文件原样 base64 回给前端（本地读盘 / 远端也是一次命令）
#[tauri::command]
pub async fn read_binary(host: Option<String>, port: u16, path: String) -> Result<BinaryFile, String> {
    match host {
        None => {
            let meta = std::fs::metadata(&path).map_err(|e| format!("{path}: {e}"))?;
            let size = meta.len();
            if size > BINARY_LIMIT {
                return Err(format!("文件 {}，超过 {} 预览上限", fmt_bytes(size), fmt_bytes(BINARY_LIMIT)));
            }
            let bytes = std::fs::read(&path).map_err(|e| e.to_string())?;
            Ok(BinaryFile { content: B64.encode(bytes), size })
        }
        Some(h) => {
            // 一条命令里先把大小问到，超了就只回大小、不 base64（不白传一遍）
            let cmd = format!(
                "f={q}; s=$(wc -c < \"$f\") || exit 1; echo \"S=$s\"; if [ \"$s\" -le {LIMIT} ]; then base64 -w0 -- \"$f\" 2>/dev/null || base64 \"$f\"; fi",
                q = shq(&path),
                LIMIT = BINARY_LIMIT
            );
            let raw = ssh_exec(&h, port, &cmd)?;
            let text = String::from_utf8_lossy(&raw).to_string();
            let (size, body) = match text.split_once('\n') {
                Some((head, rest)) => (
                    head.trim().strip_prefix("S=").and_then(|v| v.parse::<u64>().ok()),
                    rest.trim(),
                ),
                None => (None, ""),
            };
            let Some(size) = size else {
                return Err(format!("无法读取 {} 的大小", path));
            };
            if size > BINARY_LIMIT {
                return Err(format!("文件 {}，超过 {} 预览上限", fmt_bytes(size), fmt_bytes(BINARY_LIMIT)));
            }
            Ok(BinaryFile { content: body.replace(['\n', '\r'], ""), size })
        }
    }
}

/// 全项目替换，返回动过的文件（相对路径）
#[tauri::command]
pub async fn replace_all(
    host: Option<String>,
    port: u16,
    cwd: String,
    query: String,
    replacement: String,
    max: usize,
    case_sensitive: Option<bool>,
    whole_word: Option<bool>,
    regex: Option<bool>,
    preserve_case: Option<bool>,
    include: Option<String>,
    exclude: Option<String>,
    only: Option<Vec<String>>,
) -> Result<Vec<String>, String> {
    if query.is_empty() {
        return Ok(Vec::new());
    }
    let max = max.clamp(1, 200);
    let (ci, whole, is_re) = (!case_sensitive.unwrap_or(false), whole_word.unwrap_or(false), regex.unwrap_or(false));
    let m = Matcher::new(&query, ci, whole, is_re)?;
    let keep = preserve_case.unwrap_or(false);
    let globs = Globs::new(include.as_deref().unwrap_or(""), exclude.as_deref().unwrap_or(""));
    let only = only.unwrap_or_default();
    match host {
        None => Ok(walk_replace(std::path::Path::new(&cwd), &m, &replacement, keep, &globs, &only, max)),
        Some(h) => {
            // 远端：先找命中文件，再逐个 base64 拉回来改完写回（最多 50 个，多了太慢）
            let flags = if is_re { "-E" } else { "-F" };
            let mut extra = String::new();
            for g in include.as_deref().unwrap_or("").split([',', ';']).map(str::trim).filter(|x| !x.is_empty()) {
                extra.push_str(&format!("--include={} ", shq(g)));
            }
            for g in exclude.as_deref().unwrap_or("").split([',', ';']).map(str::trim).filter(|x| !x.is_empty()) {
                extra.push_str(&format!("--exclude={} ", shq(g)));
            }
            let cmd = format!(
                "cd {} && grep -rlI {} {}{}--binary-files=without-match --exclude-dir=.git -- {} . | head -50 | sed 's|^\\./||'",
                shq(&cwd),
                flags,
                if ci { "-i " } else { "" },
                extra,
                shq(&query)
            );
            let raw = ssh_exec(&h, port, &cmd)?;
            let mut changed = Vec::new();
            for rel in String::from_utf8_lossy(&raw).lines().map(|l| l.trim()).filter(|l| !l.is_empty()) {
                if !only.is_empty() && !only.iter().any(|p| p == rel) {
                    continue;
                }
                let abs = format!("{}/{}", cwd.trim_end_matches('/'), rel);
                let file = read_file(Some(h.clone()), port, abs.clone(), None, None).await?;
                let (next, n) = replace_text(&file.content, &m, &replacement, keep);
                if n == 0 {
                    continue;
                }
                write_file(Some(h.clone()), port, abs, next, file.encoding).await?;
                changed.push(rel.to_string());
            }
            Ok(changed)
        }
    }
}

#[tauri::command]
pub async fn search(
    host: Option<String>,
    port: u16,
    cwd: String,
    query: String,
    max: usize,
    case_sensitive: Option<bool>,
    whole_word: Option<bool>,
    regex: Option<bool>,
    include: Option<String>,
    exclude: Option<String>,
) -> Result<Vec<SearchHit>, String> {
    if query.trim().is_empty() {
        return Ok(Vec::new());
    }
    let max = max.clamp(1, 500);
    let (ci, whole, is_re) = (!case_sensitive.unwrap_or(false), whole_word.unwrap_or(false), regex.unwrap_or(false));
    let m = Matcher::new(&query, ci, whole, is_re)?;
    let globs = Globs::new(include.as_deref().unwrap_or(""), exclude.as_deref().unwrap_or(""));
    match host {
        None => {
            // 全仓扫描是纯 CPU + 阻塞 IO：直接跑在 async 里会占死一个 tokio worker，
            // 同时刻的 pty_write（终端输入）、stat_files（文件树轮询）都得排队
            tauri::async_runtime::spawn_blocking(move || {
                let mut out = Vec::new();
                walk_search(std::path::Path::new(&cwd), &m, &globs, max, &mut out);
                out
            })
            .await
            .map_err(|e| e.to_string())
        }
        Some(h) => {
            // 远端的 grep 也有同名开关，直接翻译过去
            let flags = format!("-rnI {}{}{}", if ci { "-i " } else { "" }, if whole { "-w " } else { "" }, if is_re { "-E " } else { "-F " });
            let mut extra = String::new();
            for g in include.as_deref().unwrap_or("").split([',', ';']).map(str::trim).filter(|x| !x.is_empty()) {
                extra.push_str(&format!("--include={} ", shq(g)));
            }
            for g in exclude.as_deref().unwrap_or("").split([',', ';']).map(str::trim).filter(|x| !x.is_empty()) {
                extra.push_str(&format!("--exclude={} ", shq(g)));
            }
            let cmd = format!(
                "cd {} && grep {} {}--binary-files=without-match --exclude-dir=.git --exclude-dir=node_modules --exclude-dir=__pycache__ --exclude-dir=.venv -m 30 -- {} . | head -{}",
                shq(&cwd),
                flags,
                extra,
                shq(&query),
                max
            );
            let raw = ssh_exec(&h, port, &cmd).unwrap_or_default();
            let text = String::from_utf8_lossy(&raw);
            let mut out = Vec::new();
            for line in text.lines() {
                // 形如 ./a/b.py:12:代码
                let mut it = line.splitn(3, ':');
                let (Some(p), Some(n), Some(body)) = (it.next(), it.next(), it.next()) else { continue };
                let Ok(lineno) = n.parse::<u32>() else { continue };
                let rel = p.strip_prefix("./").unwrap_or(p);
                let shown: String = body.trim_end().chars().take(200).collect();
                // grep 只回一行文本，列号自己算（正则模式算不准，给 0，前端退回子串高亮）
                let (col, len) = if is_re {
                    (0, 0)
                } else {
                    m.find_all(&shown).first().copied().map(|(c, l)| (c as u32, l as u32)).unwrap_or((0, 0))
                };
                out.push(SearchHit {
                    path: format!("{}/{}", cwd.trim_end_matches('/'), rel),
                    line: lineno,
                    col,
                    len,
                    text: shown,
                });
                if out.len() >= max {
                    break;
                }
            }
            Ok(out)
        }
    }
}

// ---------- 文件操作（新建 / 重命名 / 删除 / 复制）----------

/// 防手滑：不允许对空路径、根目录动手
fn check_target(path: &str) -> Result<(), String> {
    let p = path.trim();
    if p.is_empty() || p == "/" || p.len() == 2 && p.ends_with(':') {
        return Err("无法对根目录执行此操作".into());
    }
    Ok(())
}

fn remote_fail(out: &[u8]) -> Option<String> {
    let msg = String::from_utf8_lossy(out).trim().to_string();
    if msg.is_empty() { None } else { Some(msg) }
}

#[tauri::command]
pub async fn fs_new(host: Option<String>, port: u16, path: String, dir: bool) -> Result<(), String> {
    check_target(&path)?;
    match host {
        None => {
            let p = std::path::Path::new(&path);
            if p.exists() {
                return Err("已存在同名文件".into());
            }
            if dir {
                std::fs::create_dir_all(p).map_err(|e| format!("{path}: {e}"))
            } else {
                if let Some(parent) = p.parent() {
                    let _ = std::fs::create_dir_all(parent);
                }
                std::fs::File::create(p).map(|_| ()).map_err(|e| format!("{path}: {e}"))
            }
        }
        Some(h) => {
            let q = shq(&path);
            let cmd = if dir {
                format!("[ -e {q} ] && {{ echo 已经存在同名文件; exit 7; }}; mkdir -p {q}")
            } else {
                format!("[ -e {q} ] && {{ echo 已经存在同名文件; exit 7; }}; mkdir -p \"$(dirname {q})\" && : > {q}")
            };
            ssh_exec(&h, port, &cmd).map(|_| ()).map_err(|e| remote_fail(e.as_bytes()).unwrap_or(e))
        }
    }
}

#[tauri::command]
pub async fn fs_rename(host: Option<String>, port: u16, from: String, to: String) -> Result<(), String> {
    check_target(&from)?;
    check_target(&to)?;
    match host {
        None => {
            let dst = std::path::Path::new(&to);
            if dst.exists() {
                return Err("目标已存在".into());
            }
            std::fs::rename(&from, &to).map_err(|e| format!("{from} → {to}: {e}"))
        }
        Some(h) => {
            let cmd = format!(
                "[ -e {t} ] && {{ echo 目标已存在; exit 7; }}; mv -- {f} {t}",
                f = shq(&from),
                t = shq(&to)
            );
            ssh_exec(&h, port, &cmd).map(|_| ()).map_err(|e| remote_fail(e.as_bytes()).unwrap_or(e))
        }
    }
}

#[tauri::command]
pub async fn fs_delete(host: Option<String>, port: u16, path: String) -> Result<(), String> {
    check_target(&path)?;
    match host {
        None => {
            let p = std::path::Path::new(&path);
            let r = if p.is_dir() { std::fs::remove_dir_all(p) } else { std::fs::remove_file(p) };
            r.map_err(|e| format!("{path}: {e}"))
        }
        Some(h) => {
            let cmd = format!("rm -rf -- {}", shq(&path));
            ssh_exec(&h, port, &cmd).map(|_| ()).map_err(|e| remote_fail(e.as_bytes()).unwrap_or(e))
        }
    }
}

#[tauri::command]
pub async fn fs_copy(host: Option<String>, port: u16, from: String, to: String) -> Result<(), String> {
    check_target(&from)?;
    check_target(&to)?;
    match host {
        None => {
            let dst = std::path::Path::new(&to);
            if dst.exists() {
                return Err("目标已存在".into());
            }
            copy_recursive(std::path::Path::new(&from), dst).map_err(|e| format!("{from} → {to}: {e}"))
        }
        Some(h) => {
            let cmd = format!(
                "[ -e {t} ] && {{ echo 目标已存在; exit 7; }}; cp -r -- {f} {t}",
                f = shq(&from),
                t = shq(&to)
            );
            ssh_exec(&h, port, &cmd).map(|_| ()).map_err(|e| remote_fail(e.as_bytes()).unwrap_or(e))
        }
    }
}

fn copy_recursive(from: &std::path::Path, to: &std::path::Path) -> std::io::Result<()> {
    if from.is_dir() {
        std::fs::create_dir_all(to)?;
        for e in std::fs::read_dir(from)? {
            let e = e?;
            copy_recursive(&e.path(), &to.join(e.file_name()))?;
        }
        Ok(())
    } else {
        std::fs::copy(from, to).map(|_| ())
    }
}

// ---------- 下载到本机 ----------

/// 下载的默认落点：本机「下载」文件夹，没有就退回家目录
#[tauri::command]
pub fn download_dir() -> Option<String> {
    let home = std::env::var("USERPROFILE").or_else(|_| std::env::var("HOME")).ok()?;
    let h = std::path::PathBuf::from(&home);
    for name in ["Downloads", "下载"] {
        let p = h.join(name);
        if p.is_dir() {
            return Some(p.to_string_lossy().replace('\\', "/"));
        }
    }
    Some(home.replace('\\', "/"))
}

/// 在 dir 里按「重名补 .cp / .cp2 …」的规矩开一个新文件（和粘贴同一套规则，绝不覆盖已有文件）
fn open_unique(dir: &std::path::Path, name: &str) -> Result<(std::path::PathBuf, std::fs::File), String> {
    for round in 0..100u32 {
        let cand = match round {
            0 => name.to_string(),
            1 => format!("{name}.cp"),
            n => format!("{name}.cp{n}"),
        };
        let p = dir.join(&cand);
        match std::fs::OpenOptions::new().write(true).create_new(true).open(&p) {
            // create_new：并发/竞态下也不会踩到别人刚建好的文件
            Ok(f) => return Ok((p, f)),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(format!("{}: {e}", p.to_string_lossy())),
        }
    }
    Err("同名文件过多，请更换目标文件夹".into())
}

/// 下载到本机：远端文件经一条 ssh 直接流到本地磁盘（不经过内存缓冲，大文件也不撑爆），
/// 本地文件就是复制一份。
///
/// `to` 有两种：
/// - 一个已存在的文件夹 → 按原文件名放进去，重名自动 `a.txt.cp / a.txt.cp2 …`，绝不覆盖
/// - 完整的文件路径（系统「另存为」对话框选的）→ 写到那个名字，覆盖与否对话框那边已经问过了
///
/// 不管哪种，都是先写同目录的临时文件，成功了才改名过去：失败时既不留下半截文件，
/// 也不会把原来的同名文件毁掉。
#[tauri::command]
pub async fn fs_download(host: Option<String>, port: u16, path: String, to: String) -> Result<String, String> {
    check_target(&path)?;
    let to = std::path::PathBuf::from(to.trim().trim_matches('"'));
    let to_dir = to.is_dir();
    let dir = if to_dir {
        to.clone()
    } else {
        match to.parent() {
            Some(p) if p.is_dir() => p.to_path_buf(),
            _ => return Err(format!("目标文件夹不存在：{}", to.to_string_lossy())),
        }
    };
    let name = path
        .trim_end_matches(['/', '\\'])
        .rsplit(['/', '\\'])
        .next()
        .filter(|s| !s.is_empty())
        .ok_or("无法获取文件名")?;

    if let Some(h) = &host {
        // 先问清远端那是个啥：直接 cat 一个目录，错误信息没人看得懂
        let q = shq(&path);
        let cmd = format!("[ -d {q} ] && echo DIR || {{ [ -f {q} ] && echo FILE || echo MISSING; }}");
        let kind = String::from_utf8_lossy(&ssh_exec(h, port, &cmd)?).trim().to_string();
        match kind.as_str() {
            "FILE" => {}
            "DIR" => return Err("暂不支持下载文件夹，可改用终端执行 scp -r".into()),
            _ => return Err(format!("远端不存在此文件：{path}")),
        }
    } else if std::path::Path::new(&path).is_dir() {
        return Err("暂不支持下载文件夹，可改用终端执行 scp -r".into());
    }

    // 临时文件用点开头：真失败了也不显眼，且不和用户自己的文件名撞
    let (tmp, mut file) = open_unique(&dir, &format!(".nifecode-dl-{name}"))?;
    let cleanup = |target: &std::path::Path| {
        let _ = std::fs::remove_file(target); // 半截文件别留在下载目录里
    };

    match host {
        None => {
            // 直接往已经开好的句柄里写（不再按路径开一次；Windows 上也不会跟 create_new 打架）
            if let Err(e) = std::fs::File::open(&path).and_then(|mut src| std::io::copy(&mut src, &mut file)) {
                drop(file);
                cleanup(&tmp);
                return Err(format!("{path}: {e}"));
            }
        }
        Some(h) => {
            let mut child = ssh_command(&h, port)
                .arg(&h)
                .arg(format!("cat -- {}", shq(&path)))
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::piped())
                .spawn()
                .map_err(|e| format!("无法启动 ssh 客户端：{e}"))?;
            // stderr 要有人读，否则写满管道 ssh 会卡在那里
            let errbuf = std::sync::Arc::new(std::sync::Mutex::new(String::new()));
            if let Some(e) = child.stderr.take() {
                let eb = errbuf.clone();
                std::thread::spawn(move || {
                    use std::io::Read;
                    let mut text = String::new();
                    let _ = std::io::BufReader::new(e).read_to_string(&mut text);
                    if let Ok(mut g) = eb.lock() {
                        g.push_str(&text);
                    }
                });
            }
            let copied = child
                .stdout
                .take()
                .ok_or_else(|| "拿不到 ssh 输出".to_string())
                .and_then(|mut out| std::io::copy(&mut out, &mut file).map_err(|e| format!("写入失败：{e}")));
            drop(file);
            let status = child.wait().map_err(|e| e.to_string())?;
            if let Err(e) = copied {
                cleanup(&tmp);
                return Err(e);
            }
            if !status.success() {
                cleanup(&tmp);
                let detail = errbuf.lock().map(|g| g.trim().to_string()).unwrap_or_default();
                return Err(if detail.is_empty() {
                    format!("下载失败（ssh 退出码 {:?}）", status.code())
                } else {
                    detail
                });
            }
        }
    }

    // 落定：文件夹就占个不重名的位置，完整路径就直接盖上去
    let final_path = if to_dir {
        let (p, f) = open_unique(&to, name)?;
        drop(f);
        p
    } else {
        to.clone()
    };
    if let Err(e) = std::fs::rename(&tmp, &final_path) {
        cleanup(&tmp);
        return Err(format!("{}: {e}", final_path.to_string_lossy()));
    }
    Ok(final_path.to_string_lossy().replace('\\', "/"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_batch_dir_listing_sorts_dirs_first() {
        let base = std::env::temp_dir().join(format!("nifecode-list-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(base.join("sub")).unwrap();
        std::fs::write(base.join("b.txt"), "x").unwrap();
        std::fs::write(base.join("a.txt"), "x").unwrap();
        let paths = vec![base.to_string_lossy().replace('\\', "/"), format!("{}/nope", base.to_string_lossy().replace('\\', "/"))];
        let out = local_dir_listings(&paths);
        assert_eq!(out.len(), 2);
        let names: Vec<&str> = out[0].entries.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(names, vec!["sub", "a.txt", "b.txt"]);
        assert!(out[0].entries[0].is_dir);
        assert!(out[0].mtime > 0);
        // 不存在的目录：空列表 + mtime 0，不报错（目录被删掉时树不会整片红）
        assert!(out[1].entries.is_empty());
        assert_eq!(out[1].mtime, 0);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn parses_batch_dir_listing() {
        // 一条命令里连读两个目录：\001M <mtime> <dir> 是头，后面跟名字列表
        let paths = vec!["/home/u/p".to_string(), "/home/u/p/sub".to_string()];
        let raw = b"\x01M 1700000000 /home/u/p\n.bashrc\ndocs/\nmain.rs\n\x01M 1700000001 /home/u/p/sub\nx.txt\n";
        let out = parse_dir_listings(&paths, raw);
        assert_eq!(out.len(), 2);
        assert_eq!(out[0].mtime, 1_700_000_000_000);
        // 目录排前面（和 read_dir 一致）
        assert_eq!(out[0].entries.len(), 3);
        assert_eq!(out[0].entries[0].name, "docs");
        assert!(out[0].entries[0].is_dir);
        assert_eq!(out[0].entries[0].path, "/home/u/p/docs");
        assert_eq!(out[0].entries[1].name, ".bashrc");
        assert_eq!(out[1].mtime, 1_700_000_001_000);
        assert_eq!(out[1].entries.len(), 1);
        assert_eq!(out[1].entries[0].path, "/home/u/p/sub/x.txt");
    }

    #[test]
    fn open_unique_never_overwrites() {
        let base = std::env::temp_dir().join(format!("nifecode-dl-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();
        std::fs::write(base.join("a.txt"), "keep").unwrap();
        let (p1, _f1) = open_unique(&base, "a.txt").unwrap();
        assert_eq!(p1.file_name().unwrap(), "a.txt.cp");
        let (p2, _f2) = open_unique(&base, "a.txt").unwrap();
        assert_eq!(p2.file_name().unwrap(), "a.txt.cp2");
        // 原来那个没被动过
        assert_eq!(std::fs::read_to_string(base.join("a.txt")).unwrap(), "keep");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn local_download_copies_and_renames() {
        let base = std::env::temp_dir().join(format!("nifecode-dl2-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(base.join("out")).unwrap();
        std::fs::write(base.join("a.txt"), "hello").unwrap();
        let src = base.join("a.txt").to_string_lossy().to_string();
        let out = base.join("out").to_string_lossy().to_string();

        let p1 = tauri::async_runtime::block_on(fs_download(None, 22, src.clone(), out.clone())).unwrap();
        assert!(p1.ends_with("/a.txt"), "{p1}");
        assert_eq!(std::fs::read_to_string(&p1).unwrap(), "hello");
        // 再下一次：同名文件已经在了，自动改成 a.txt.cp，源文件不动
        let p2 = tauri::async_runtime::block_on(fs_download(None, 22, src, out)).unwrap();
        assert!(p2.ends_with("/a.txt.cp"), "{p2}");
        assert_eq!(std::fs::read_to_string(&p2).unwrap(), "hello");
        // 源文件不存在：报错，并且不能在下载目录里留一个空文件（连临时文件也不能留）
        let nope = base.join("nope.txt").to_string_lossy().to_string();
        let out2 = base.join("out").to_string_lossy().to_string();
        assert!(tauri::async_runtime::block_on(fs_download(None, 22, nope, out2)).is_err());
        let left: Vec<_> = std::fs::read_dir(base.join("out")).unwrap().map(|e| e.unwrap().file_name()).collect();
        assert_eq!(left.len(), 2, "{left:?}"); // 只有 a.txt 和 a.txt.cp

        // 「另存为」给了完整路径：直接写成那个名字（同名覆盖），不留 .cp
        let exact = base.join("out/renamed.txt").to_string_lossy().to_string();
        std::fs::write(&exact, "old").unwrap();
        let p3 = tauri::async_runtime::block_on(fs_download(None, 22, base.join("a.txt").to_string_lossy().to_string(), exact.clone())).unwrap();
        assert_eq!(p3, exact.replace('\\', "/"));
        assert_eq!(std::fs::read_to_string(&exact).unwrap(), "hello");
        // 目录里不能残留临时文件
        let junk: Vec<_> = std::fs::read_dir(base.join("out")).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().to_string()).filter(|n| n.starts_with('.')).collect();
        assert!(junk.is_empty(), "{junk:?}");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn read_file_returns_size_before_content() {
        // 先问大小：超过调用方给的上限就只回字节数，不读盘（远端的白传 50MB 就是这么省下来的）
        let base = std::env::temp_dir().join(format!("nifecode-size-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();
        let p = base.join("big.txt").to_string_lossy().to_string();
        std::fs::write(&p, "0123456789").unwrap();

        let small = tauri::async_runtime::block_on(read_file(None, 22, p.clone(), None, Some(4))).unwrap();
        assert!(small.truncated, "超过 4 字节应该只回大小");
        assert_eq!(small.size, 10);
        assert!(small.content.is_empty());
        assert!(!small.binary);

        // 上限给够：拿到正文，truncated = false
        let full = tauri::async_runtime::block_on(read_file(None, 22, p.clone(), None, Some(1024))).unwrap();
        assert!(!full.truncated);
        assert_eq!(full.content, "0123456789");
        assert_eq!(full.size, 10);

        // 不传上限就走默认（96MB）：普通文件照样能开
        let dflt = tauri::async_runtime::block_on(read_file(None, 22, p, None, None)).unwrap();
        assert!(!dflt.truncated);
        assert_eq!(dflt.content, "0123456789");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn host_alias_is_per_port() {
        // 22 端口保持原样（跟 ssh 自己的写法一致），其它端口带方括号端口
        assert_eq!(host_alias("10.0.0.1", 22), "10.0.0.1");
        assert_eq!(host_alias("10.0.0.1", 2222), "[10.0.0.1]:2222");
        // 同一个 IP 不同端口必须是两条不同的记录，否则指纹会互相顶掉
        assert_ne!(host_alias("10.0.0.1", 22), host_alias("10.0.0.1", 2222));
        assert_ne!(host_alias("10.0.0.1", 2222), host_alias("10.0.0.1", 2223));
    }

    #[test]
    fn known_host_args_point_at_our_own_file() {
        let args = known_host_args("example.com", 2222);
        let joined = args.join(" ");
        // 路径里不能有反斜杠：ssh 在 Windows 上对反斜杠支持不稳
        let kh = joined
            .split(' ')
            .find(|a| a.starts_with("UserKnownHostsFile="))
            .expect("缺少 UserKnownHostsFile");
        assert!(kh.ends_with("nifecode_known_hosts"), "{kh}");
        assert!(!kh.contains('\\'), "{kh}");
        // 指纹按 host:port 分开存，并且不再按 IP 记第二条
        assert!(joined.contains("HostKeyAlias=[example.com]:2222"), "{joined}");
        assert!(joined.contains("CheckHostIP=no"), "{joined}");
    }
}

#[cfg(test)]
mod perf_tests {
    use super::{has_bytes, match_case, replace_text, walk_repos, Globs, Matcher};

    #[test]
    fn matcher_case_word_regex() {
        let hits = |m: &Matcher, line: &str| m.find_all(line);
        // 大小写：ci 命中、区分大小写不命中
        assert_eq!(hits(&Matcher::new("Foo", true, false, false).unwrap(), "a foo b").len(), 1);
        assert!(hits(&Matcher::new("Foo", false, false, false).unwrap(), "a foo b").is_empty());
        // 整词：foo 命中 (foo)、foo-bar，不命中 foobar / my_foo
        let w = Matcher::new("foo", false, true, false).unwrap();
        assert_eq!(hits(&w, "let foo = 1"), vec![(4, 3)]);
        assert_eq!(hits(&w, "foo-bar").len(), 1);
        assert!(hits(&w, "foobar").is_empty());
        assert!(hits(&w, "my_foo").is_empty());
        // 一行多处命中 / 正则
        assert_eq!(hits(&Matcher::new("ab", false, false, false).unwrap(), "ab-ab"), vec![(0, 2), (3, 2)]);
        let r = Matcher::new(r"fo+", false, false, true).unwrap();
        assert_eq!(hits(&r, "ffoo"), vec![(1, 3)]); // fo+ 在 ff oo 里从第 2 个字符起
        assert!(hits(&Matcher::new(r"fo+", false, true, true).unwrap(), "ffood").is_empty());
        // 正则写错要报出来，别静默零结果
        assert!(Matcher::new("a(", false, false, true).is_err());
        assert!(hits(&Matcher::new("", false, false, false).unwrap(), "anything").is_empty());
    }

    #[test]
    fn replace_honours_flags_and_preserve_case() {
        let m = Matcher::new("foo", true, false, false).unwrap();
        assert_eq!(replace_text("Foo foo
bar
", &m, "baz", false), ("baz baz
bar
".into(), 2));
        // 保留大小写：全大写 / 首字母大写 / 全小写
        assert_eq!(match_case("FOO", "bar"), "BAR");
        assert_eq!(match_case("Foo", "bar"), "Bar");
        assert_eq!(match_case("foo", "bar"), "bar");
        assert_eq!(replace_text("FOO", &m, "quux", true).0, "QUUX");
        // 整词 + 正则也照做
        let w = Matcher::new("foo", false, true, false).unwrap();
        assert_eq!(replace_text("foo foobar", &w, "x", false).0, "x foobar");
        let r = Matcher::new(r"\d+", false, false, true).unwrap();
        assert_eq!(replace_text("a1 b22", &r, "N", false).0, "aN bN");
        // 没有命中就别动原文（含换行符原样）
        let none = Matcher::new("zzz", false, false, false).unwrap();
        assert_eq!(replace_text("keep
me", &none, "x", false), ("keep
me".into(), 0));
    }

    #[test]
    fn include_exclude_globs() {
        let g = Globs::new("*.ts", "");
        assert!(g.allows("src/main.ts")); // 没写 / 的写法等于 **/*.ts
        assert!(!g.allows("src/main.js"));
        let g = Globs::new("src/**,*.md", "");
        assert!(g.allows("src/a/b.rs"));
        assert!(g.allows("README.md"));
        assert!(!g.allows("target/x.rs"));
        let g = Globs::new("", "**/node_modules/**,*.min.js");
        assert!(!g.allows("a/node_modules/b/c.js"));
        assert!(!g.allows("dist/app.min.js"));
        assert!(g.allows("dist/app.js"));
        // 两边都空 = 全放行
        assert!(Globs::new("", "").allows("whatever.txt"));
    }

    #[test]
    fn has_bytes_boundaries() {
        assert!(has_bytes(b"hello world", b"world"));
        assert!(has_bytes(b"aaa", b"a"));
        assert!(has_bytes(b"xxab", b"ab")); // 命中贴着尾部
        assert!(!has_bytes(b"hello", b"world"));
        assert!(!has_bytes(b"hi", b"hello")); // 比 haystack 长
        assert!(!has_bytes(b"ab", b"abc")); // 只差一个字节
        assert!(!has_bytes(b"abc", b"")); // 空串不算命中
        assert!(!has_bytes(b"", b"x"));
    }

    #[test]
    fn walk_repos_skips_heavy_dirs_and_finds_root() {
        let base = std::env::temp_dir().join(format!("nifecode-repos-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(base.join("sub/.git")).unwrap();
        std::fs::create_dir_all(base.join("node_modules/x/.git")).unwrap();
        let mut out = Vec::new();
        let mut budget = 300;
        walk_repos(&base, "", 0, 3, &mut budget, &mut out);
        assert_eq!(out, vec!["sub".to_string()]); // 根不是仓库，node_modules 不进去
        std::fs::create_dir_all(base.join(".git")).unwrap();
        let mut out2 = Vec::new();
        let mut budget2 = 300;
        walk_repos(&base, "", 0, 3, &mut budget2, &mut out2);
        assert_eq!(out2, vec![String::new(), "sub".to_string()]); // "" = 根目录排第一
        let _ = std::fs::remove_dir_all(&base);
    }
}
