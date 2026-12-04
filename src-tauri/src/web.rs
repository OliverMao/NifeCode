// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 OliverMao — NifeCode, 见仓库根目录 LICENSE
//! 浏览器标签页用的小工具：探一下某个地址有没有在监听。
//!
//! 内嵌网页连不上时，Chromium 只会甩一张 ERR_CONNECTION_REFUSED 的错误页，
//! 用户分不清是「服务没起来」「端口写错了」还是「被防火墙拦了」。
//! 打开之前先在这边试连一次，前端就能直接说人话（端口上没有服务在监听）。

use std::net::{TcpStream, ToSocketAddrs};
use std::time::Duration;

/// 同步试连：能连上就 true。解析不了主机名也算连不上。
fn dial(host: &str, port: u16) -> bool {
    let Ok(addrs) = (host, port).to_socket_addrs() else {
        return false;
    };
    let timeout = Duration::from_millis(600);
    addrs
        .into_iter()
        .any(|addr| TcpStream::connect_timeout(&addr, timeout).is_ok())
}

/// 能不能连上 `host:port`。连不上不报错，返回 false —— 这只是个提示，不是校验。
#[tauri::command]
pub async fn web_probe(host: String, port: u16) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || dial(&host, port))
        .await
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    /// 起一个本地端口再探：应该连得上；关掉以后应该连不上
    #[test]
    fn probe_reports_listening_port() {
        let l = TcpListener::bind("127.0.0.1:0").expect("bind");
        let port = l.local_addr().expect("addr").port();
        assert!(dial("127.0.0.1", port));
        drop(l);
        assert!(!dial("127.0.0.1", port));
    }

    /// 解析不了的主机名：返回 false，不要把「探活失败」变成「打开失败」
    #[test]
    fn probe_swallows_bad_host() {
        assert!(!dial("no-such-host.invalid", 80));
    }
}
