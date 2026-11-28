use directories::ProjectDirs;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ProxyProtocol {
    Socks5,
    Http,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProxyNode {
    pub id: String,
    pub name: String,
    pub protocol: ProxyProtocol,
    pub host: String,
    pub port: u16,
    pub username: Option<String>,
    pub password: Option<String>,
    pub enabled: bool,
    pub priority: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProxyChain {
    pub id: String,
    pub name: String,
    pub proxy_ids: Vec<String>,
    pub direct_fallback: bool,
    pub connect_timeout_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DomainRule {
    pub id: String,
    pub domain: String,
    pub service_name: String,
    pub chain_id: Option<String>,
    pub enabled: bool,
    pub include_subdomains: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AppRule {
    pub id: String,
    pub name: String,
    pub exe_path: String,
    pub shortcut_path: Option<String>,
    pub original_target: Option<String>,
    pub original_args: Option<String>,
    pub wrapped: bool,
    pub chain_id: Option<String>,
    pub extra_args: Option<String>,
    pub enabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum RoutingMode {
    SmartProxy,
    TunDeep,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AppConfig {
    pub listen_ports: Vec<u16>,
    pub control_port: u16,
    pub routing_mode: RoutingMode,
    pub global_direct_fallback: bool,
    pub connect_timeout_ms: u64,
    pub proxies: Vec<ProxyNode>,
    pub chains: Vec<ProxyChain>,
    pub domain_rules: Vec<DomainRule>,
    pub app_rules: Vec<AppRule>,
    pub theme: String,
}

impl Default for AppConfig {
    fn default() -> Self {
        let chain_id = "chain-default".to_string();
        Self {
            listen_ports: vec![10885, 10881],
            control_port: 10889,
            routing_mode: RoutingMode::SmartProxy,
            global_direct_fallback: true,
            connect_timeout_ms: 2500,
            proxies: Vec::new(),
            chains: vec![ProxyChain {
                id: chain_id,
                name: "Основная цепочка (Failover)".to_string(),
                proxy_ids: Vec::new(),
                direct_fallback: true,
                connect_timeout_ms: 2500,
            }],
            domain_rules: default_domain_rules(),
            app_rules: Vec::new(),
            theme: "dark".to_string(),
        }
    }
}

fn rule(id: &str, domain: &str, service_name: &str) -> DomainRule {
    DomainRule {
        id: id.to_string(),
        domain: domain.to_string(),
        service_name: service_name.to_string(),
        chain_id: None,
        enabled: true,
        include_subdomains: true,
    }
}

pub fn default_domain_rules() -> Vec<DomainRule> {
    vec![
        rule("dom-discord-1", "discord.com", "Discord"),
        rule("dom-discord-2", "discordapp.com", "Discord"),
        rule("dom-discord-3", "discordapp.net", "Discord"),
        rule("dom-discord-4", "discord.gg", "Discord"),
        rule("dom-discord-5", "discord.media", "Discord"),
        rule("dom-gemini-1", "gemini.google.com", "Gemini AI"),
        rule("dom-gemini-2", "generativelanguage.googleapis.com", "Gemini AI"),
        rule("dom-gemini-3", "alkalimakersuite-pa.clients6.google.com", "Gemini AI"),
        rule("dom-tg-1", "telegram.org", "Telegram"),
        rule("dom-tg-2", "t.me", "Telegram"),
        rule("dom-tg-3", "tdesktop.com", "Telegram"),
        rule("dom-tg-4", "telegram.me", "Telegram"),
        rule("dom-tg-5", "telesco.pe", "Telegram"),
        rule("dom-vt-1", "virustotal.com", "VirusTotal"),
        rule("dom-render-1", "render.com", "Render"),
        rule("dom-render-2", "onrender.com", "Render"),
    ]
}

pub fn data_dir() -> PathBuf {
    if let Some(proj) = ProjectDirs::from("com", "ProxyPilot", "ProxyPilot") {
        proj.data_local_dir().to_path_buf()
    } else {
        PathBuf::from(r"C:\Users\Public\ProxyPilot")
    }
}

pub fn config_path() -> PathBuf {
    data_dir().join("config.json")
}

pub fn launchers_dir() -> PathBuf {
    data_dir().join("launchers")
}

pub fn load_config() -> AppConfig {
    let path = config_path();
    if let Ok(raw) = fs::read_to_string(&path) {
        if let Ok(cfg) = serde_json::from_str::<AppConfig>(&raw) {
            return cfg;
        }
    }
    let def = AppConfig::default();
    let _ = save_config(&def);
    def
}

pub fn save_config(cfg: &AppConfig) -> std::io::Result<()> {
    let path = config_path();
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let json = serde_json::to_string_pretty(cfg)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
    fs::write(path, json)
}

pub fn generate_pac(cfg: &AppConfig) -> String {
    let primary_port = cfg.listen_ports.first().copied().unwrap_or(10885);
    let mut domains: Vec<String> = cfg
        .domain_rules
        .iter()
        .filter(|r| r.enabled)
        .map(|r| format!("\"{}\"", r.domain.trim().to_lowercase()))
        .collect();
    domains.sort();
    domains.dedup();

    format!(
        r#"function FindProxyForURL(url, host) {{
    var proxied = [
        {domains}
    ];
    host = host.toLowerCase();
    for (var i = 0; i < proxied.length; i++) {{
        if (dnsDomainIs(host, proxied[i]) || host === proxied[i]) {{
            return "PROXY 127.0.0.1:{port}; SOCKS5 127.0.0.1:{port}; DIRECT";
        }}
    }}
    return "DIRECT";
}}"#,
        domains = domains.join(",\n        "),
        port = primary_port
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pac_contains_configured_domains() {
        let cfg = AppConfig::default();
        let pac = generate_pac(&cfg);
        assert!(pac.contains("virustotal.com"));
        assert!(pac.contains("render.com"));
        assert!(pac.contains("discord.com"));
        assert!(pac.contains("telegram.org"));
        assert!(pac.contains("127.0.0.1:10885"));
    }
}
