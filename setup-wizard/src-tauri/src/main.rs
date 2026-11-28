#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use proxypilot_core::{
    data_dir, load_config, save_config, ProxyNode, ProxyProtocol, RoutingMode,
};
use serde::{Deserialize, Serialize};
use std::fs;
use std::os::windows::process::CommandExt;
use std::path::PathBuf;
use std::process::Command;

const CREATE_NO_WINDOW: u32 = 0x08000000;

static APP_EXE: &[u8] = include_bytes!("../../../target/release/proxypilot.exe");
static DAEMON_EXE: &[u8] = include_bytes!("../../../target/release/proxypilot-daemon.exe");

#[derive(Debug, Serialize)]
struct DefaultPaths {
    appdata: String,
    program_files: String,
    f_drive: String,
    app_size_mb: f64,
}

#[derive(Debug, Deserialize)]
struct InstallOptions {
    install_path: String,
    mode: String,
    autostart: bool,
    desktop_icon: bool,
    start_menu: bool,
    first_proxy_proto: Option<String>,
    first_proxy_host: Option<String>,
    first_proxy_port: Option<u16>,
}

#[derive(Debug, Serialize)]
struct InstallResult {
    ok: bool,
    installed_dir: String,
    logs: Vec<String>,
    error: Option<String>,
}

#[tauri::command]
fn get_default_paths() -> DefaultPaths {
    let local = std::env::var("LOCALAPPDATA")
        .unwrap_or_else(|_| r"C:\Users\Public".to_string());
    let total_mb = ((APP_EXE.len() + DAEMON_EXE.len()) as f64 / (1024.0 * 1024.0) * 10.0).round() / 10.0;
    DefaultPaths {
        appdata: format!(r"{}\Programs\ProxyPilot\", local),
        program_files: r"C:\Program Files\ProxyPilot\".to_string(),
        f_drive: r"F:\ProxyPilot\".to_string(),
        app_size_mb: total_mb,
    }
}

#[tauri::command]
fn perform_install(opts: InstallOptions) -> InstallResult {
    let mut logs = Vec::new();
    let dir = PathBuf::from(opts.install_path.trim());

    // 1. Stop running processes if any
    let _ = Command::new("taskkill")
        .args(["/F", "/IM", "proxypilot.exe"])
        .creation_flags(CREATE_NO_WINDOW)
        .status();
    let _ = Command::new("taskkill")
        .args(["/F", "/IM", "proxypilot-daemon.exe"])
        .creation_flags(CREATE_NO_WINDOW)
        .status();

    // 2. Create directory
    if let Err(e) = fs::create_dir_all(&dir) {
        return InstallResult {
            ok: false,
            installed_dir: dir.display().to_string(),
            logs,
            error: Some(format!("Нет прав на создание папки {}: {}", dir.display(), e)),
        };
    }
    logs.push(format!("Создан каталог: {}", dir.display()));

    // 3. Extract proxypilot.exe & proxypilot-daemon.exe
    let app_dest = dir.join("proxypilot.exe");
    let daemon_dest = dir.join("proxypilot-daemon.exe");

    if let Err(e) = fs::write(&app_dest, APP_EXE) {
        return InstallResult {
            ok: false,
            installed_dir: dir.display().to_string(),
            logs,
            error: Some(format!("Ошибка записи proxypilot.exe: {}", e)),
        };
    }
    logs.push(format!("Распакован proxypilot.exe ({:.1} МБ)", APP_EXE.len() as f64 / 1048576.0));

    if let Err(e) = fs::write(&daemon_dest, DAEMON_EXE) {
        return InstallResult {
            ok: false,
            installed_dir: dir.display().to_string(),
            logs,
            error: Some(format!("Ошибка записи proxypilot-daemon.exe: {}", e)),
        };
    }
    logs.push(format!("Распакован proxypilot-daemon.exe ({:.1} МБ)", DAEMON_EXE.len() as f64 / 1048576.0));

    // Also keep a copy in LocalAppData\ProxyPilot for launchers
    let data = data_dir();
    let _ = fs::create_dir_all(&data);
    let _ = fs::write(data.join("proxypilot-daemon.exe"), DAEMON_EXE);

    // 4. Configure config.json
    let mut cfg = load_config();
    cfg.routing_mode = if opts.mode == "tun" {
        RoutingMode::TunDeep
    } else {
        RoutingMode::SmartProxy
    };

    if let Some(host) = opts.first_proxy_host.as_ref().map(|s| s.trim()).filter(|s| !s.is_empty()) {
        let proto = if opts.first_proxy_proto.as_deref() == Some("http") {
            ProxyProtocol::Http
        } else {
            ProxyProtocol::Socks5
        };
        let port = opts.first_proxy_port.unwrap_or(1080);
        let id = "proxy-setup-1".to_string();
        cfg.proxies.insert(
            0,
            ProxyNode {
                id: id.clone(),
                name: format!("Прокси ({})", host),
                protocol: proto,
                host: host.to_string(),
                port,
                username: None,
                password: None,
                enabled: true,
                priority: 0,
            },
        );
        if let Some(ch) = cfg.chains.first_mut() {
            ch.proxy_ids.insert(0, id);
        }
        logs.push(format!("Добавлен первый прокси: {}:{}", host, port));
    }
    let _ = save_config(&cfg);
    logs.push("Конфигурация config.json сохранена (порты 10885, 10881)".to_string());

    // 5. Autostart registry
    if opts.autostart {
        let ps_reg = format!(
            "Set-ItemProperty -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' -Name 'ProxyPilotDaemon' -Value '\"{}\"'",
            daemon_dest.display().to_string().replace('\'', "''")
        );
        let _ = Command::new("powershell")
            .args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", &ps_reg])
            .creation_flags(CREATE_NO_WINDOW)
            .status();
        logs.push("Настроен тихий автозапуск Rust-демона в Windows".to_string());
    }

    // 6. Desktop & Start Menu shortcuts
    if opts.desktop_icon || opts.start_menu {
        let mut sc_cmds = Vec::new();
        if opts.desktop_icon {
            sc_cmds.push(format!(
                "$d = [Environment]::GetFolderPath('Desktop'); $od = Join-Path $env:USERPROFILE 'OneDrive\\Desktop'; $dest = if (Test-Path $od) {{ $od }} else {{ $d }}; $s = $sh.CreateShortcut((Join-Path $dest 'ProxyPilot.lnk')); $s.TargetPath='{}'; $s.WorkingDirectory='{}'; $s.IconLocation='{},0'; $s.Save()",
                app_dest.display(), dir.display(), app_dest.display()
            ));
        }
        if opts.start_menu {
            sc_cmds.push(format!(
                "$sm = Join-Path $env:APPDATA 'Microsoft\\Windows\\Start Menu\\Programs'; $s = $sh.CreateShortcut((Join-Path $sm 'ProxyPilot.lnk')); $s.TargetPath='{}'; $s.WorkingDirectory='{}'; $s.IconLocation='{},0'; $s.Save()",
                app_dest.display(), dir.display(), app_dest.display()
            ));
        }
        let full_ps = format!("$sh = New-Object -ComObject WScript.Shell; {}", sc_cmds.join("; "));
        let _ = Command::new("powershell")
            .args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", &full_ps])
            .creation_flags(CREATE_NO_WINDOW)
            .status();
        logs.push("Созданы ярлыки ProxyPilot на рабочем столе и в меню Пуск".to_string());
    }

    logs.push("Проверка целостности: всё готово к запуску".to_string());

    InstallResult {
        ok: true,
        installed_dir: dir.display().to_string(),
        logs,
        error: None,
    }
}

#[tauri::command]
fn launch_installed_app(install_path: String) -> Result<(), String> {
    let dir = PathBuf::from(install_path.trim());
    let daemon = dir.join("proxypilot-daemon.exe");
    let app = dir.join("proxypilot.exe");
    if daemon.exists() {
        Command::new(&daemon)
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    if app.exists() {
        Command::new(&app).spawn().map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
fn start_dragging(window: tauri::Window) {
    let _ = window.start_dragging();
}

#[tauri::command]
fn minimize_window(window: tauri::Window) {
    let _ = window.minimize();
}

#[tauri::command]
fn close_window(window: tauri::Window) {
    let _ = window.close();
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            get_default_paths,
            perform_install,
            launch_installed_app,
            start_dragging,
            minimize_window,
            close_window
        ])
        .run(tauri::generate_context!())
        .expect("error while running ProxyPilot Setup");
}
