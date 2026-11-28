#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use base64::Engine;
use chrono::Local;
use proxypilot_core::{load_config, generate_pac, AppConfig, ProxyChain, ProxyNode, ProxyProtocol};
use serde::Serialize;
use std::collections::VecDeque;
use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::RwLock;
use tokio::time::timeout;

const MAX_LOGS: usize = 150;

#[derive(Debug, Clone, Serialize)]
struct TrafficLogEntry {
    ts: String,
    route: String,
    target: String,
    detail: String,
}

#[derive(Debug, Serialize)]
struct DaemonHealth {
    status: &'static str,
    pid: u32,
    uptime_sec: u64,
    active_connections: u64,
    total_connections: u64,
    proxied_connections: u64,
    direct_fallbacks: u64,
    listen_ports: Vec<u16>,
}

struct DaemonState {
    config: RwLock<AppConfig>,
    logs: RwLock<VecDeque<TrafficLogEntry>>,
    started_at: Instant,
    active_connections: AtomicU64,
    total_connections: AtomicU64,
    proxied_connections: AtomicU64,
    direct_fallbacks: AtomicU64,
}

impl DaemonState {
    fn new(config: AppConfig) -> Self {
        Self {
            config: RwLock::new(config),
            logs: RwLock::new(VecDeque::with_capacity(MAX_LOGS)),
            started_at: Instant::now(),
            active_connections: AtomicU64::new(0),
            total_connections: AtomicU64::new(0),
            proxied_connections: AtomicU64::new(0),
            direct_fallbacks: AtomicU64::new(0),
        }
    }

    async fn push_log(&self, route: &str, target: &str, detail: &str) {
        let entry = TrafficLogEntry {
            ts: Local::now().format("%H:%M:%S").to_string(),
            route: route.to_string(),
            target: target.to_string(),
            detail: detail.to_string(),
        };
        let mut logs = self.logs.write().await;
        if logs.len() >= MAX_LOGS {
            logs.pop_front();
        }
        logs.push_back(entry);
    }
}

#[tokio::main]
async fn main() {
    let config = load_config();
    let ports = config.listen_ports.clone();
    let control_port = config.control_port;
    let state = Arc::new(DaemonState::new(config));

    let mut handles = Vec::new();

    for port in ports {
        let st = state.clone();
        handles.push(tokio::spawn(async move {
            run_proxy_listener(port, st).await;
        }));
    }

    let ctrl_state = state.clone();
    handles.push(tokio::spawn(async move {
        run_control_server(control_port, ctrl_state).await;
    }));

    for h in handles {
        let _ = h.await;
    }
}

async fn run_proxy_listener(port: u16, state: Arc<DaemonState>) {
    let addr = format!("127.0.0.1:{}", port);
    let Ok(listener) = TcpListener::bind(&addr).await else {
        return;
    };
    loop {
        let Ok((stream, _)) = listener.accept().await else {
            continue;
        };
        let st = state.clone();
        tokio::spawn(async move {
            st.total_connections.fetch_add(1, Ordering::Relaxed);
            st.active_connections.fetch_add(1, Ordering::Relaxed);
            let _ = handle_client(stream, st.clone()).await;
            st.active_connections.fetch_sub(1, Ordering::Relaxed);
        });
    }
}

async fn handle_client(client: TcpStream, state: Arc<DaemonState>) -> std::io::Result<()> {
    let mut first = [0u8; 1];
    client.peek(&mut first).await?;

    if first[0] == 0x05 {
        handle_socks5(client, state).await
    } else {
        handle_http(client, state).await
    }
}

async fn handle_socks5(mut client: TcpStream, state: Arc<DaemonState>) -> std::io::Result<()> {
    let mut header = [0u8; 2];
    client.read_exact(&mut header).await?;
    if header[0] != 5 {
        return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "Not SOCKS5"));
    }
    let n_methods = header[1] as usize;
    let mut methods = vec![0u8; n_methods];
    client.read_exact(&mut methods).await?;
    // Reply: no auth (0x00)
    client.write_all(&[0x05, 0x00]).await?;

    let mut req = [0u8; 4];
    client.read_exact(&mut req).await?;
    if req[1] != 0x01 {
        // Only CONNECT supported
        client.write_all(&[0x05, 0x07, 0x00, 0x01, 0, 0, 0, 0, 0, 0]).await?;
        return Ok(());
    }

    let dest_host = match req[3] {
        0x01 => {
            let mut ip = [0u8; 4];
            client.read_exact(&mut ip).await?;
            Ipv4Addr::from(ip).to_string()
        }
        0x03 => {
            let mut len = [0u8; 1];
            client.read_exact(&mut len).await?;
            let mut domain = vec![0u8; len[0] as usize];
            client.read_exact(&mut domain).await?;
            String::from_utf8_lossy(&domain).to_string()
        }
        0x04 => {
            let mut ip = [0u8; 16];
            client.read_exact(&mut ip).await?;
            Ipv6Addr::from(ip).to_string()
        }
        _ => {
            client.write_all(&[0x05, 0x08, 0x00, 0x01, 0, 0, 0, 0, 0, 0]).await?;
            return Ok(());
        }
    };

    let mut port_buf = [0u8; 2];
    client.read_exact(&mut port_buf).await?;
    let dest_port = u16::from_be_bytes(port_buf);

    match connect_with_routing(&dest_host, dest_port, &state).await {
        Ok(mut remote) => {
            client.write_all(&[0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]).await?;
            let _ = tokio::io::copy_bidirectional(&mut client, &mut remote).await;
        }
        Err(e) => {
            let _ = client.write_all(&[0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0]).await;
            state.push_log("ERROR", &format!("{}:{}", dest_host, dest_port), &e.to_string()).await;
        }
    }
    Ok(())
}

async fn handle_http(client: TcpStream, state: Arc<DaemonState>) -> std::io::Result<()> {
    let mut reader = BufReader::new(client);
    let mut request_line = String::new();
    let n = reader.read_line(&mut request_line).await?;
    if n == 0 {
        return Ok(());
    }

    let mut headers = Vec::new();
    loop {
        let mut line = String::new();
        let bytes = reader.read_line(&mut line).await?;
        if bytes == 0 || line == "\r\n" || line == "\n" {
            break;
        }
        headers.push(line);
    }

    let parts: Vec<&str> = request_line.trim().split_whitespace().collect();
    if parts.len() < 2 {
        return Ok(());
    }
    let method = parts[0];
    let target = parts[1];

    if target.contains("/proxy.pac") {
        let pac = {
            let cfg = state.config.read().await;
            generate_pac(&cfg)
        };
        let resp = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/x-ns-proxy-autoconfig\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            pac.len(),
            pac
        );
        let mut stream = reader.into_inner();
        stream.write_all(resp.as_bytes()).await?;
        return Ok(());
    }

    if method.eq_ignore_ascii_case("CONNECT") {
        let (host, port) = parse_host_port(target, 443);
        let mut stream = reader.into_inner();
        match connect_with_routing(&host, port, &state).await {
            Ok(mut remote) => {
                stream.write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n").await?;
                let _ = tokio::io::copy_bidirectional(&mut stream, &mut remote).await;
            }
            Err(e) => {
                let _ = stream.write_all(b"HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n").await;
                state.push_log("ERROR", &format!("{}:{}", host, port), &e.to_string()).await;
            }
        }
        return Ok(());
    }

    // Plain HTTP proxy request
    let (host, port, path) = parse_http_url(target);
    if host.is_empty() {
        return Ok(());
    }

    match connect_with_routing(&host, port, &state).await {
        Ok(mut remote) => {
            let mut out = format!("{} {} HTTP/1.1\r\n", method, path);
            for h in headers {
                if !h.to_ascii_lowercase().starts_with("proxy-connection:") {
                    out.push_str(&h);
                }
            }
            out.push_str("Connection: close\r\n\r\n");
            remote.write_all(out.as_bytes()).await?;
            let mut stream = reader.into_inner();
            let _ = tokio::io::copy_bidirectional(&mut stream, &mut remote).await;
        }
        Err(e) => {
            let mut stream = reader.into_inner();
            let _ = stream.write_all(b"HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n").await;
            state.push_log("ERROR", &format!("{}:{}", host, port), &e.to_string()).await;
        }
    }
    Ok(())
}

fn parse_host_port(s: &str, default_port: u16) -> (String, u16) {
    if let Some((h, p)) = s.rsplit_once(':') {
        if let Ok(port) = p.parse::<u16>() {
            return (h.trim_matches(&['[', ']'][..]).to_string(), port);
        }
    }
    (s.to_string(), default_port)
}

fn parse_http_url(url: &str) -> (String, u16, String) {
    let trimmed = url.strip_prefix("http://").unwrap_or(url);
    if let Some((host_part, rest)) = trimmed.split_once('/') {
        let (h, p) = parse_host_port(host_part, 80);
        (h, p, format!("/{}", rest))
    } else {
        let (h, p) = parse_host_port(trimmed, 80);
        (h, p, "/".to_string())
    }
}

fn domain_matches(host: &str, pattern: &str, include_subdomains: bool) -> bool {
    let h = host.to_ascii_lowercase();
    let p = pattern.trim().to_ascii_lowercase();
    if h == p {
        return true;
    }
    if include_subdomains && h.ends_with(&format!(".{}", p)) {
        return true;
    }
    false
}

async fn resolve_chain(host: &str, cfg: &AppConfig) -> (Vec<ProxyNode>, bool, u64) {
    let matched_rule = cfg
        .domain_rules
        .iter()
        .find(|r| r.enabled && domain_matches(host, &r.domain, r.include_subdomains));

    let chain: Option<&ProxyChain> = matched_rule
        .and_then(|r| r.chain_id.as_ref())
        .and_then(|cid| cfg.chains.iter().find(|c| &c.id == cid))
        .or_else(|| cfg.chains.first());

    let mut ordered_proxies = Vec::new();
    let mut direct_fallback = cfg.global_direct_fallback;
    let mut timeout_ms = cfg.connect_timeout_ms;

    if let Some(ch) = chain {
        direct_fallback = ch.direct_fallback || cfg.global_direct_fallback;
        timeout_ms = ch.connect_timeout_ms.max(500);
        for pid in &ch.proxy_ids {
            if let Some(p) = cfg.proxies.iter().find(|p| &p.id == pid && p.enabled) {
                ordered_proxies.push(p.clone());
            }
        }
    } else {
        let mut enabled: Vec<ProxyNode> = cfg.proxies.iter().filter(|p| p.enabled).cloned().collect();
        enabled.sort_by_key(|p| p.priority);
        ordered_proxies = enabled;
    }

    (ordered_proxies, direct_fallback, timeout_ms)
}

async fn connect_with_routing(
    dest_host: &str,
    dest_port: u16,
    state: &Arc<DaemonState>,
) -> std::io::Result<TcpStream> {
    let (proxies, direct_fallback, timeout_ms) = {
        let cfg = state.config.read().await;
        resolve_chain(dest_host, &cfg).await
    };

    let target_label = format!("{}:{}", dest_host, dest_port);
    let dur = Duration::from_millis(timeout_ms);

    for (idx, proxy) in proxies.iter().enumerate() {
        let res = match proxy.protocol {
            ProxyProtocol::Socks5 => {
                timeout(dur, connect_via_socks5(proxy, dest_host, dest_port)).await
            }
            ProxyProtocol::Http => {
                timeout(dur, connect_via_http(proxy, dest_host, dest_port)).await
            }
        };
        match res {
            Ok(Ok(stream)) => {
                state.proxied_connections.fetch_add(1, Ordering::Relaxed);
                let tag = if idx == 0 { "PROXY" } else { "BACKUP_PROXY" };
                state.push_log(tag, &target_label, &proxy.name).await;
                return Ok(stream);
            }
            _ => continue,
        }
    }

    if direct_fallback {
        let direct = timeout(Duration::from_secs(6), TcpStream::connect((dest_host, dest_port))).await
            .map_err(|_| std::io::Error::new(std::io::ErrorKind::TimedOut, "Direct connect timeout"))??;
        state.direct_fallbacks.fetch_add(1, Ordering::Relaxed);
        let route = if proxies.is_empty() { "DIRECT" } else { "FALLBACK_DIRECT" };
        state.push_log(route, &target_label, "Прямое соединение").await;
        return Ok(direct);
    }

    Err(std::io::Error::new(
        std::io::ErrorKind::ConnectionRefused,
        "Все прокси недоступны, а режим Direct отключён",
    ))
}

async fn connect_via_socks5(
    proxy: &ProxyNode,
    dest_host: &str,
    dest_port: u16,
) -> std::io::Result<TcpStream> {
    let mut stream = TcpStream::connect((proxy.host.as_str(), proxy.port)).await?;
    let has_auth = proxy.username.as_deref().unwrap_or("").len() > 0;
    if has_auth {
        stream.write_all(&[0x05, 0x02, 0x00, 0x02]).await?;
    } else {
        stream.write_all(&[0x05, 0x01, 0x00]).await?;
    }

    let mut greet = [0u8; 2];
    stream.read_exact(&mut greet).await?;
    if greet[0] != 0x05 {
        return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "Bad SOCKS5 greeting"));
    }

    if greet[1] == 0x02 {
        let user = proxy.username.as_deref().unwrap_or("").as_bytes();
        let pass = proxy.password.as_deref().unwrap_or("").as_bytes();
        let mut auth = Vec::with_capacity(3 + user.len() + pass.len());
        auth.push(0x01);
        auth.push(user.len().min(255) as u8);
        auth.extend_from_slice(&user[..user.len().min(255)]);
        auth.push(pass.len().min(255) as u8);
        auth.extend_from_slice(&pass[..pass.len().min(255)]);
        stream.write_all(&auth).await?;

        let mut auth_resp = [0u8; 2];
        stream.read_exact(&mut auth_resp).await?;
        if auth_resp[1] != 0x00 {
            return Err(std::io::Error::new(std::io::ErrorKind::PermissionDenied, "SOCKS5 auth failed"));
        }
    } else if greet[1] != 0x00 {
        return Err(std::io::Error::new(std::io::ErrorKind::PermissionDenied, "Unsupported SOCKS5 auth"));
    }

    let host_bytes = dest_host.as_bytes();
    let mut req = Vec::with_capacity(7 + host_bytes.len());
    req.extend_from_slice(&[0x05, 0x01, 0x00, 0x03, host_bytes.len().min(255) as u8]);
    req.extend_from_slice(&host_bytes[..host_bytes.len().min(255)]);
    req.extend_from_slice(&dest_port.to_be_bytes());
    stream.write_all(&req).await?;

    let mut resp = [0u8; 4];
    stream.read_exact(&mut resp).await?;
    if resp[1] != 0x00 {
        return Err(std::io::Error::new(std::io::ErrorKind::ConnectionRefused, "SOCKS5 connect error"));
    }
    match resp[3] {
        0x01 => {
            let mut b = [0u8; 6];
            stream.read_exact(&mut b).await?;
        }
        0x03 => {
            let mut l = [0u8; 1];
            stream.read_exact(&mut l).await?;
            let mut b = vec![0u8; l[0] as usize + 2];
            stream.read_exact(&mut b).await?;
        }
        0x04 => {
            let mut b = [0u8; 18];
            stream.read_exact(&mut b).await?;
        }
        _ => {}
    }

    Ok(stream)
}

async fn connect_via_http(
    proxy: &ProxyNode,
    dest_host: &str,
    dest_port: u16,
) -> std::io::Result<TcpStream> {
    let mut stream = TcpStream::connect((proxy.host.as_str(), proxy.port)).await?;
    let mut req = format!("CONNECT {}:{} HTTP/1.1\r\nHost: {}:{}\r\n", dest_host, dest_port, dest_host, dest_port);
    if let (Some(u), Some(p)) = (&proxy.username, &proxy.password) {
        if !u.is_empty() {
            let token = base64::engine::general_purpose::STANDARD.encode(format!("{}:{}", u, p));
            req.push_str(&format!("Proxy-Authorization: Basic {}\r\n", token));
        }
    }
    req.push_str("\r\n");
    stream.write_all(req.as_bytes()).await?;

    let mut buf = [0u8; 1024];
    let n = stream.read(&mut buf).await?;
    let head = String::from_utf8_lossy(&buf[..n]);
    if !head.starts_with("HTTP/1.1 200") && !head.starts_with("HTTP/1.0 200") {
        return Err(std::io::Error::new(std::io::ErrorKind::ConnectionRefused, "HTTP CONNECT failed"));
    }
    Ok(stream)
}

async fn run_control_server(port: u16, state: Arc<DaemonState>) {
    let addr: SocketAddr = ([127, 0, 0, 1], port).into();
    let Ok(listener) = TcpListener::bind(addr).await else {
        return;
    };
    loop {
        let Ok((stream, _)) = listener.accept().await else {
            continue;
        };
        let st = state.clone();
        tokio::spawn(async move {
            let _ = handle_control(stream, st).await;
        });
    }
}

async fn handle_control(stream: TcpStream, state: Arc<DaemonState>) -> std::io::Result<()> {
    let mut reader = BufReader::new(stream);
    let mut req_line = String::new();
    if reader.read_line(&mut req_line).await? == 0 {
        return Ok(());
    }
    loop {
        let mut line = String::new();
        let n = reader.read_line(&mut line).await?;
        if n == 0 || line == "\r\n" || line == "\n" {
            break;
        }
    }

    let parts: Vec<&str> = req_line.split_whitespace().collect();
    let path = parts.get(1).copied().unwrap_or("/");

    let (status, body) = match path {
        "/health" => {
            let ports = state.config.read().await.listen_ports.clone();
            let health = DaemonHealth {
                status: "running",
                pid: std::process::id(),
                uptime_sec: state.started_at.elapsed().as_secs(),
                active_connections: state.active_connections.load(Ordering::Relaxed),
                total_connections: state.total_connections.load(Ordering::Relaxed),
                proxied_connections: state.proxied_connections.load(Ordering::Relaxed),
                direct_fallbacks: state.direct_fallbacks.load(Ordering::Relaxed),
                listen_ports: ports,
            };
            ("200 OK", serde_json::to_string(&health).unwrap_or_default())
        }
        "/logs" => {
            let logs = state.logs.read().await;
            let vec: Vec<&TrafficLogEntry> = logs.iter().rev().collect();
            ("200 OK", serde_json::to_string(&vec).unwrap_or_else(|_| "[]".to_string()))
        }
        "/reload" => {
            let fresh = load_config();
            *state.config.write().await = fresh;
            state.push_log("SYSTEM", "config.json", "Конфигурация перезагружена").await;
            ("200 OK", r#"{"reloaded":true}"#.to_string())
        }
        "/shutdown" => {
            let mut s = reader.into_inner();
            let resp = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 15\r\nConnection: close\r\n\r\n{\"stopped\":true}";
            let _ = s.write_all(resp.as_bytes()).await;
            std::process::exit(0);
        }
        _ => ("404 Not Found", r#"{"error":"not found"}"#.to_string()),
    };

    let resp = format!(
        "HTTP/1.1 {}\r\nContent-Type: application/json\r\nAccess-Control-Allow-Origin: *\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        status,
        body.len(),
        body
    );
    let mut s = reader.into_inner();
    s.write_all(resp.as_bytes()).await
}
