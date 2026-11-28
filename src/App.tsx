import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import type {
  AppConfig,
  DaemonStatus,
  DesktopShortcut,
  DomainRule,
  ProxyNode,
  ProxyProtocol,
  ProxyTestResult,
  RoutingMode,
  TrafficLogEntry,
} from "./types";

interface ToastItem {
  id: number;
  message: string;
  tone: "success" | "warning" | "error" | "info";
}

function formatEventCount(n: number) {
  const m10 = n % 10;
  const m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return `${n} событие`;
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return `${n} события`;
  return `${n} событий`;
}

function detectBrand(name: string, target: string) {
  const s = `${name} ${target}`.toLowerCase();
  if (s.includes("discord")) return "discord";
  if (s.includes("telegram")) return "telegram";
  if (s.includes("gemini")) return "gemini";
  if (s.includes("chrome")) return "chrome";
  return "custom";
}

export default function App() {
  const [config, setConfig] = useState<AppConfig | null>(null);
  const [status, setStatus] = useState<DaemonStatus | null>(null);
  const [logs, setLogs] = useState<TrafficLogEntry[]>([]);
  const [shortcuts, setShortcuts] = useState<DesktopShortcut[]>([]);
  const [testResults, setTestResults] = useState<Record<string, ProxyTestResult | "testing">>({});
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [busyDaemon, setBusyDaemon] = useState(false);

  // Visual states
  const [streamPlaying, setStreamPlaying] = useState(true);
  const [isScanning, setIsScanning] = useState(false);
  const [pacOpen, setPacOpen] = useState(false);
  const [pacCopied, setPacCopied] = useState(false);
  const [failoverStage, setFailoverStage] = useState<"idle" | "testing" | "ok" | "fallback">("idle");
  const [modalOpen, setModalOpen] = useState(false);
  const [modalAppName, setModalAppName] = useState("");
  const [modalAppPath, setModalAppPath] = useState("");
  const [modalWrap, setModalWrap] = useState(true);

  // Add proxy form
  const [pName, setPName] = useState("");
  const [pProto, setPProto] = useState<ProxyProtocol>("socks5");
  const [pHost, setPHost] = useState("");
  const [pPort, setPPort] = useState("1080");
  const [pUser, setPUser] = useState("");
  const [pPass, setPPass] = useState("");

  // Add domain form
  const [newDomain, setNewDomain] = useState("");
  const [appSearch, setAppSearch] = useState("");

  const ambientCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const waveCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const waveWrapRef = useRef<HTMLDivElement | null>(null);
  const waveDataRef = useRef({
    proxy: new Array(44).fill(0.32),
    direct: new Array(44).fill(0.1),
    speed: 0,
    prevProxied: 0,
    prevDirect: 0,
  });

  const showToast = (message: string, tone: ToastItem["tone"] = "info") => {
    const id = Date.now() + Math.random();
    setToasts((prev) => [...prev.slice(-3), { id, message, tone }]);
    setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 3400);
  };

  const loadAll = async () => {
    try {
      const [cfg, st, lg] = await Promise.all([
        invoke<AppConfig>("get_config"),
        invoke<DaemonStatus>("get_daemon_status"),
        invoke<TrafficLogEntry[]>("get_daemon_logs"),
      ]);
      setConfig(cfg);
      setStatus(st);
      setLogs(lg);
      document.documentElement.classList.toggle("dark", cfg.theme === "dark");
      document.body.classList.toggle("daemon-stopped", !st.running);
    } catch (e) {
      console.error(e);
    }
  };

  const refreshShortcuts = async (withWave = false) => {
    if (withWave) {
      setIsScanning(true);
      setTimeout(() => setIsScanning(false), 1160);
    }
    try {
      const list = await invoke<DesktopShortcut[]>("scan_desktop_shortcuts");
      setShortcuts(list);
      if (withWave) {
        showToast(`Сканирование завершено: найдено ${list.length} ярлыков.`, "success");
      }
    } catch (e) {
      console.error(e);
    }
  };

  useEffect(() => {
    loadAll();
    refreshShortcuts(false);
  }, []);

  // Poll daemon status & logs
  useEffect(() => {
    const timer = setInterval(async () => {
      try {
        const st = await invoke<DaemonStatus>("get_daemon_status");
        setStatus(st);
        document.body.classList.toggle("daemon-stopped", !st.running);

        const wd = waveDataRef.current;
        const dProxied = Math.max(0, st.proxied_connections - wd.prevProxied);
        const dDirect = Math.max(0, st.direct_fallbacks - wd.prevDirect);
        wd.prevProxied = st.proxied_connections;
        wd.prevDirect = st.direct_fallbacks;

        const pVal = st.running ? Math.min(0.92, 0.14 + st.active_connections * 0.06 + dProxied * 0.12) : 0;
        const dVal = st.running ? Math.min(0.65, 0.05 + dDirect * 0.14) : 0;
        wd.proxy.shift();
        wd.proxy.push(pVal);
        wd.direct.shift();
        wd.direct.push(dVal);
        wd.speed = st.running ? +(pVal * 26.4 + dVal * 9.8).toFixed(1) : 0;

        if (streamPlaying) {
          const lg = await invoke<TrafficLogEntry[]>("get_daemon_logs");
          setLogs(lg);
        }
      } catch {
        // ignore polling error
      }
    }, 1600);
    return () => clearInterval(timer);
  }, [streamPlaying]);

  // Ambient Symbol Canvas Engine
  useEffect(() => {
    const canvas = ambientCanvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const SYMBOLS = ["→", "::", "443", "PAC", "TUN", "10885", "~", "ms", "SOCKS5"];
    let width = window.innerWidth;
    let height = window.innerHeight;
    let rafId = 0;

    const count = Math.min(24, Math.max(12, Math.floor((width * height) / 60000)));
    const particles = Array.from({ length: count }, (_, i) => {
      const isHand = i % 2 === 0;
      return {
        text: SYMBOLS[i % SYMBOLS.length],
        x: Math.random() * width,
        y: Math.random() * height,
        vx: (Math.random() - 0.5) * 0.2,
        vy: -0.07 - Math.random() * 0.14,
        size: isHand ? 18 + Math.random() * 8 : 11 + Math.random() * 4,
        font: isHand ? "italic 400 {s}px Neucha, cursive" : '500 {s}px "JetBrains Mono", monospace',
        alpha: 0.05 + Math.random() * 0.05,
        skew: isHand ? -0.1 : 0,
      };
    });

    const resize = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      width = window.innerWidth;
      height = window.innerHeight;
      canvas.width = Math.floor(width * dpr);
      canvas.height = Math.floor(height * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    resize();
    window.addEventListener("resize", resize);

    const tick = () => {
      ctx.clearRect(0, 0, width, height);
      const isDark = document.documentElement.classList.contains("dark");
      const rgb = isDark ? "212, 212, 216" : "9, 9, 11";
      const running = !document.body.classList.contains("daemon-stopped");

      for (const p of particles) {
        if (running) {
          p.x += p.vx;
          p.y += p.vy;
          if (p.y < -30) {
            p.y = height + 30;
            p.x = Math.random() * width;
          }
          if (p.x < -60) p.x = width + 40;
          if (p.x > width + 60) p.x = -40;
        }
        ctx.save();
        ctx.translate(p.x, p.y);
        if (p.skew) ctx.transform(1, 0, p.skew, 1, 0, 0);
        ctx.font = p.font.replace("{s}", String(Math.round(p.size)));
        ctx.fillStyle = `rgba(${rgb}, ${isDark ? p.alpha : p.alpha * 1.15})`;
        ctx.fillText(p.text, 0, 0);
        ctx.restore();
      }
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);

    return () => {
      cancelAnimationFrame(rafId);
      window.removeEventListener("resize", resize);
    };
  }, [config !== null]);

  // Throughput Waveform Canvas
  useEffect(() => {
    const canvas = waveCanvasRef.current;
    const wrap = waveWrapRef.current;
    if (!canvas || !wrap) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    let width = 300;
    let height = 96;

    const resize = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const rect = wrap.getBoundingClientRect();
      width = Math.max(140, rect.width);
      height = Math.max(72, rect.height);
      canvas.width = Math.floor(width * dpr);
      canvas.height = Math.floor(height * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    resize();
    const ro = new ResizeObserver(resize);
    ro.observe(wrap);

    const drawSeries = (series: number[], strokeHex: string, fillTop: string) => {
      const stepX = width / (series.length - 1);
      const padY = 8;
      const usableH = height - padY * 2;
      const yAt = (v: number) => height - padY - v * usableH;

      ctx.save();
      ctx.beginPath();
      ctx.moveTo(0, yAt(series[0]));
      for (let i = 0; i < series.length - 1; i++) {
        const x0 = i * stepX;
        const y0 = yAt(series[i]);
        const x1 = (i + 1) * stepX;
        const y1 = yAt(series[i + 1]);
        ctx.quadraticCurveTo(x0, y0, (x0 + x1) / 2, (y0 + y1) / 2);
      }
      const endX = (series.length - 1) * stepX;
      ctx.lineTo(endX, yAt(series[series.length - 1]));
      ctx.strokeStyle = strokeHex;
      ctx.lineWidth = 2;
      ctx.stroke();

      ctx.lineTo(endX, height);
      ctx.lineTo(0, height);
      ctx.closePath();
      const grad = ctx.createLinearGradient(0, 0, 0, height);
      grad.addColorStop(0, fillTop);
      grad.addColorStop(1, "rgba(0,0,0,0)");
      ctx.fillStyle = grad;
      ctx.fill();
      ctx.restore();
    };

    const timer = setInterval(() => {
      ctx.clearRect(0, 0, width, height);
      const isDark = document.documentElement.classList.contains("dark");
      ctx.strokeStyle = isDark ? "rgba(255,255,255,0.07)" : "rgba(9,9,11,0.07)";
      ctx.lineWidth = 1;
      for (let i = 1; i <= 3; i++) {
        const gy = Math.round((height / 4) * i) + 0.5;
        ctx.beginPath();
        ctx.moveTo(0, gy);
        ctx.lineTo(width, gy);
        ctx.stroke();
      }
      drawSeries(waveDataRef.current.direct, "#10b981", "rgba(16, 185, 129, 0.16)");
      drawSeries(waveDataRef.current.proxy, "#3b82f6", "rgba(59, 130, 246, 0.22)");
    }, 350);

    return () => {
      clearInterval(timer);
      ro.disconnect();
    };
  }, [config !== null]);

  const persistConfig = async (next: AppConfig) => {
    setConfig(next);
    document.documentElement.classList.toggle("dark", next.theme === "dark");
    await invoke<AppConfig>("update_config", { config: next });
  };

  const toggleTheme = () => {
    if (!config) return;
    persistConfig({ ...config, theme: config.theme === "dark" ? "light" : "dark" });
  };

  const handleDaemonToggle = async () => {
    setBusyDaemon(true);
    try {
      if (status?.running) {
        await invoke("stop_daemon");
        showToast("Rust-демон остановлен.", "error");
      } else {
        await invoke("start_daemon", { elevated: config?.routing_mode === "tun_deep" });
        showToast("Rust-демон запущен.", "success");
      }
      await loadAll();
    } catch (e) {
      showToast(`Ошибка: ${String(e)}`, "error");
    } finally {
      setBusyDaemon(false);
    }
  };

  const handleModeSwitch = async (mode: RoutingMode) => {
    if (!config) return;
    const next = await invoke<AppConfig>("set_routing_mode", { mode });
    setConfig(next);
    if (mode === "tun_deep" && !status?.is_admin) {
      showToast("TUN-режим требует прав администратора — перезапустите демон с UAC.", "warning");
    } else {
      showToast(
        mode === "smart_proxy" ? "Активен режим: Smart Proxy + Ярлыки." : "Активен режим: TUN (UAC).",
        "info"
      );
    }
  };

  const handleTestProxy = async (proxy: ProxyNode) => {
    setTestResults((prev) => ({ ...prev, [proxy.id]: "testing" }));
    const res = await invoke<ProxyTestResult>("test_proxy", { proxy });
    setTestResults((prev) => ({ ...prev, [proxy.id]: res }));
    return res;
  };

  const runRealFailoverTest = async () => {
    if (!config) return;
    setFailoverStage("testing");
    const active = orderedChainProxies.filter((p) => p.enabled);
    let anyOk = false;
    for (const p of active) {
      const res = await handleTestProxy(p);
      if (res.ok) {
        anyOk = true;
        showToast(`Узел «${p.name}» доступен (${res.latency_ms} мс).`, "success");
        break;
      } else {
        showToast(`Узел «${p.name}» недоступен — проверка резервного...`, "warning");
      }
    }
    if (!anyOk) {
      setFailoverStage("fallback");
      showToast(
        config.global_direct_fallback
          ? "Прокси недоступны — активен Direct Fallback (напрямую)."
          : "Все прокси недоступны, Direct Fallback выключен.",
        config.global_direct_fallback ? "warning" : "error"
      );
    } else {
      setFailoverStage("ok");
    }
    setTimeout(() => setFailoverStage("idle"), 2000);
  };

  const handleAddProxy = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!config || !pHost.trim()) return;
    const portNum = parseInt(pPort, 10) || 1080;
    const id = `proxy-${Date.now()}`;
    const node: ProxyNode = {
      id,
      name: pName.trim() || `${pProto.toUpperCase()} ${pHost.trim()}`,
      protocol: pProto,
      host: pHost.trim(),
      port: portNum,
      username: pUser.trim() || null,
      password: pPass.trim() || null,
      enabled: true,
      priority: config.proxies.length + 1,
    };
    const nextChains = config.chains.map((ch, idx) =>
      idx === 0 ? { ...ch, proxy_ids: [...ch.proxy_ids, id] } : ch
    );
    await persistConfig({ ...config, proxies: [...config.proxies, node], chains: nextChains });
    setPName("");
    setPHost("");
    setPPort("1080");
    setPUser("");
    setPPass("");
    showToast(`Прокси «${node.name}» добавлен в цепочку.`, "success");
  };

  const moveProxyInChain = async (proxyId: string, dir: -1 | 1) => {
    if (!config || config.chains.length === 0) return;
    const ids = [...config.chains[0].proxy_ids];
    const idx = ids.indexOf(proxyId);
    const target = idx + dir;
    if (idx === -1 || target < 0 || target >= ids.length) return;
    [ids[idx], ids[target]] = [ids[target], ids[idx]];
    const nextChains = config.chains.map((c, i) => (i === 0 ? { ...c, proxy_ids: ids } : c));
    await persistConfig({ ...config, chains: nextChains });
  };

  const handleWrapShortcut = async (sc: DesktopShortcut) => {
    if (!config) return;
    const existingRule = config.app_rules.find((r) => r.shortcut_path === sc.shortcut_path);
    if (sc.is_wrapped && existingRule) {
      const next = await invoke<AppConfig>("unwrap_app_shortcut", { appId: existingRule.id });
      setConfig(next);
      showToast(`Ярлык «${sc.name}» восстановлен.`, "info");
    } else {
      const next = await invoke<AppConfig>("add_or_wrap_app", {
        name: sc.name,
        exePath: sc.target_path,
        shortcutPath: sc.shortcut_path,
        originalTarget: sc.target_path,
        originalArgs: sc.arguments,
        wrapShortcut: true,
      });
      setConfig(next);
      showToast(`Ярлык «${sc.name}» обёрнут для запуска через ProxyPilot.`, "success");
    }
    await refreshShortcuts(false);
  };

  const handlePickExeDirect = async () => {
    const selected = await open({
      multiple: false,
      filters: [{ name: "Программы и ярлыки", extensions: ["exe", "lnk"] }],
    });
    if (!selected || typeof selected !== "string") return;
    const fileName = selected.split(/[/\\]/).pop()?.replace(/\.(exe|lnk)$/i, "") || "App";
    const next = await invoke<AppConfig>("add_or_wrap_app", {
      name: fileName,
      exePath: selected,
      shortcutPath: selected.toLowerCase().endsWith(".lnk") ? selected : null,
      originalTarget: selected,
      originalArgs: "",
      wrapShortcut: true,
    });
    setConfig(next);
    await refreshShortcuts(false);
    showToast(`Приложение «${fileName}» добавлено.`, "success");
  };

  const handlePickFolder = async () => {
    const folder = await open({ directory: true, multiple: false });
    if (!folder || typeof folder !== "string") return;
    setIsScanning(true);
    try {
      const found = await invoke<DesktopShortcut[]>("scan_folder_exes", { folderPath: folder });
      setShortcuts((prev) => {
        const existing = new Set(prev.map((x) => x.target_path.toLowerCase()));
        const fresh = found.filter((x) => !existing.has(x.target_path.toLowerCase()));
        return [...fresh, ...prev];
      });
      showToast(`Найдено ${found.length} .exe в выбранной папке.`, "success");
    } catch (e) {
      showToast(`Ошибка сканирования папки: ${String(e)}`, "error");
    } finally {
      setTimeout(() => setIsScanning(false), 600);
    }
  };

  const handleAddDomain = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!config || !newDomain.trim()) return;
    const clean = newDomain.trim().replace(/^https?:\/\//i, "").split("/")[0].toLowerCase();
    if (!clean) return;
    const rule: DomainRule = {
      id: `dom-${Date.now()}`,
      domain: clean,
      service_name: clean,
      chain_id: null,
      enabled: true,
      include_subdomains: true,
    };
    await persistConfig({ ...config, domain_rules: [rule, ...config.domain_rules] });
    setNewDomain("");
    showToast(`Домен ${clean} добавлен.`, "success");
  };

  const copyPacUrl = () => {
    const pacUrl = `http://127.0.0.1:${config?.listen_ports[0] ?? 10885}/proxy.pac`;
    navigator.clipboard?.writeText(pacUrl).catch(() => {});
    setPacCopied(true);
    showToast("PAC URL скопирован в буфер обмена.", "success");
    setTimeout(() => setPacCopied(false), 1800);
  };

  const orderedChainProxies = useMemo(() => {
    if (!config) return [];
    const primaryChain = config.chains[0];
    if (!primaryChain) return config.proxies;
    const map = new Map(config.proxies.map((p) => [p.id, p]));
    const ordered: ProxyNode[] = [];
    for (const id of primaryChain.proxy_ids) {
      const p = map.get(id);
      if (p) {
        ordered.push(p);
        map.delete(id);
      }
    }
    for (const p of map.values()) ordered.push(p);
    return ordered;
  }, [config]);

  if (!config) {
    return (
      <div className="min-h-screen flex items-center justify-center text-sm text-[var(--text-secondary)]">
        Загрузка ядра ProxyPilot...
      </div>
    );
  }

  const pacUrl = `http://127.0.0.1:${config.listen_ports[0] ?? 10885}/proxy.pac`;

  return (
    <div className="min-h-screen p-4 sm:p-6 lg:p-8 relative">
      {/* Living Background */}
      <div className="cozy-lamp" aria-hidden="true" />
      <canvas ref={ambientCanvasRef} id="ambient-canvas" aria-hidden="true" />

      {/* Toast Stack */}
      <div
        role="status"
        aria-live="polite"
        className="fixed bottom-4 right-4 z-50 flex flex-col gap-2 w-[calc(100vw-2rem)] max-w-sm pointer-events-none"
      >
        {toasts.map((t) => {
          const color =
            t.tone === "success"
              ? "#10b981"
              : t.tone === "warning"
              ? "#f59e0b"
              : t.tone === "error"
              ? "#ef4444"
              : "#3b82f6";
          return (
            <div
              key={t.id}
              className="neu-card pointer-events-auto relative overflow-hidden rounded-xl px-4 py-3 flex items-center gap-3"
            >
              <span className="w-2.5 h-2.5 rounded-full shrink-0" style={{ backgroundColor: color }} />
              <span className="text-xs font-medium text-[var(--text-primary)] leading-snug flex-1">
                {t.message}
              </span>
              <div className="absolute bottom-0 left-0 right-0 h-[3px]" style={{ backgroundColor: color }} />
            </div>
          );
        })}
      </div>

      {/* Modal: Add .exe / .lnk */}
      {modalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-[#09090b]/75"
          role="dialog"
          aria-modal="true"
          onClick={(e) => e.target === e.currentTarget && setModalOpen(false)}
        >
          <div className="neu-card w-full max-w-md rounded-2xl p-6 space-y-4">
            <div className="flex items-start justify-between gap-4">
              <div className="flex items-center gap-3 min-w-0">
                <div className="neu-inset w-11 h-11 rounded-xl flex items-center justify-center text-[#3b82f6] shrink-0">
                  <svg className="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z" />
                    <path d="M12 22V12" />
                    <path d="m3.3 7 8.7 5 8.7-5" />
                  </svg>
                </div>
                <div className="min-w-0">
                  <h2 className="text-base font-bold leading-snug">Добавить приложение (.exe / .lnk)</h2>
                  <p className="handwritten text-sm text-[var(--text-secondary)]">
                    выберите файл на диске или вставьте путь
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setModalOpen(false)}
                className="neu-btn min-w-[44px] min-h-[44px] rounded-xl flex items-center justify-center shrink-0"
              >
                ✕
              </button>
            </div>

            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={handlePickExeDirect}
                className="neu-btn neu-btn-primary min-h-[44px] px-4 rounded-full text-xs font-semibold"
              >
                Выбрать файл...
              </button>
              <button
                type="button"
                onClick={() => {
                  setModalAppName("Spotify");
                  setModalAppPath("C:\\Users\\kotpe\\AppData\\Roaming\\Spotify\\Spotify.exe");
                }}
                className="neu-btn min-h-[44px] px-4 rounded-full text-xs font-medium"
              >
                Spotify
              </button>
              <button
                type="button"
                onClick={() => {
                  setModalAppName("Steam");
                  setModalAppPath("C:\\Program Files (x86)\\Steam\\steam.exe");
                }}
                className="neu-btn min-h-[44px] px-4 rounded-full text-xs font-medium"
              >
                Steam
              </button>
            </div>

            <form
              onSubmit={async (e) => {
                e.preventDefault();
                if (!modalAppName.trim() || !modalAppPath.trim()) return;
                const next = await invoke<AppConfig>("add_or_wrap_app", {
                  name: modalAppName.trim(),
                  exePath: modalAppPath.trim(),
                  shortcutPath: modalAppPath.toLowerCase().endsWith(".lnk") ? modalAppPath.trim() : null,
                  originalTarget: modalAppPath.trim(),
                  originalArgs: "",
                  wrapShortcut: modalWrap,
                });
                setConfig(next);
                setModalOpen(false);
                setModalAppName("");
                setModalAppPath("");
                await refreshShortcuts(false);
                showToast(`Приложение «${modalAppName}» добавлено.`, "success");
              }}
              className="space-y-4"
            >
              <div className="space-y-1.5">
                <label className="block text-xs font-semibold text-[var(--text-secondary)]">
                  Название программы
                </label>
                <input
                  value={modalAppName}
                  onChange={(e) => setModalAppName(e.target.value)}
                  required
                  placeholder="Например: Spotify"
                  className="neu-input w-full min-h-[44px] px-3.5 rounded-xl text-sm"
                />
              </div>
              <div className="space-y-1.5">
                <label className="block text-xs font-semibold text-[var(--text-secondary)]">
                  Путь к .exe или .lnk
                </label>
                <input
                  value={modalAppPath}
                  onChange={(e) => setModalAppPath(e.target.value)}
                  required
                  placeholder="C:\Program Files\App\app.exe"
                  className="neu-input mono-data w-full min-h-[44px] px-3.5 rounded-xl text-xs"
                />
              </div>

              <div className="flex items-center justify-between gap-3 pt-1">
                <span className="text-xs font-medium text-[var(--text-secondary)]">
                  Сразу обернуть ярлык для запуска через прокси
                </span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={modalWrap}
                  onClick={() => setModalWrap((v) => !v)}
                  className="neu-switch-btn shrink-0"
                >
                  <span className="neu-switch-track">
                    <span className="neu-switch-thumb" />
                  </span>
                </button>
              </div>

              <div className="flex items-center justify-end gap-3 pt-2">
                <button
                  type="button"
                  onClick={() => setModalOpen(false)}
                  className="neu-btn min-h-[44px] px-4 rounded-xl text-xs font-semibold"
                >
                  Отмена
                </button>
                <button
                  type="submit"
                  className="neu-btn neu-btn-primary min-h-[44px] px-5 rounded-xl text-xs font-semibold"
                >
                  Добавить
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MAIN CONTAINER */}
      <div className="relative z-10 max-w-7xl mx-auto space-y-6">
        {/* HEADER */}
        <header className="neu-card rounded-2xl p-5 sm:p-6 flex flex-col xl:flex-row xl:items-center justify-between gap-6">
          <div className="flex items-start sm:items-center gap-4 min-w-0">
            <div className="neu-inset w-12 h-12 rounded-2xl flex items-center justify-center shrink-0">
              <svg className="w-7 h-7" viewBox="0 0 256 256" fill="none">
                <polygon points="212,44 36,120 108,144 134,216" fill="#3b82f6" />
                <polygon points="212,44 108,144 134,216 158,158" fill="#10b981" />
                <circle cx="64" cy="192" r="14" fill="#10b981" />
              </svg>
            </div>
            <div className="min-w-0 flex-1 space-y-1.5">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                <h1 className="text-xl font-bold tracking-tight leading-none">ProxyPilot</h1>
                <span className="handwritten text-base text-[var(--text-secondary)]">
                  тихий маршрут без лишних кликов
                </span>

                <div
                  className="neu-inset inline-flex items-center gap-2 px-3 py-1 rounded-full text-xs mono-data font-medium"
                  style={{ color: status?.running ? "var(--ink-emerald)" : "var(--ink-red)" }}
                >
                  <span className="relative flex h-2.5 w-2.5 shrink-0">
                    {status?.running && <span className="status-pulse-ring bg-[#10b981]" />}
                    <span
                      className={`relative inline-flex rounded-full h-2.5 w-2.5 ${
                        status?.running ? "bg-[#10b981]" : "bg-[#ef4444]"
                      }`}
                    />
                  </span>
                  <span>
                    {status?.running
                      ? `Rust-демон активен (PID ${status.pid ?? "—"})`
                      : "Rust-демон остановлен"}
                  </span>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs mono-data text-[var(--text-secondary)]">
                <span>
                  Порты:{" "}
                  <strong className="font-semibold text-[var(--text-primary)]">
                    {config.listen_ports.join(", ")}
                  </strong>
                </span>
                <span className="opacity-40">·</span>
                <span>
                  Активных:{" "}
                  <strong className="font-semibold" style={{ color: "var(--ink-blue)" }}>
                    {status?.active_connections ?? 0}
                  </strong>
                </span>
                <span className="opacity-40">·</span>
                <span>
                  Через прокси:{" "}
                  <strong className="font-semibold" style={{ color: "var(--ink-blue)" }}>
                    {status?.proxied_connections ?? 0}
                  </strong>
                </span>
                <span className="opacity-40">·</span>
                <span>
                  Напрямую (Fallback):{" "}
                  <strong className="font-semibold" style={{ color: "var(--ink-emerald)" }}>
                    {status?.direct_fallbacks ?? 0}
                  </strong>
                </span>
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-3 shrink-0">
            {/* Segmented Mode Switch */}
            <div className="neu-inset relative inline-flex items-center p-1 rounded-xl">
              <button
                type="button"
                onClick={() => handleModeSwitch("smart_proxy")}
                className={`min-h-[44px] px-3.5 rounded-[10px] text-xs font-semibold transition-all ${
                  config.routing_mode === "smart_proxy"
                    ? "bg-[#3b82f6] text-white shadow-sm"
                    : "text-[var(--text-secondary)]"
                }`}
              >
                Smart Proxy + Ярлыки
              </button>
              <button
                type="button"
                onClick={() => handleModeSwitch("tun_deep")}
                className={`min-h-[44px] px-3.5 rounded-[10px] text-xs font-semibold transition-all flex items-center gap-1.5 ${
                  config.routing_mode === "tun_deep"
                    ? "bg-[#3b82f6] text-white shadow-sm"
                    : "text-[var(--text-secondary)]"
                }`}
              >
                <svg className="w-4 h-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z" />
                </svg>
                <span>TUN (UAC)</span>
              </button>
            </div>

            {/* Direct Fallback Switch */}
            <button
              type="button"
              role="switch"
              aria-checked={config.global_direct_fallback}
              onClick={() =>
                persistConfig({
                  ...config,
                  global_direct_fallback: !config.global_direct_fallback,
                })
              }
              className="neu-switch-btn neu-btn px-3 rounded-xl"
            >
              <span className="text-xs font-semibold text-[var(--text-primary)]">Direct Fallback</span>
              <span className="neu-switch-track">
                <span className="neu-switch-thumb" />
              </span>
            </button>

            {/* Start / Stop Daemon */}
            <button
              type="button"
              disabled={busyDaemon}
              onClick={handleDaemonToggle}
              className="neu-btn min-h-[44px] px-4 rounded-xl text-xs font-semibold flex items-center gap-2"
              style={{
                color: status?.running ? "var(--ink-red)" : "var(--ink-emerald)",
                borderColor: status?.running ? "rgba(239, 68, 68, 0.35)" : "rgba(16, 185, 129, 0.4)",
              }}
            >
              <span>{status?.running ? "■ Остановить" : "▶ Запустить"}</span>
            </button>

            {/* Theme Switch */}
            <button
              type="button"
              onClick={toggleTheme}
              className="neu-btn min-w-[44px] min-h-[44px] rounded-xl flex items-center justify-center"
              title="Переключить тему Dark / Light"
            >
              {config.theme === "dark" ? (
                <svg className="w-4 h-4 text-[#f59e0b]" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <circle cx="12" cy="12" r="4" />
                  <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41" />
                </svg>
              ) : (
                <svg className="w-4 h-4 text-[#3b82f6]" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z" />
                </svg>
              )}
            </button>
          </div>
        </header>

        {/* MAIN 12-COLUMN GRID */}
        <main className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          {/* SECTION 1: PROXY FAILOVER CHAIN */}
          <section className="neu-card lg:col-span-7 rounded-2xl p-6 flex flex-col gap-5 min-w-0">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-3 min-w-0">
                <div className="neu-inset w-10 h-10 rounded-xl flex items-center justify-center text-[#3b82f6] shrink-0">
                  <svg className="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <rect width="20" height="8" x="2" y="2" rx="2" />
                    <rect width="20" height="8" x="2" y="14" rx="2" />
                    <line x1="6" x2="6.01" y1="6" y2="6" />
                    <line x1="6" x2="6.01" y1="18" y2="18" />
                  </svg>
                </div>
                <div className="min-w-0">
                  <h2 className="text-base font-bold tracking-tight">Цепочка прокси и резервирование (Failover)</h2>
                  <p className="text-xs mono-data text-[var(--text-secondary)]">
                    Таймаут переключения: {config.connect_timeout_ms} мс
                  </p>
                </div>
              </div>

              <button
                type="button"
                disabled={failoverStage === "testing"}
                onClick={runRealFailoverTest}
                className="neu-btn min-h-[44px] px-4 rounded-xl text-xs font-semibold flex items-center gap-2 shrink-0"
                style={{ color: "var(--ink-amber)", borderColor: "rgba(245, 158, 11, 0.35)" }}
              >
                <span>{failoverStage === "testing" ? "Проверка..." : "⚡ Тест Failover"}</span>
              </button>
            </div>

            {/* Visual Pipeline */}
            <div className="neu-inset rounded-xl p-4 flex flex-wrap items-center gap-2 min-h-[68px]">
              {orderedChainProxies
                .filter((p) => p.enabled)
                .map((p, idx) => (
                  <div key={p.id} className="flex items-center gap-2">
                    <div
                      className={`neu-row px-3 py-2 rounded-xl text-xs font-medium flex items-center gap-2 ${
                        failoverStage === "ok" && idx === 0 ? "node-state-fallback" : ""
                      }`}
                    >
                      <span
                        className="w-2 h-2 rounded-full shrink-0"
                        style={{ backgroundColor: idx === 0 ? "#3b82f6" : "#f59e0b" }}
                      />
                      <span>
                        {idx === 0 ? "1. Основной" : `${idx + 1}. Резерв`}:{" "}
                        <strong className="font-semibold">{p.name}</strong>
                      </span>
                    </div>
                    <div className="pipe-channel" aria-hidden="true">
                      <span
                        className="pipe-pulse"
                        style={{ backgroundColor: idx === 0 ? "#3b82f6" : "#f59e0b" }}
                      />
                      <span
                        className="pipe-pulse pipe-pulse-2"
                        style={{ backgroundColor: idx === 0 ? "#3b82f6" : "#f59e0b" }}
                      />
                    </div>
                  </div>
                ))}

              <div
                className={`neu-row px-3 py-2 rounded-xl text-xs font-semibold flex items-center gap-2 ${
                  failoverStage === "fallback" ? "node-state-fallback" : ""
                }`}
                style={{
                  color: config.global_direct_fallback ? "var(--ink-emerald)" : "var(--ink-red)",
                }}
              >
                <span
                  className="w-2 h-2 rounded-full shrink-0"
                  style={{ backgroundColor: config.global_direct_fallback ? "#10b981" : "#ef4444" }}
                />
                <span>
                  {config.global_direct_fallback ? "Напрямую (Direct Fallback)" : "Блокировка при отказе"}
                </span>
              </div>
            </div>

            {/* Proxy Nodes List */}
            <div className="space-y-3 max-h-72 overflow-y-auto pr-1">
              {orderedChainProxies.map((p, idx) => {
                const tr = testResults[p.id];
                const ping = tr && tr !== "testing" && tr.ok ? tr.latency_ms : null;
                const bars = ping === null ? 0 : ping < 105 ? 3 : ping < 180 ? 2 : 1;
                const barColor = bars === 3 ? "#10b981" : bars === 2 ? "#f59e0b" : "#ef4444";

                return (
                  <div
                    key={p.id}
                    className="neu-row rounded-xl p-3 flex flex-wrap sm:flex-nowrap items-center justify-between gap-3"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="mono-data text-xs font-bold shrink-0" style={{ color: "var(--ink-blue)" }}>
                          #{idx + 1}
                        </span>
                        <span className={`text-sm font-semibold truncate ${p.enabled ? "" : "line-through opacity-60"}`}>
                          {p.name}
                        </span>
                        <span className="mono-data text-[11px] font-semibold uppercase px-2 py-0.5 rounded-md neu-inset shrink-0">
                          {p.protocol}
                        </span>
                      </div>
                      <p className="mono-data text-xs text-[var(--text-secondary)] truncate mt-1">
                        {p.host}:{p.port} · {p.username || "без пароля"}
                      </p>
                    </div>

                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        onClick={() => handleTestProxy(p)}
                        className="neu-inset px-2.5 py-1.5 rounded-lg inline-flex items-center gap-2 cursor-pointer"
                        title="Нажмите для проверки пинга"
                      >
                        <span className="inline-flex items-end gap-[2px] h-3.5">
                          {["h-1.5", "h-2.5", "h-3.5"].map((h, i) => (
                            <span
                              key={i}
                              className={`w-[3px] ${h} rounded-sm`}
                              style={{
                                backgroundColor: i < bars ? barColor : "var(--hairline-strong)",
                              }}
                            />
                          ))}
                        </span>
                        <span
                          className="mono-data text-xs font-semibold"
                          style={{
                            color:
                              tr === "testing"
                                ? "var(--ink-blue)"
                                : tr && !tr.ok
                                ? "var(--ink-red)"
                                : "var(--ink-emerald)",
                          }}
                        >
                          {tr === "testing"
                            ? "..."
                            : tr
                            ? tr.ok
                              ? `${tr.latency_ms} мс`
                              : "Ошибка"
                            : "Тест"}
                        </span>
                      </button>

                      <button
                        type="button"
                        disabled={idx === 0}
                        onClick={() => moveProxyInChain(p.id, -1)}
                        className="neu-btn min-w-[44px] min-h-[44px] rounded-xl flex items-center justify-center text-sm font-bold"
                      >
                        ↑
                      </button>
                      <button
                        type="button"
                        disabled={idx === orderedChainProxies.length - 1}
                        onClick={() => moveProxyInChain(p.id, 1)}
                        className="neu-btn min-w-[44px] min-h-[44px] rounded-xl flex items-center justify-center text-sm font-bold"
                      >
                        ↓
                      </button>

                      <button
                        type="button"
                        role="switch"
                        aria-checked={p.enabled}
                        onClick={() =>
                          persistConfig({
                            ...config,
                            proxies: config.proxies.map((x) =>
                              x.id === p.id ? { ...x, enabled: !x.enabled } : x
                            ),
                          })
                        }
                        className="neu-switch-btn"
                      >
                        <span className="neu-switch-track">
                          <span className="neu-switch-thumb" />
                        </span>
                      </button>

                      <button
                        type="button"
                        onClick={() =>
                          persistConfig({
                            ...config,
                            proxies: config.proxies.filter((x) => x.id !== p.id),
                            chains: config.chains.map((c) => ({
                              ...c,
                              proxy_ids: c.proxy_ids.filter((id) => id !== p.id),
                            })),
                          })
                        }
                        className="neu-btn min-w-[44px] min-h-[44px] rounded-xl flex items-center justify-center"
                        style={{ color: "var(--ink-red)" }}
                      >
                        🗑
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Add Proxy Form */}
            <form
              onSubmit={handleAddProxy}
              className="grid grid-cols-2 sm:grid-cols-6 gap-2.5 pt-4 border-t border-[var(--hairline)]"
            >
              <input
                value={pName}
                onChange={(e) => setPName(e.target.value)}
                placeholder="Название (напр. Резерв EU)"
                className="neu-input col-span-2 min-h-[44px] px-3 rounded-xl text-xs"
              />
              <select
                value={pProto}
                onChange={(e) => setPProto(e.target.value as ProxyProtocol)}
                className="neu-input min-h-[44px] px-2.5 rounded-xl text-xs mono-data"
              >
                <option value="socks5">SOCKS5</option>
                <option value="http">HTTP</option>
              </select>
              <input
                value={pHost}
                onChange={(e) => setPHost(e.target.value)}
                placeholder="IP или хост"
                required
                className="neu-input mono-data col-span-2 min-h-[44px] px-3 rounded-xl text-xs"
              />
              <input
                value={pPort}
                onChange={(e) => setPPort(e.target.value)}
                placeholder="Порт"
                required
                className="neu-input mono-data min-h-[44px] px-3 rounded-xl text-xs"
              />
              <input
                value={pUser}
                onChange={(e) => setPUser(e.target.value)}
                placeholder="Логин (опц.)"
                className="neu-input col-span-2 min-h-[44px] px-3 rounded-xl text-xs"
              />
              <input
                type="password"
                value={pPass}
                onChange={(e) => setPPass(e.target.value)}
                placeholder="Пароль (опц.)"
                className="neu-input col-span-2 min-h-[44px] px-3 rounded-xl text-xs"
              />
              <button
                type="submit"
                className="neu-btn neu-btn-primary col-span-2 min-h-[44px] px-4 rounded-xl text-xs font-semibold flex items-center justify-center gap-1.5"
              >
                <span>+ Добавить прокси</span>
              </button>
            </form>
          </section>

          {/* SECTION 2: LIVE TRAFFIC STREAM & WAVEFORM */}
          <section className="neu-card lg:col-span-5 rounded-2xl p-6 flex flex-col gap-4 min-w-0">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-3 min-w-0">
                <div className="neu-inset w-10 h-10 rounded-xl flex items-center justify-center text-[#10b981] shrink-0">
                  <svg className="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <path d="M22 12h-2.48a2 2 0 0 0-1.93 1.46l-2.35 8.36a.25.25 0 0 1-.48 0L9.24 2.18a.25.25 0 0 0-.48 0l-2.35 8.36A2 2 0 0 1 4.49 12H2" />
                  </svg>
                </div>
                <div className="min-w-0">
                  <h2 className="text-base font-bold tracking-tight">Живой поток трафика</h2>
                  <div className="flex items-center gap-2 text-xs mono-data text-[var(--text-secondary)]">
                    <span>{formatEventCount(logs.length)}</span>
                    <span className="opacity-40">·</span>
                    <span
                      className="font-semibold"
                      style={{
                        color: !status?.running
                          ? "var(--ink-red)"
                          : streamPlaying
                          ? "var(--ink-emerald)"
                          : "var(--ink-amber)",
                      }}
                    >
                      {!status?.running ? "ОСТАНОВЛЕН" : streamPlaying ? "LIVE" : "ПАУЗА"}
                    </span>
                  </div>
                </div>
              </div>

              <button
                type="button"
                role="switch"
                aria-checked={streamPlaying}
                onClick={() => setStreamPlaying((v) => !v)}
                className="neu-switch-btn switch-blue neu-btn px-3 rounded-xl shrink-0"
              >
                <span className="text-xs font-semibold">Поток</span>
                <span className="neu-switch-track">
                  <span className="neu-switch-thumb" />
                </span>
              </button>
            </div>

            {/* Waveform Canvas */}
            <div className="neu-inset rounded-xl p-3.5 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-3 text-xs font-medium">
                  <span className="inline-flex items-center gap-1.5" style={{ color: "var(--ink-blue)" }}>
                    <span className="w-2.5 h-2.5 rounded-full bg-[#3b82f6]" />
                    Прокси
                  </span>
                  <span className="inline-flex items-center gap-1.5" style={{ color: "var(--ink-emerald)" }}>
                    <span className="w-2.5 h-2.5 rounded-full bg-[#10b981]" />
                    Напрямую
                  </span>
                </div>
                <div className="mono-data text-xs text-[var(--text-secondary)]">
                  <strong className="text-sm font-bold text-[var(--text-primary)]">
                    {waveDataRef.current.speed.toFixed(1)}
                  </strong>{" "}
                  Мбит/с
                </div>
              </div>
              <div ref={waveWrapRef} className="w-full h-24 relative">
                <canvas ref={waveCanvasRef} className="block w-full h-full" />
              </div>
            </div>

            {/* Event Log Feed */}
            <div className="neu-inset rounded-xl p-2.5 flex-1 min-h-[210px] max-h-[268px] overflow-y-auto space-y-2 mono-data text-xs">
              {logs.length === 0 ? (
                <div className="h-full flex items-center justify-center text-xs text-[var(--text-muted)] py-8">
                  Соединения появятся здесь автоматически...
                </div>
              ) : (
                logs.map((l, idx) => {
                  const badgeStyle =
                    l.route === "BACKUP_PROXY"
                      ? { backgroundColor: "var(--tint-amber)", color: "var(--ink-amber)" }
                      : l.route.includes("DIRECT")
                      ? { backgroundColor: "var(--tint-emerald)", color: "var(--ink-emerald)" }
                      : l.route === "ERROR"
                      ? { backgroundColor: "var(--tint-red)", color: "var(--ink-red)" }
                      : { backgroundColor: "var(--tint-blue)", color: "var(--ink-blue)" };
                  return (
                    <div
                      key={idx}
                      className="neu-row rounded-lg px-2.5 py-2 flex items-center justify-between gap-2 min-w-0"
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="text-[var(--text-muted)] shrink-0">{l.ts}</span>
                        <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold shrink-0" style={badgeStyle}>
                          {l.route}
                        </span>
                        <span className="truncate text-[var(--text-primary)]">{l.target}</span>
                      </div>
                      <span className="text-[var(--text-secondary)] truncate max-w-[116px] shrink-0 text-right">
                        {l.detail}
                      </span>
                    </div>
                  );
                })
              )}
            </div>
          </section>

          {/* SECTION 3: APPS & SHORTCUTS */}
          <section className="neu-card lg:col-span-6 rounded-2xl p-6 flex flex-col gap-4 min-w-0">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-3 min-w-0">
                <div className="neu-inset w-10 h-10 rounded-xl flex items-center justify-center text-[#3b82f6] shrink-0">
                  <svg className="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <path d="M20 16V7a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v9m16 0H4m16 0 1.28 2.55a1 1 0 0 1-.9 1.45H3.62a1 1 0 0 1-.9-1.45L4 16" />
                  </svg>
                </div>
                <div className="min-w-0">
                  <h2 className="text-base font-bold tracking-tight">Приложения и готовые ярлыки (.lnk)</h2>
                  <span className="handwritten text-sm text-[var(--text-secondary)]">
                    ярлык сам поднимет скрытый Rust-демон
                  </span>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => refreshShortcuts(true)}
                  className="neu-btn min-h-[44px] px-4 rounded-full text-xs font-semibold"
                >
                  Сканировать
                </button>
                <button
                  type="button"
                  onClick={handlePickFolder}
                  className="neu-btn min-h-[44px] px-4 rounded-full text-xs font-semibold"
                >
                  Выбрать папку
                </button>
                <button
                  type="button"
                  onClick={handlePickExeDirect}
                  className="neu-btn neu-btn-primary min-h-[44px] px-4 rounded-full text-xs font-semibold"
                >
                  + Выбрать .exe
                </button>
              </div>
            </div>

            {/* Search bar */}
            <input
              value={appSearch}
              onChange={(e) => setAppSearch(e.target.value)}
              placeholder="Поиск приложения или пути к .exe..."
              className="neu-input w-full min-h-[42px] px-4 rounded-full text-xs"
            />

            <div className="relative rounded-xl overflow-hidden">
              <div className={`scan-wave ${isScanning ? "is-scanning" : ""}`} aria-hidden="true" />
              <div className="space-y-2.5 max-h-80 overflow-y-auto pr-1">
                {shortcuts
                  .filter(
                    (sc) =>
                      !appSearch.trim() ||
                      sc.name.toLowerCase().includes(appSearch.toLowerCase()) ||
                      sc.target_path.toLowerCase().includes(appSearch.toLowerCase())
                  )
                  .map((sc) => {
                    const brand = detectBrand(sc.name, sc.target_path);
                    const matchedRule = config.app_rules.find((r) => r.shortcut_path === sc.shortcut_path);
                    return (
                      <div
                        key={sc.shortcut_path}
                        className="neu-row rounded-2xl p-3 flex items-center justify-between gap-3 min-w-0"
                      >
                        <div className="flex items-center gap-3 min-w-0 flex-1">
                          <div className="neu-inset w-10 h-10 rounded-xl flex items-center justify-center mono-data text-sm font-bold text-[#3b82f6] shrink-0 overflow-hidden">
                            {sc.icon_base64 ? (
                              <img src={sc.icon_base64} alt="" className="w-6 h-6 object-contain" />
                            ) : brand === "discord" ? (
                              "D"
                            ) : brand === "telegram" ? (
                              "T"
                            ) : brand === "gemini" ? (
                              "G"
                            ) : brand === "chrome" ? (
                              "C"
                            ) : (
                              sc.name.charAt(0).toUpperCase()
                            )}
                          </div>
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-2 min-w-0">
                              <span className="text-sm font-semibold truncate">{sc.name}</span>
                              <span
                                className="mono-data text-[10px] font-semibold px-2 py-0.5 rounded-full shrink-0"
                                style={
                                  sc.is_wrapped
                                    ? { backgroundColor: "var(--tint-emerald)", color: "var(--ink-emerald)" }
                                    : { backgroundColor: "var(--bg-recessed)", color: "var(--text-muted)" }
                                }
                              >
                                {sc.is_wrapped ? "Через прокси" : "Напрямую"}
                              </span>
                            </div>
                            <p className="mono-data text-[11px] text-[var(--text-secondary)] truncate mt-0.5">
                              {sc.target_path}
                            </p>
                          </div>
                        </div>

                        <div className="flex items-center gap-1.5 shrink-0">
                          {matchedRule && (
                            <button
                              type="button"
                              onClick={() => invoke("launch_app_rule", { appId: matchedRule.id })}
                              className="neu-btn min-w-[44px] min-h-[44px] rounded-full flex items-center justify-center text-xs"
                              title="Запустить"
                            >
                              ▶
                            </button>
                          )}
                          <button
                            type="button"
                            role="switch"
                            aria-checked={sc.is_wrapped}
                            onClick={() => handleWrapShortcut(sc)}
                            className="neu-switch-btn shrink-0"
                          >
                            <span className="hidden sm:inline text-xs font-medium text-[var(--text-secondary)]">
                              {sc.is_wrapped ? "Через прокси" : "Обернуть"}
                            </span>
                            <span className="neu-switch-track">
                              <span className="neu-switch-thumb" />
                            </span>
                          </button>
                        </div>
                      </div>
                    );
                  })}
              </div>
            </div>
          </section>

          {/* SECTION 4: SITES (ALL SUBDOMAINS) */}
          <section className="neu-card lg:col-span-6 rounded-2xl p-6 flex flex-col gap-4 min-w-0">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-3 min-w-0">
                <div className="neu-inset w-10 h-10 rounded-xl flex items-center justify-center text-[#10b981] shrink-0">
                  <svg className="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <circle cx="12" cy="12" r="10" />
                    <path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20M2 12h20" />
                  </svg>
                </div>
                <div className="min-w-0">
                  <h2 className="text-base font-bold tracking-tight">Сайты и сервисы (все поддомены)</h2>
                  <span className="handwritten text-sm text-[var(--text-secondary)]">
                    правила применяются мгновенно к PAC-скрипту
                  </span>
                </div>
              </div>

              <button
                type="button"
                onClick={copyPacUrl}
                className="neu-btn min-h-[44px] px-4 rounded-full text-xs mono-data flex items-center gap-2 max-w-full"
              >
                <span style={{ color: pacCopied ? "var(--ink-emerald)" : "var(--ink-blue)" }}>
                  {pacCopied ? "Адрес скопирован" : pacUrl}
                </span>
              </button>
            </div>

            <form onSubmit={handleAddDomain} className="flex flex-col sm:flex-row gap-2.5">
              <input
                value={newDomain}
                onChange={(e) => setNewDomain(e.target.value)}
                placeholder="Домен или URL (напр. virustotal.com)"
                required
                className="neu-input mono-data flex-1 min-w-0 min-h-[44px] px-4 rounded-full text-xs"
              />
              <button
                type="submit"
                className="neu-btn neu-btn-primary min-h-[44px] px-5 rounded-full text-xs font-semibold shrink-0"
              >
                Добавить
              </button>
            </form>

            <div className="space-y-2 max-h-60 overflow-y-auto pr-1">
              {config.domain_rules.map((d) => (
                <div
                  key={d.id}
                  className="neu-row rounded-2xl px-4 py-2 flex items-center justify-between gap-2 min-w-0"
                >
                  <span className="mono-data text-xs truncate text-[var(--text-primary)]">{d.domain}</span>
                  <button
                    type="button"
                    onClick={() =>
                      persistConfig({
                        ...config,
                        domain_rules: config.domain_rules.filter((x) => x.id !== d.id),
                      })
                    }
                    className="neu-btn min-h-[38px] px-3.5 rounded-full text-xs font-semibold shrink-0"
                    style={{ color: "var(--ink-red)" }}
                  >
                    Удалить
                  </button>
                </div>
              ))}
            </div>

            {/* PAC Accordion */}
            <div className="neu-inset rounded-xl p-1">
              <button
                type="button"
                aria-expanded={pacOpen}
                onClick={() => setPacOpen((v) => !v)}
                className="accordion-btn w-full min-h-[44px] px-3.5 rounded-lg flex items-center justify-between gap-3 text-left text-xs font-semibold text-[var(--text-primary)]"
              >
                <span>Как подключить PAC-файл в системе или браузере</span>
                <span className="accordion-chevron">▼</span>
              </button>
              <div className={`accordion-body ${pacOpen ? "open" : ""}`}>
                <div className="accordion-inner">
                  <div className="px-3.5 pb-3.5 pt-1 text-xs text-[var(--text-secondary)] space-y-2 border-t border-[var(--hairline)]">
                    <p>1. Для браузера используйте ярлык Google Chrome (ProxyPilot) с флагом --proxy-pac-url.</p>
                    <p>
                      2. Либо вставьте адрес <span className="mono-data font-semibold">{pacUrl}</span> в настройках
                      прокси браузера.
                    </p>
                  </div>
                </div>
              </div>
            </div>
          </section>
        </main>

        {/* FOOTER */}
        <footer className="neu-card rounded-2xl px-6 py-4 flex flex-wrap items-center justify-between gap-4 text-xs text-[var(--text-secondary)]">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 mono-data">
            <span className="inline-flex items-center gap-2 font-semibold text-[var(--text-primary)]">
              <span className="w-2 h-2 rounded-full bg-[#10b981]" />
              proxypilot-daemon v1.0.0 (Rust / Tokio)
            </span>
            <span className="opacity-40">·</span>
            <span>SOCKS5 :10881</span>
            <span className="opacity-40">·</span>
            <span>HTTP/PAC :10885</span>
          </div>
          <span className="handwritten text-base text-[var(--text-secondary)]">
            локальный контур под вашим контролем
          </span>
        </footer>
      </div>
    </div>
  );
}
