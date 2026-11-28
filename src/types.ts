export type ProxyProtocol = "socks5" | "http";
export type RoutingMode = "smart_proxy" | "tun_deep";

export interface ProxyNode {
  id: string;
  name: string;
  protocol: ProxyProtocol;
  host: string;
  port: number;
  username?: string | null;
  password?: string | null;
  enabled: boolean;
  priority: number;
}

export interface ProxyChain {
  id: string;
  name: string;
  proxy_ids: string[];
  direct_fallback: boolean;
  connect_timeout_ms: number;
}

export interface DomainRule {
  id: string;
  domain: string;
  service_name: string;
  chain_id?: string | null;
  enabled: boolean;
  include_subdomains: boolean;
}

export interface AppRule {
  id: string;
  name: string;
  exe_path: string;
  shortcut_path?: string | null;
  original_target?: string | null;
  original_args?: string | null;
  wrapped: boolean;
  chain_id?: string | null;
  extra_args?: string | null;
  enabled: boolean;
}

export interface AppConfig {
  listen_ports: number[];
  control_port: number;
  routing_mode: RoutingMode;
  global_direct_fallback: boolean;
  connect_timeout_ms: number;
  proxies: ProxyNode[];
  chains: ProxyChain[];
  domain_rules: DomainRule[];
  app_rules: AppRule[];
  theme: "dark" | "light";
}

export interface DaemonStatus {
  running: boolean;
  pid?: number | null;
  uptime_sec: number;
  active_connections: number;
  total_connections: number;
  proxied_connections: number;
  direct_fallbacks: number;
  listen_ports: number[];
  is_admin: boolean;
}

export interface ProxyTestResult {
  ok: boolean;
  latency_ms: number;
  error?: string | null;
}

export interface DesktopShortcut {
  name: string;
  shortcut_path: string;
  target_path: string;
  arguments: string;
  icon_location: string;
  is_wrapped: boolean;
  icon_base64?: string | null;
}

export interface TrafficLogEntry {
  ts: string;
  route: string;
  target: string;
  detail: string;
}
