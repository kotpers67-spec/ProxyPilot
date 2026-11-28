use base64::Engine;
use proxypilot_core::{
    launchers_dir, load_config, save_config, AppConfig, AppRule, ProxyNode, ProxyProtocol,
    RoutingMode,
};
use serde::{Deserialize, Serialize};
use std::fs;
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::time::timeout;

const CREATE_NO_WINDOW: u32 = 0x08000000;

#[derive(Debug, Serialize, Deserialize)]
pub struct ProxyTestResult {
    pub ok: bool,
    pub latency_ms: u64,
    pub error: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct DesktopShortcut {
    pub name: String,
    pub shortcut_path: String,
    pub target_path: String,
    pub arguments: String,
    pub icon_location: String,
    pub is_wrapped: bool,
    pub icon_base64: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct DaemonStatus {
    pub running: bool,
    pub pid: Option<u32>,
    pub uptime_sec: u64,
    pub active_connections: u64,
    pub total_connections: u64,
    pub proxied_connections: u64,
    pub direct_fallbacks: u64,
    pub listen_ports: Vec<u16>,
    pub is_admin: bool,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct TrafficLogEntry {
    pub ts: String,
    pub route: String,
    pub target: String,
    pub detail: String,
}

fn find_daemon_exe() -> Option<PathBuf> {
    let mut candidates = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join("proxypilot-daemon.exe"));
        }
    }
    candidates.push(PathBuf::from(
        r"F:\Projects\ProxyPilot\target\release\proxypilot-daemon.exe",
    ));
    candidates.push(PathBuf::from(
        r"F:\Projects\ProxyPilot\target\debug\proxypilot-daemon.exe",
    ));
    candidates.push(proxypilot_core::data_dir().join("proxypilot-daemon.exe"));
    candidates.into_iter().find(|p| p.exists())
}

fn check_is_admin() -> bool {
    Command::new("cmd")
        .args(["/C", "net session >nul 2>&1"])
        .creation_flags(CREATE_NO_WINDOW)
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

async fn reload_daemon_if_running(control_port: u16) {
    let url = format!("http://127.0.0.1:{}/reload", control_port);
    let client = reqwest::Client::builder()
        .timeout(Duration::from_millis(800))
        .build();
    if let Ok(c) = client {
        let _ = c.get(url).send().await;
    }
}

#[tauri::command]
fn get_config() -> AppConfig {
    load_config()
}

#[tauri::command]
async fn update_config(config: AppConfig) -> Result<AppConfig, String> {
    let ctrl_port = config.control_port;
    save_config(&config).map_err(|e| e.to_string())?;
    reload_daemon_if_running(ctrl_port).await;
    Ok(config)
}

#[tauri::command]
async fn get_daemon_status() -> DaemonStatus {
    let cfg = load_config();
    let url = format!("http://127.0.0.1:{}/health", cfg.control_port);
    let is_admin = check_is_admin();

    if let Ok(c) = reqwest::Client::builder()
        .timeout(Duration::from_millis(700))
        .build()
    {
        if let Ok(resp) = c.get(&url).send().await {
            if let Ok(val) = resp.json::<serde_json::Value>().await {
                return DaemonStatus {
                    running: true,
                    pid: val.get("pid").and_then(|v| v.as_u64()).map(|v| v as u32),
                    uptime_sec: val.get("uptime_sec").and_then(|v| v.as_u64()).unwrap_or(0),
                    active_connections: val
                        .get("active_connections")
                        .and_then(|v| v.as_u64())
                        .unwrap_or(0),
                    total_connections: val
                        .get("total_connections")
                        .and_then(|v| v.as_u64())
                        .unwrap_or(0),
                    proxied_connections: val
                        .get("proxied_connections")
                        .and_then(|v| v.as_u64())
                        .unwrap_or(0),
                    direct_fallbacks: val
                        .get("direct_fallbacks")
                        .and_then(|v| v.as_u64())
                        .unwrap_or(0),
                    listen_ports: cfg.listen_ports,
                    is_admin,
                };
            }
        }
    }

    DaemonStatus {
        running: false,
        pid: None,
        uptime_sec: 0,
        active_connections: 0,
        total_connections: 0,
        proxied_connections: 0,
        direct_fallbacks: 0,
        listen_ports: cfg.listen_ports,
        is_admin,
    }
}

#[tauri::command]
async fn get_daemon_logs() -> Vec<TrafficLogEntry> {
    let cfg = load_config();
    let url = format!("http://127.0.0.1:{}/logs", cfg.control_port);
    if let Ok(c) = reqwest::Client::builder()
        .timeout(Duration::from_millis(700))
        .build()
    {
        if let Ok(resp) = c.get(&url).send().await {
            if let Ok(logs) = resp.json::<Vec<TrafficLogEntry>>().await {
                return logs;
            }
        }
    }
    Vec::new()
}

#[tauri::command]
async fn start_daemon(elevated: Option<bool>) -> Result<String, String> {
    let daemon = find_daemon_exe()
        .ok_or_else(|| "Не найден proxypilot-daemon.exe. Выполните сборку проекта.".to_string())?;

    if elevated.unwrap_or(false) && !check_is_admin() {
        let ps_cmd = format!(
            "Start-Process -FilePath '{}' -Verb RunAs -WindowStyle Hidden",
            daemon.display()
        );
        Command::new("powershell")
            .args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", &ps_cmd])
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map_err(|e| e.to_string())?;
    } else {
        Command::new(&daemon)
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map_err(|e| e.to_string())?;
    }

    tokio::time::sleep(Duration::from_millis(500)).await;
    Ok(daemon.display().to_string())
}

#[tauri::command]
async fn stop_daemon() -> Result<(), String> {
    let cfg = load_config();
    let url = format!("http://127.0.0.1:{}/shutdown", cfg.control_port);
    if let Ok(c) = reqwest::Client::builder()
        .timeout(Duration::from_millis(700))
        .build()
    {
        let _ = c.get(&url).send().await;
    }
    tokio::time::sleep(Duration::from_millis(250)).await;
    Ok(())
}

#[tauri::command]
async fn test_proxy(proxy: ProxyNode) -> ProxyTestResult {
    let start = Instant::now();
    let res = timeout(Duration::from_secs(3), async {
        let mut stream = TcpStream::connect((proxy.host.as_str(), proxy.port)).await?;
        match proxy.protocol {
            ProxyProtocol::Socks5 => {
                let has_auth = proxy.username.as_deref().unwrap_or("").len() > 0;
                if has_auth {
                    stream.write_all(&[0x05, 0x02, 0x00, 0x02]).await?;
                } else {
                    stream.write_all(&[0x05, 0x01, 0x00]).await?;
                }
                let mut greet = [0u8; 2];
                stream.read_exact(&mut greet).await?;
                if greet[0] != 0x05 {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::InvalidData,
                        "Некорректный ответ SOCKS5",
                    ));
                }
                if greet[1] == 0x02 {
                    let u = proxy.username.as_deref().unwrap_or("").as_bytes();
                    let p = proxy.password.as_deref().unwrap_or("").as_bytes();
                    let mut auth = vec![0x01, u.len().min(255) as u8];
                    auth.extend_from_slice(&u[..u.len().min(255)]);
                    auth.push(p.len().min(255) as u8);
                    auth.extend_from_slice(&p[..p.len().min(255)]);
                    stream.write_all(&auth).await?;
                    let mut auth_resp = [0u8; 2];
                    stream.read_exact(&mut auth_resp).await?;
                    if auth_resp[1] != 0x00 {
                        return Err(std::io::Error::new(
                            std::io::ErrorKind::PermissionDenied,
                            "Ошибка логина/пароля прокси",
                        ));
                    }
                }
            }
            ProxyProtocol::Http => {
                let mut req = "CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n"
                    .to_string();
                if let (Some(u), Some(p)) = (&proxy.username, &proxy.password) {
                    if !u.is_empty() {
                        let tok = base64::engine::general_purpose::STANDARD
                            .encode(format!("{}:{}", u, p));
                        req.push_str(&format!("Proxy-Authorization: Basic {}\r\n", tok));
                    }
                }
                req.push_str("\r\n");
                stream.write_all(req.as_bytes()).await?;
                let mut buf = [0u8; 256];
                let n = stream.read(&mut buf).await?;
                let text = String::from_utf8_lossy(&buf[..n]);
                if !text.contains("200") {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::ConnectionRefused,
                        "HTTP прокси отклонил CONNECT",
                    ));
                }
            }
        }
        Ok::<(), std::io::Error>(())
    })
    .await;

    let latency_ms = start.elapsed().as_millis() as u64;
    match res {
        Ok(Ok(())) => ProxyTestResult {
            ok: true,
            latency_ms,
            error: None,
        },
        Ok(Err(e)) => ProxyTestResult {
            ok: false,
            latency_ms,
            error: Some(e.to_string()),
        },
        Err(_) => ProxyTestResult {
            ok: false,
            latency_ms,
            error: Some("Таймаут подключения (3с)".to_string()),
        },
    }
}

#[tauri::command]
fn scan_desktop_shortcuts() -> Result<Vec<DesktopShortcut>, String> {
    let ps_script = r#"
$OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Drawing
$shell = New-Object -ComObject WScript.Shell
$paths = @(
    [Environment]::GetFolderPath('Desktop'),
    (Join-Path $env:USERPROFILE 'OneDrive\Desktop')
) | Select-Object -Unique | Where-Object { Test-Path $_ }

function Get-IconBase64($filePath) {
    try {
        if (-not $filePath -or -not (Test-Path $filePath)) { return $null }
        $ico = [System.Drawing.Icon]::ExtractAssociatedIcon($filePath)
        if ($null -eq $ico) { return $null }
        $bmp = $ico.ToBitmap()
        $ms = New-Object System.IO.MemoryStream
        $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
        $b64 = [Convert]::ToBase64String($ms.ToArray())
        $ms.Dispose(); $bmp.Dispose(); $ico.Dispose()
        return "data:image/png;base64,$b64"
    } catch { return $null }
}

$items = @()
foreach ($dir in $paths) {
    Get-ChildItem -Path $dir -Filter '*.lnk' -ErrorAction SilentlyContinue | ForEach-Object {
        $s = $shell.CreateShortcut($_.FullName)
        $wrapped = ($s.TargetPath -like '*wscript.exe') -and ($s.Arguments -like '*ProxyPilot*' -or $s.Arguments -like '*run-*.vbs*')
        $iconSrc = $s.TargetPath
        if ($s.IconLocation) {
            $cand = ($s.IconLocation -split ',')[0].Trim()
            if ($cand -and (Test-Path $cand)) { $iconSrc = $cand }
        }
        $items += [PSCustomObject]@{
            name = $_.BaseName
            shortcut_path = $_.FullName
            target_path = $s.TargetPath
            arguments = $s.Arguments
            icon_location = $s.IconLocation
            is_wrapped = $wrapped
            icon_base64 = (Get-IconBase64 $iconSrc)
        }
    }
}
$items | ConvertTo-Json -Compress
"#;
    let out = Command::new("powershell")
        .args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", ps_script])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .map_err(|e| e.to_string())?;

    let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if stdout.is_empty() {
        return Ok(Vec::new());
    }
    if stdout.starts_with('{') {
        let single: DesktopShortcut = serde_json::from_str(&stdout).map_err(|e| e.to_string())?;
        return Ok(vec![single]);
    }
    let list: Vec<DesktopShortcut> = serde_json::from_str(&stdout).map_err(|e| e.to_string())?;
    Ok(list)
}

#[tauri::command]
fn scan_folder_exes(folder_path: String) -> Result<Vec<DesktopShortcut>, String> {
    let ps_script = format!(
        r#"
$OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Drawing
function Get-IconBase64($filePath) {{
    try {{
        if (-not $filePath -or -not (Test-Path $filePath)) {{ return $null }}
        $ico = [System.Drawing.Icon]::ExtractAssociatedIcon($filePath)
        if ($null -eq $ico) {{ return $null }}
        $bmp = $ico.ToBitmap()
        $ms = New-Object System.IO.MemoryStream
        $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
        $b64 = [Convert]::ToBase64String($ms.ToArray())
        $ms.Dispose(); $bmp.Dispose(); $ico.Dispose()
        return "data:image/png;base64,$b64"
    }} catch {{ return $null }}
}}
$items = @()
Get-ChildItem -Path '{}' -Filter '*.exe' -File -ErrorAction SilentlyContinue | Select-Object -First 40 | ForEach-Object {{
    $items += [PSCustomObject]@{{
        name = $_.BaseName
        shortcut_path = $_.FullName
        target_path = $_.FullName
        arguments = ''
        icon_location = $_.FullName
        is_wrapped = $false
        icon_base64 = (Get-IconBase64 $_.FullName)
    }}
}}
$items | ConvertTo-Json -Compress
"#,
        folder_path.replace('\'', "''")
    );
    let out = Command::new("powershell")
        .args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", &ps_script])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .map_err(|e| e.to_string())?;

    let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if stdout.is_empty() {
        return Ok(Vec::new());
    }
    if stdout.starts_with('{') {
        let single: DesktopShortcut = serde_json::from_str(&stdout).map_err(|e| e.to_string())?;
        return Ok(vec![single]);
    }
    let list: Vec<DesktopShortcut> = serde_json::from_str(&stdout).map_err(|e| e.to_string())?;
    Ok(list)
}

fn build_vbs_launcher(
    exe_path: &str,
    extra_args: &str,
    port: u16,
    socks_port: u16,
    daemon_path: Option<&Path>,
) -> String {
    let daemon_str = daemon_path
        .map(|p| p.display().to_string())
        .unwrap_or_else(|| {
            proxypilot_core::data_dir()
                .join("proxypilot-daemon.exe")
                .display()
                .to_string()
        });

    let args_escaped = extra_args.replace('"', "\"\"");
    let exe_escaped = exe_path.replace('"', "\"\"");
    let daemon_escaped = daemon_str.replace('"', "\"\"");

    format!(
        r#"Set WshShell = CreateObject("WScript.Shell")
Set WshEnv = WshShell.Environment("PROCESS")

WshEnv("HTTP_PROXY") = "http://127.0.0.1:{port}"
WshEnv("HTTPS_PROXY") = "http://127.0.0.1:{port}"
WshEnv("ALL_PROXY") = "socks5://127.0.0.1:{socks_port}"

' Автоподнятие скрытого Rust-демона если не запущен
WshShell.Run "powershell -NoProfile -ExecutionPolicy Bypass -Command ""if (-not (Test-NetConnection -ComputerName 127.0.0.1 -Port {port} -InformationLevel Quiet)) {{ if (Test-Path '{daemon_escaped}') {{ Start-Process -FilePath '{daemon_escaped}' -WindowStyle Hidden; Start-Sleep -Milliseconds 600 }} }}""", 0, True

WshShell.Run """{exe_escaped}"" {args_escaped}", 0, False
"#,
        port = port,
        socks_port = socks_port,
        daemon_escaped = daemon_escaped,
        exe_escaped = exe_escaped,
        args_escaped = args_escaped
    )
}

fn suggest_extra_args(exe_path: &str, port: u16) -> String {
    let lower = exe_path.to_lowercase();
    if lower.contains("discord")
        || lower.contains("gemini")
        || lower.contains("chrome")
        || lower.contains("msedge")
        || lower.contains("code.exe")
        || lower.contains("electron")
        || lower.contains("spotify")
    {
        format!("--proxy-server=http://127.0.0.1:{}", port)
    } else {
        String::new()
    }
}

#[tauri::command]
async fn add_or_wrap_app(
    name: String,
    exe_path: String,
    shortcut_path: Option<String>,
    original_target: Option<String>,
    original_args: Option<String>,
    wrap_shortcut: bool,
) -> Result<AppConfig, String> {
    let mut cfg = load_config();
    let http_port = cfg.listen_ports.first().copied().unwrap_or(10885);
    let socks_port = cfg.listen_ports.get(1).copied().unwrap_or(http_port);

    let real_exe = if exe_path.to_lowercase().ends_with(".lnk") {
        // Resolve target if user picked a .lnk via file dialog
        let ps = format!(
            "$s=(New-Object -ComObject WScript.Shell).CreateShortcut('{}'); $s.TargetPath",
            exe_path.replace('\'', "''")
        );
        let out = Command::new("powershell")
            .args(["-NoProfile", "-Command", &ps])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .map_err(|e| e.to_string())?;
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    } else {
        exe_path.clone()
    };

    let safe_name: String = name
        .chars()
        .map(|c| if c.is_alphanumeric() || c == '-' || c == '_' { c } else { '_' })
        .collect();

    let extra_args = suggest_extra_args(&real_exe, http_port);
    let l_dir = launchers_dir();
    fs::create_dir_all(&l_dir).map_err(|e| e.to_string())?;
    let vbs_path = l_dir.join(format!("{}.vbs", safe_name));
    let daemon_exe = find_daemon_exe();
    let vbs_code = build_vbs_launcher(
        &real_exe,
        &extra_args,
        http_port,
        socks_port,
        daemon_exe.as_deref(),
    );
    fs::write(&vbs_path, vbs_code).map_err(|e| e.to_string())?;

    if wrap_shortcut {
        if let Some(ref lnk) = shortcut_path {
            let icon_src = if real_exe.to_lowercase().ends_with(".exe") {
                format!("{},0", real_exe)
            } else {
                String::new()
            };
            let ps_wrap = format!(
                "$s=(New-Object -ComObject WScript.Shell).CreateShortcut('{}'); $s.TargetPath='C:\\WINDOWS\\system32\\wscript.exe'; $s.Arguments='\"{}\"'; if ('{}' -ne '') {{ $s.IconLocation='{}' }}; $s.Save()",
                lnk.replace('\'', "''"),
                vbs_path.display().to_string().replace('\'', "''"),
                icon_src.replace('\'', "''"),
                icon_src.replace('\'', "''")
            );
            Command::new("powershell")
                .args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", &ps_wrap])
                .creation_flags(CREATE_NO_WINDOW)
                .status()
                .map_err(|e| e.to_string())?;
        }
    }

    let id = format!("app-{}", safe_name.to_lowercase());
    cfg.app_rules.retain(|a| a.id != id);
    cfg.app_rules.push(AppRule {
        id,
        name,
        exe_path: real_exe,
        shortcut_path,
        original_target,
        original_args,
        wrapped: wrap_shortcut,
        chain_id: None,
        extra_args: if extra_args.is_empty() {
            None
        } else {
            Some(extra_args)
        },
        enabled: true,
    });

    save_config(&cfg).map_err(|e| e.to_string())?;
    reload_daemon_if_running(cfg.control_port).await;
    Ok(cfg)
}

#[tauri::command]
async fn unwrap_app_shortcut(app_id: String) -> Result<AppConfig, String> {
    let mut cfg = load_config();
    if let Some(rule) = cfg.app_rules.iter_mut().find(|a| a.id == app_id) {
        if let Some(ref lnk) = rule.shortcut_path {
            let target = rule
                .original_target
                .clone()
                .unwrap_or_else(|| rule.exe_path.clone());
            let args = rule.original_args.clone().unwrap_or_default();
            let ps = format!(
                "$s=(New-Object -ComObject WScript.Shell).CreateShortcut('{}'); $s.TargetPath='{}'; $s.Arguments='{}'; $s.Save()",
                lnk.replace('\'', "''"),
                target.replace('\'', "''"),
                args.replace('\'', "''")
            );
            Command::new("powershell")
                .args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", &ps])
                .creation_flags(CREATE_NO_WINDOW)
                .status()
                .map_err(|e| e.to_string())?;
        }
        rule.wrapped = false;
    }
    save_config(&cfg).map_err(|e| e.to_string())?;
    Ok(cfg)
}

#[tauri::command]
async fn launch_app_rule(app_id: String) -> Result<(), String> {
    let cfg = load_config();
    let rule = cfg
        .app_rules
        .iter()
        .find(|a| a.id == app_id)
        .ok_or_else(|| "Приложение не найдено".to_string())?;

    let safe_name: String = rule
        .name
        .chars()
        .map(|c| if c.is_alphanumeric() || c == '-' || c == '_' { c } else { '_' })
        .collect();
    let vbs_path = launchers_dir().join(format!("{}.vbs", safe_name));

    if vbs_path.exists() {
        Command::new("wscript.exe")
            .arg(vbs_path)
            .spawn()
            .map_err(|e| e.to_string())?;
    } else {
        Command::new(&rule.exe_path)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
async fn set_routing_mode(mode: RoutingMode) -> Result<AppConfig, String> {
    let mut cfg = load_config();
    cfg.routing_mode = mode.clone();
    save_config(&cfg).map_err(|e| e.to_string())?;
    reload_daemon_if_running(cfg.control_port).await;
    Ok(cfg)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            get_config,
            update_config,
            get_daemon_status,
            get_daemon_logs,
            start_daemon,
            stop_daemon,
            test_proxy,
            scan_desktop_shortcuts,
            scan_folder_exes,
            add_or_wrap_app,
            unwrap_app_shortcut,
            launch_app_rule,
            set_routing_mode
        ])
        .run(tauri::generate_context!())
        .expect("error while running ProxyPilot");
}
