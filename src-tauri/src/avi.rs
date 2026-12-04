// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 OliverMao — NifeCode, 见仓库根目录 LICENSE
//! MJPEG-AVI 预览：不解码视频，直接把每一帧当 JPEG 取出来交给前端画。
//!
//! WebView2（Chromium）不认 AVI 容器、也不认 MJPEG，但 JPEG 本身当然认；而 MJPEG 的每一帧
//! 就是一张完整 JPEG。所以「按帧取 JPEG + canvas 播」既不依赖 ffmpeg，也不挑帧内编码细节，
//! 本地/远端都是一条路：只把要播的那几帧的字节拿过来。

use base64::Engine;
use serde::Serialize;
use std::io::{Read, Seek, SeekFrom};
use std::sync::{Arc, Mutex, OnceLock};

const B64: base64::engine::GeneralPurpose = base64::engine::general_purpose::STANDARD;
/// 一次最多取这么多帧（拖进度条时别一口气把整个文件拉回来）
const MAX_BATCH: u32 = 240;
/// 一批原始字节的上限，超了就少取几帧
const MAX_BATCH_BYTES: u64 = 96 * 1024 * 1024;

#[derive(Serialize, Clone)]
pub struct AviMeta {
    pub width: u32,
    pub height: u32,
    pub fps: f64,
    pub frames: u32,
    pub codec: String,
    /// 有没有音轨（这里只播画面，前端提示一句）
    pub audio: bool,
}

#[derive(Serialize)]
pub struct AviBatch {
    /// 这一批的帧数据原样拼在一起（base64），前端按 lens 切开
    pub b64: String,
    pub lens: Vec<u32>,
}

pub struct AviFile {
    pub meta: AviMeta,
    entries: Vec<(u64, u32)>, // (帧数据在文件里的偏移, 长度)
    host: Option<String>,
    port: u16,
    path: String,
    len: u64,
    mtime: u64,
    at: std::time::Instant,
}

trait ReadAt {
    fn read_at(&self, off: u64, len: usize) -> Result<Vec<u8>, String>;
}

struct LocalFile(String);

impl ReadAt for LocalFile {
    fn read_at(&self, off: u64, len: usize) -> Result<Vec<u8>, String> {
        let mut f = std::fs::File::open(&self.0).map_err(|e| format!("{}: {e}", self.0))?;
        f.seek(SeekFrom::Start(off)).map_err(|e| e.to_string())?;
        let mut buf = vec![0u8; len];
        let mut got = 0;
        while got < len {
            match f.read(&mut buf[got..]) {
                Ok(0) => break,
                Ok(n) => got += n,
                Err(e) => return Err(e.to_string()),
            }
        }
        buf.truncate(got);
        Ok(buf)
    }
}

struct RemoteFile {
    host: String,
    port: u16,
    path: String,
}

impl ReadAt for RemoteFile {
    fn read_at(&self, off: u64, len: usize) -> Result<Vec<u8>, String> {
        // tail -c +N 是 1 基偏移；只取需要的那段，别把整个文件背回来
        let cmd = format!(
            "tail -c +{} -- {} | head -c {}",
            off + 1,
            crate::fsops::shq(&self.path),
            len
        );
        crate::fsops::ssh_exec(&self.host, self.port, &cmd)
    }
}

fn le32(b: &[u8], off: usize) -> u32 {
    u32::from_le_bytes([b[off], b[off + 1], b[off + 2], b[off + 3]])
}

fn fourcc(b: &[u8], off: usize) -> String {
    if off + 4 > b.len() {
        return String::new();
    }
    String::from_utf8_lossy(&b[off..off + 4]).trim().to_string()
}

/// hdrl 里我们需要的东西
#[derive(Default)]
struct Hdr {
    micro: u32,
    total: u32,
    width: u32,
    height: u32,
    scale: u32,
    rate: u32,
    handler: String, // strh.fccHandler
    bitfmt: String,  // strf.biCompression
    audio: bool,
}

fn parse_strl(body: &[u8], h: &mut Hdr) {
    let mut pos = 0usize;
    while pos + 8 <= body.len() {
        let id = &body[pos..pos + 4];
        let size = le32(body, pos + 4) as usize;
        let data = pos + 8;
        if data + size > body.len() {
            break;
        }
        if id == b"strh" && size >= 56 {
            let ty = fourcc(body, data);
            if ty == "vids" {
                h.handler = fourcc(body, data + 4);
                h.scale = le32(body, data + 20);
                h.rate = le32(body, data + 24);
            } else if ty == "auds" {
                h.audio = true;
            }
        } else if id == b"strf" && size >= 20 {
            let fmt = fourcc(body, data + 16);
            if !fmt.is_empty() {
                h.bitfmt = fmt;
            }
        }
        pos = data + size + (size & 1);
    }
}

fn parse_hdrl(body: &[u8], h: &mut Hdr) {
    let mut pos = 0usize;
    while pos + 12 <= body.len() {
        let id = &body[pos..pos + 4];
        let size = le32(body, pos + 4) as usize;
        let data = pos + 8;
        if data + size > body.len() {
            break;
        }
        if id == b"avih" && size >= 40 {
            h.micro = le32(body, data);
            h.total = le32(body, data + 16);
            h.width = le32(body, data + 32);
            h.height = le32(body, data + 36);
        } else if id == b"LIST" && fourcc(body, data) == "strl" && size > 4 {
            parse_strl(&body[data + 4..data + size], h);
        }
        pos = data + size + (size & 1);
    }
}

/// 把一段 AVI 解析出来：hdrl 拿尺寸/帧率/编码，idx1 拿每一帧的位置
fn parse(r: &dyn ReadAt) -> Result<AviFile, String> {
    let head = r.read_at(0, 1 << 18)?; // 256KB：hdrl 一般不到几 KB
    if head.len() < 12 || &head[0..4] != b"RIFF" || &head[8..12] != b"AVI " {
        return Err("不是 AVI 文件".into());
    }
    let riff_end = le32(&head, 4) as u64 + 8;

    // 头里的块优先从这一块缓冲里取，取不到再单读一段（远端就少一次 ssh）
    let at = |off: u64, len: usize| -> Result<Vec<u8>, String> {
        let end = off + len as u64;
        if end <= head.len() as u64 {
            return Ok(head[off as usize..end as usize].to_vec());
        }
        r.read_at(off, len)
    };

    let mut hdr = Hdr::default();
    let mut movi_fourcc: Option<u64> = None; // 'movi' 四个字母的位置
    let mut movi_data: Option<u64> = None; // 第一个块头的位置
    let mut idx1: Option<(u64, u64)> = None;

    let mut pos = 12u64;
    while pos + 12 <= riff_end {
        let h = at(pos, 12)?;
        if h.len() < 12 {
            break;
        }
        let id = &h[0..4];
        let size = le32(&h, 4) as u64;
        let next = pos + 8 + size + (size & 1);
        if id == b"LIST" {
            match &h[8..12] {
                b"hdrl" => {
                    let body = at(pos + 12, size.saturating_sub(4) as usize)?;
                    parse_hdrl(&body, &mut hdr);
                }
                b"movi" => {
                    movi_fourcc = Some(pos + 8);
                    movi_data = Some(pos + 12);
                }
                _ => {}
            }
            pos = next;
        } else if id == b"idx1" {
            idx1 = Some((pos + 8, size));
            break;
        } else {
            pos = next;
        }
    }

    let (idx_off, idx_size) = idx1.ok_or(
        "这个 AVI 没有 idx1 索引（OpenDML / 没写完的文件），没法逐帧预览；可以用 `ffmpeg -i a.avi -c copy b.avi` 重新封装一份",
    )?;
    if idx_size == 0 || idx_size > 64 * 1024 * 1024 {
        return Err("AVI 索引大小不对，读不了".into());
    }
    let idx = at(idx_off, idx_size as usize)?;

    // idx1 每条 16 字节：ckid / flags / offset / length
    let mut chunks: Vec<(String, u64, u32)> = Vec::new();
    for i in 0..idx.len() / 16 {
        let e = &idx[i * 16..i * 16 + 16];
        let id = fourcc(e, 0);
        let off = le32(e, 8) as u64;
        let len = le32(e, 12);
        // 只认视频块：##dc / ##db
        if id.len() == 4 && id.as_bytes()[2] == b'd' && (id.as_bytes()[3] == b'c' || id.as_bytes()[3] == b'b') {
            chunks.push((id, off, len));
        }
    }
    if chunks.is_empty() {
        return Err("AVI 里没有找到视频帧索引".into());
    }

    // idx1 的 offset 以哪里为基准，各家写得不一样（'movi' 四字母 / 数据起点 / 文件起点）。
    // 挨个试，用「这个位置真的有一个块头，且长度对得上」来判定，别靠猜。
    let mut base: Option<u64> = None;
    let mut cands: Vec<u64> = Vec::new();
    if let Some(v) = movi_fourcc {
        cands.push(v);
    }
    if let Some(v) = movi_data {
        cands.push(v);
    }
    cands.push(0);
    for cand in cands {
        let mut ok = true;
        for (id, off, len) in chunks.iter().take(3) {
            let p = cand.saturating_add(*off);
            let probe = match at(p, 16) {
                Ok(v) => v,
                Err(_) => {
                    ok = false;
                    break;
                }
            };
            if probe.len() < 16 || &probe[0..4] != id.as_bytes() || le32(&probe, 4) != *len {
                ok = false;
                break;
            }
        }
        if ok {
            base = Some(cand);
            break;
        }
    }
    let base = base.ok_or("AVI 的索引和实际数据对不上，读不了")?;
    let entries: Vec<(u64, u32)> = chunks.iter().map(|(_, off, len)| (base + off + 8, *len)).collect();
    // 第一帧必须是 JPEG（FF D8），否则说明这不是 MJPEG（或者索引还是不对）
    if let Ok(sig) = r.read_at(entries[0].0, 2) {
        if sig.len() < 2 || sig[0] != 0xFF || sig[1] != 0xD8 {
            return Err("AVI 里的视频帧不是 JPEG（不是 MJPEG）".into());
        }
    }

    let handler = if hdr.handler.is_empty() { hdr.bitfmt.clone() } else { hdr.handler.clone() };
    let fps = if hdr.rate > 0 && hdr.scale > 0 {
        hdr.rate as f64 / hdr.scale as f64
    } else if hdr.micro > 0 {
        1_000_000.0 / hdr.micro as f64
    } else {
        25.0
    };
    let meta = AviMeta {
        width: hdr.width.max(1),
        height: hdr.height.max(1),
        fps: if fps.is_finite() && fps > 0.1 && fps < 1000.0 { fps } else { 25.0 },
        frames: entries.len() as u32,
        codec: handler.to_uppercase(),
        audio: hdr.audio,
    };
    Ok(AviFile {
        meta,
        entries,
        host: None,
        port: 22,
        path: String::new(),
        len: 0,
        mtime: 0,
        at: std::time::Instant::now(),
    })
}

// ---------- 缓存：一次预览会连着问好几次（meta + 一批批取帧），别每次都重新解析 ----------

fn cache() -> &'static Mutex<Vec<Arc<AviFile>>> {
    static CACHE: OnceLock<Mutex<Vec<Arc<AviFile>>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(Vec::new()))
}

fn cached(host: &Option<String>, port: u16, path: &str) -> Option<Arc<AviFile>> {
    let g = cache().lock().ok()?;
    g.iter().rev().find(|f| f.path == path && f.host == *host && f.port == port).cloned()
}

fn open_file(host: Option<String>, port: u16, path: &str) -> Result<Arc<AviFile>, String> {
    let mut len = 0u64;
    let mut mtime = 0u64;
    if host.is_none() {
        let meta = std::fs::metadata(path).map_err(|e| format!("{path}: {e}"))?;
        len = meta.len();
        mtime = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
    }
    if let Some(f) = cached(&host, port, path) {
        // 本地文件改过就重解析；远端靠 60 秒的保鲜期（每次取帧都 ssh 一次太贵）
        let fresh = if host.is_none() {
            f.len == len && f.mtime == mtime
        } else {
            f.at.elapsed() < std::time::Duration::from_secs(60)
        };
        if fresh {
            return Ok(f);
        }
    }

    let file = match &host {
        None => parse(&LocalFile(path.to_string()))?,
        Some(h) => parse(&RemoteFile { host: h.clone(), port, path: path.to_string() })?,
    };
    let mut out = file;
    out.host = host;
    out.port = port;
    out.path = path.to_string();
    out.len = len;
    out.mtime = mtime;
    out.at = std::time::Instant::now();
    let shared = Arc::new(out);
    if let Ok(mut g) = cache().lock() {
        if g.len() >= 8 {
            g.remove(0);
        }
        g.push(shared.clone());
    }
    Ok(shared)
}

#[tauri::command]
pub async fn avi_meta(host: Option<String>, port: u16, path: String) -> Result<AviMeta, String> {
    Ok(open_file(host, port, &path)?.meta.clone())
}

/// 取一段连续帧。远端合成一条 ssh 只传这一段的字节，前端按 lens 切开。
#[tauri::command]
pub async fn avi_frames(
    host: Option<String>,
    port: u16,
    path: String,
    from: u32,
    count: u32,
) -> Result<AviBatch, String> {
    let f = open_file(host, port, &path)?;
    let total = f.entries.len() as u32;
    if total == 0 {
        return Err("这个 AVI 里没有视频帧".into());
    }
    let from = from.min(total - 1);
    let mut count = count.clamp(1, MAX_BATCH).min(total - from);
    // 一段太大的话（超大分辨率/超长 GOP），退一步少取几帧
    loop {
        let (last_off, last_len) = f.entries[(from + count - 1) as usize];
        let start_off = f.entries[from as usize].0;
        if last_off + last_len as u64 - start_off <= MAX_BATCH_BYTES || count <= 2 {
            break;
        }
        count = (count / 2).max(2);
    }
    let (last_off, last_len) = f.entries[(from + count - 1) as usize];
    let start_off = f.entries[from as usize].0;
    let span = (last_off + last_len as u64 - start_off) as usize;

    let buf = match &f.host {
        None => LocalFile(f.path.clone()).read_at(start_off, span)?,
        Some(h) => RemoteFile { host: h.clone(), port: f.port, path: f.path.clone() }.read_at(start_off, span)?,
    };

    let mut out: Vec<u8> = Vec::with_capacity(span);
    let mut lens: Vec<u32> = Vec::with_capacity(count as usize);
    for i in from..from + count {
        let (off, len) = f.entries[i as usize];
        let s = (off - start_off) as usize;
        let e = s + len as usize;
        if e > buf.len() {
            return Err("帧数据不完整（文件被改过？）".into());
        }
        out.extend_from_slice(&buf[s..e]);
        lens.push(len);
    }
    Ok(AviBatch { b64: B64.encode(out), lens })
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Mem(Vec<u8>);

    impl ReadAt for Mem {
        fn read_at(&self, off: u64, len: usize) -> Result<Vec<u8>, String> {
            let s = off as usize;
            if s >= self.0.len() {
                return Ok(Vec::new());
            }
            Ok(self.0[s..(s + len).min(self.0.len())].to_vec())
        }
    }

    fn chunk(id: &[u8; 4], data: &[u8]) -> Vec<u8> {
        let mut v = Vec::new();
        v.extend_from_slice(id);
        v.extend_from_slice(&(data.len() as u32).to_le_bytes());
        v.extend_from_slice(data);
        if data.len() % 2 == 1 {
            v.push(0);
        }
        v
    }

    fn u32b(v: u32) -> [u8; 4] {
        v.to_le_bytes()
    }

    /// 手搓一个最小 AVI：hdrl(avih + strl(strh,strf)) + movi(两帧) + idx1
    fn build_avi(base_extra: u32) -> Vec<u8> {
        let mut avih = Vec::new();
        avih.extend_from_slice(&u32b(40000)); // 25fps
        for _ in 0..3 {
            avih.extend_from_slice(&u32b(0));
        }
        avih.extend_from_slice(&u32b(2)); // dwTotalFrames
        avih.extend_from_slice(&u32b(0));
        avih.extend_from_slice(&u32b(1)); // dwStreams
        avih.extend_from_slice(&u32b(0));
        avih.extend_from_slice(&u32b(320)); // width
        avih.extend_from_slice(&u32b(240)); // height
        for _ in 0..4 {
            avih.extend_from_slice(&u32b(0));
        }

        let mut strh = Vec::new();
        strh.extend_from_slice(b"vids");
        strh.extend_from_slice(b"MJPG");
        strh.extend_from_slice(&u32b(0));
        strh.extend_from_slice(&[0, 0, 0, 0]);
        strh.extend_from_slice(&u32b(0)); // initial
        strh.extend_from_slice(&u32b(1)); // scale
        strh.extend_from_slice(&u32b(25)); // rate
        strh.extend_from_slice(&u32b(0));
        strh.extend_from_slice(&u32b(2)); // length
        strh.extend_from_slice(&u32b(0));
        strh.extend_from_slice(&u32b(0));
        strh.extend_from_slice(&u32b(0));
        strh.extend_from_slice(&[0, 0, 0, 0, 0, 0, 0, 0]);

        let mut strf = Vec::new();
        strf.extend_from_slice(&u32b(40));
        strf.extend_from_slice(&u32b(320));
        strf.extend_from_slice(&u32b(240));
        strf.extend_from_slice(&[1, 0, 24, 0]);
        strf.extend_from_slice(b"MJPG");
        strf.extend_from_slice(&u32b(0));
        for _ in 0..4 {
            strf.extend_from_slice(&u32b(0));
        }

        let mut strl = Vec::new();
        strl.extend_from_slice(&chunk(b"strh", &strh));
        strl.extend_from_slice(&chunk(b"strf", &strf));

        let mut hdrl = Vec::new();
        hdrl.extend_from_slice(&chunk(b"avih", &avih));
        hdrl.extend_from_slice(b"LIST");
        hdrl.extend_from_slice(&u32b(strl.len() as u32 + 4));
        hdrl.extend_from_slice(b"strl");
        hdrl.extend_from_slice(&strl);

        // 两帧假 JPEG
        let f1 = vec![0xFF, 0xD8, 1, 2, 3, 0xFF, 0xD9];
        let f2 = vec![0xFF, 0xD8, 4, 5, 0xFF, 0xD9];
        let mut movi_data = Vec::new();
        let off1 = movi_data.len();
        movi_data.extend_from_slice(&chunk(b"00dc", &f1));
        let off2 = movi_data.len();
        movi_data.extend_from_slice(&chunk(b"00dc", &f2));

        let mut file = Vec::new();
        file.extend_from_slice(b"RIFF");
        file.extend_from_slice(&u32b(0)); // 占位，最后填
        file.extend_from_slice(b"AVI ");
        file.extend_from_slice(b"LIST");
        file.extend_from_slice(&u32b(hdrl.len() as u32 + 4));
        file.extend_from_slice(b"hdrl");
        file.extend_from_slice(&hdrl);
        file.extend_from_slice(b"LIST");
        file.extend_from_slice(&u32b(movi_data.len() as u32 + 4));
        file.extend_from_slice(b"movi");
        file.extend_from_slice(&movi_data);

        // idx1：offset 以 'movi' 四字母为基准（ffmpeg 的写法），base_extra=4 时以数据起点为基准
        let mut idx = Vec::new();
        for (id, off, data) in [("00dc", off1, &f1), ("00dc", off2, &f2)] {
            idx.extend_from_slice(id.as_bytes());
            idx.extend_from_slice(&u32b(0x10));
            idx.extend_from_slice(&u32b(off as u32 + base_extra));
            idx.extend_from_slice(&u32b(data.len() as u32));
        }
        file.extend_from_slice(b"idx1");
        file.extend_from_slice(&u32b(idx.len() as u32));
        file.extend_from_slice(&idx);

        let riff = (file.len() - 8) as u32;
        file[4..8].copy_from_slice(&u32b(riff));
        file
    }

    #[test]
    fn parses_mjpeg_avi_and_frame_slices() {
        let bytes = build_avi(0); // 以 'movi' 四字母为基准
        let f = parse(&Mem(bytes)).unwrap();
        assert_eq!(f.meta.width, 320);
        assert_eq!(f.meta.height, 240);
        assert!((f.meta.fps - 25.0).abs() < 0.01);
        assert_eq!(f.meta.frames, 2);
        assert_eq!(f.meta.codec, "MJPG");
        assert!(!f.meta.audio);
        // 帧偏移要正好指向 JPEG 的 FFD8
        let m = Mem(build_avi(0));
        let sig = m.read_at(f.entries[0].0, 2).unwrap();
        assert_eq!(sig, vec![0xFF, 0xD8]);
    }

    #[test]
    fn accepts_data_start_based_index() {
        // 有些封装把 offset 写成相对 movi 数据起点，差 4 个字节，也得认
        let f = parse(&Mem(build_avi(4))).unwrap();
        assert_eq!(f.meta.frames, 2);
    }

    #[test]
    fn rejects_non_avi() {
        assert!(parse(&Mem(b"not an avi file at all".to_vec())).is_err());
    }
}
