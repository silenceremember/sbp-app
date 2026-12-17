import { OverlayScrollbar } from "./OverlayScrollbar";
import { JournalRows } from "./JournalRows";
import { localServiceId } from "./serviceRules";
import { useJournal, type EngineEvent, type TrafficEvent, type Entry } from "./journal";
import { ToggleSwitch } from "./ToggleSwitch";
import { ServerSelect } from "./ServerSelect";
import { bindPopover, consumePopoverToggle } from "./vendor/sbp/popover.js";
import { Connections } from "./ActiveConnections";
import { TrafficBackdrop, type TrafficPoint } from "./TrafficBackdrop";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type PointerEvent,
} from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  Minus,
  Monitor,
  Smartphone,
  Square,
  Copy,
  X,
  Terminal,
  ListEnd,
  Trash2,
  Download,
  Check,
} from "lucide-react";
import {
  call,
  demoEnabled,
  isAndroid,
  errorText,
  type ActiveConnection,
  type Library,
  type Profile,
  type Runtime,
} from "./api";

type Diagnostics = {
  dns_udp: boolean;
  https: boolean;
  youtube?: { page: string; thumbnails: string; redirector: string };
};

function youtubeCheck(code: string) {
  switch (code) {
    case "ok": return "OK";
    case "timeout": return "нет ответа вовремя";
    case "consent": return "требуется согласие";
    case "network": return "ошибка сети";
    default: return /^http_\d{3}$/.test(code) ? "HTTP " + code.slice(5) : "неожиданный ответ";
  }
}

// Keep only aggregate counts from the live snapshot, separate from the report.
function youtubeStreams(rows: ActiveConnection[]) {
  const groups = new Map<string, { total: number; received: number }>();
  for (const { host, action, network, download } of rows) {
    if (!/^r(?!edirector\.)[a-z0-9-]+\.googlevideo\.com\.?$/i.test(host)) continue;
    const route = action === "direct" ? "напрямую"
      : action === "byedpi" ? "через ByeDPI"
      : action === "proxy" ? "через сервер"
      : action === "profile" ? "через профиль правила"
      : action === "block" ? "заблокировано" : "маршрут неизвестен";
    const protocol = /^(tcp|udp)$/i.test(network) ? network.toUpperCase() : "протокол неизвестен";
    const key = protocol + " " + route;
    const counts = groups.get(key) ?? { total: 0, received: 0 };
    counts.total++;
    if (download > 0) counts.received++;
    groups.set(key, counts);
  }
  if (!groups.size) return "YouTube. При проверке активных видеопотоков не видно";
  return "Видеопотоки YouTube. " + Array.from(groups, ([key, counts]) =>
    key + ", данные получены в " + counts.received + " из " + counts.total
  ).join(". ");
}

export function WindowBar({
  navigation,
  onError,
  compact,
  onChangeLayout,
  resizing,
}: {
  navigation: ReactNode;
  onError: (e: string) => void;
  compact: boolean;
  onChangeLayout: () => void;
  resizing: boolean;
}) {
  const [maximized, setMaximized] = useState(false);
  const desktop = !/Android|iPhone|iPad/i.test(navigator.userAgent);
  const windows = /Windows/i.test(navigator.userAgent);
  useEffect(() => {
    if (!isTauri() || !desktop) return;
    const win = getCurrentWindow();
    let disposed = false;
    let unlisten: (() => void) | undefined;
    const update = () =>
      void win
        .isMaximized()
        .then((v) => {
          if (!disposed) setMaximized(v);
        })
        .catch(() => {});
    update();
    void win
      .onResized(update)
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [desktop]);
  async function action(kind: "minimize" | "toggleMaximize" | "close") {
    if (!isTauri()) return;
    try {
      await getCurrentWindow()[kind]();
    } catch (e) {
      onError(errorText(e));
    }
  }
  const layoutLabel = compact ? "Обычный вид" : "Компактный вид";
  return (
    <header className="window-bar" aria-label="Управление окном">
      {navigation}
      <div className="window-drag" data-tauri-drag-region />
      {desktop && (
        <>
          <button
            type="button"
            className="layout-toggle"
            aria-label={layoutLabel}
            disabled={resizing}
            onClick={onChangeLayout}
          >
            {compact ? <Monitor size={15} /> : <Smartphone size={15} />}
          </button>
          <button
            aria-label="Свернуть окно"
            onClick={() => void action("minimize")}
          >
            {windows ? (
              <span className="window-caption-icon" aria-hidden="true">
                {"\uE921"}
              </span>
            ) : (
              <Minus size={14} />
            )}
          </button>
          <button
            aria-label={maximized ? "Восстановить окно" : "Развернуть окно"}
            onClick={() => void action("toggleMaximize")}
          >
            {windows ? (
              <span className="window-caption-icon" aria-hidden="true">
                {maximized ? "\uE923" : "\uE922"}
              </span>
            ) : maximized ? (
              <Copy size={12} />
            ) : (
              <Square size={12} />
            )}
          </button>
          <button
            className="window-close"
            aria-label={windows && !demoEnabled ? "Свернуть в трей" : "Закрыть окно"}
            onClick={() => void action("close")}
          >
            {windows ? (
              <span className="window-caption-icon" aria-hidden="true">
                {"\uE8BB"}
              </span>
            ) : (
              <X size={15} />
            )}
          </button>
        </>
      )}
    </header>
  );
}
function LogReportMenu({ connected, checking, onCheck, onExport }: {
  connected: boolean;
  checking: boolean;
  onCheck: () => void;
  onExport: () => void;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const popup = useRef<ReturnType<typeof bindPopover> | null>(null);
  useLayoutEffect(() => {
    const overlay = bindPopover(menu.current!, trigger.current!, { align: "end", minWidth: 236 });
    popup.current = overlay;
    return () => {
      overlay.destroy();
      popup.current = null;
    };
  }, []);

  const toggle = () => {
    const overlay = popup.current;
    if (!overlay) return;
    if (consumePopoverToggle(trigger.current!) || overlay.isOpen) return overlay.close(true);
    overlay.open();
    menu.current?.querySelector("button")?.focus({ preventScroll: true });
  };
  const select = (action: () => void) => {
    popup.current?.close(true);
    action();
  };

  return <>
    <button type="button" className="icon-button" aria-label="Экспорт и диагностика"
      aria-haspopup="menu" ref={trigger} onClick={toggle}
      onKeyDown={e => {
        if (e.key === "ArrowDown") { e.preventDefault(); toggle(); }
      }}>
      <Download size={13} />
    </button>
    <div role="menu" className="log-report-menu" aria-label="Экспорт и диагностика"
      ref={menu} popover="auto"
      onKeyDown={e => {
        if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
        e.preventDefault();
        const items = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>("button:enabled"));
        const index = items.indexOf(document.activeElement as HTMLButtonElement);
        const next = e.key === "Home" ? 0 : e.key === "End" ? items.length - 1
          : (index + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
        items[next]?.focus({ preventScroll: true });
      }}>
      <button type="button" role="menuitem" onClick={() => select(onExport)}
        aria-description="Отчёт не содержит адресов и учётных данных">
        Сохранить отчёт
      </button>
      <button type="button" role="menuitem" onClick={() => select(onCheck)} disabled={!connected || checking}
        aria-description="Для анализа видеопотоков откройте Shorts перед проверкой">
        {checking ? "Проверка подключения" : "Проверить DNS, HTTPS и YouTube"}
      </button>
    </div>
  </>;
}

// A readable panel or a compact strip; no partial text rows while dragging.
const logStripHeight = 36;
const logExpandedMinimum = 112;
const logSnapThreshold = 96;
const logFullSnap = 12;
function fitLogHeight(value: number, maximum: number) {
  if (maximum < logExpandedMinimum || value < logSnapThreshold)
    return logStripHeight;
  if (value >= maximum - logFullSnap) return maximum;
  return Math.max(logExpandedMinimum, value);
}
export function ConnectionLog({
  mobileOpen,
  traffic,
  labels,
  runtime,
  profiles,
  library,
  onSaved,
}: {
  mobileOpen?: boolean;
  traffic: TrafficPoint[];
  library?: Library | null;
  onSaved?: (lib: Library) => void;
  runtime: Runtime;
  profiles: Profile[];
  labels: ReadonlyMap<string, string>;
}) {
  const [pane, setPane] = useState("logs");
  const dock = useRef<HTMLElement>(null);
  const [maximum, setMaximum] = useState(window.innerHeight - 100);
  const [bottom, setBottom] = useState(0);
  const journal = useJournal();
  const entries = useSyncExternalStore(journal.subscribe, journal.snapshot);
  const append = journal.append;
  const [follow, setFollow] = useState<"live" | "reading" | "off">("live");
  const lastScroll = useRef(0);
  const [height, setHeight] = useState(155);
  const docked = mobileOpen === undefined;
  const collapsed = docked && height === logStripHeight;
  const [query, setQuery] = useState("");
  const [connectionQuery, setConnectionQuery] = useState("");
  const [checking, setChecking] = useState(false);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  const lastEngineEvent = useRef(0);
  const lastTrafficEvent = useRef(0);
  const clearing = useRef(false);
  const reset = useRef(0);
  const profileNames = useRef(new Map<string, string>());
  useEffect(() => {
    profileNames.current = new Map(profiles.map((profile) => [
      profile.id, profile.server_label ? profile.server_label + " (" + (labels.get(profile.id) ?? profile.protocol.toUpperCase()) + ")" : profile.name,
    ]));
  }, [profiles, labels]);
  const [level, setLevel] = useState<
    "all" | "traffic" | "proxy" | "direct" | "byedpi" | "block" | "service" | "zapret" | Entry["level"]
  >("all");
  const gesture = useRef<{ y: number; height: number } | null>(null);
  const boundedHeight = (value: number) => fitLogHeight(value, maximum);
  function begin(e: PointerEvent<HTMLElement>) {
    if (e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    gesture.current = { y: e.clientY, height };
  }
  function move(e: PointerEvent<HTMLElement>) {
    const g = gesture.current;
    if (!g) return;
    const next = g.height + g.y - e.clientY;
    setHeight(boundedHeight(next));
  }
  function end() {
    gesture.current = null;
  }
  useLayoutEffect(() => {
    if (!docked) return;
    const parent = dock.current?.parentElement;
    if (!parent) return;
    // Keep the server scrollbar above the dock and the last settings field
    // reachable. Update before paint so the viewport and dock move together.
    parent.style.setProperty("--dock-overlap", `${Math.max(0, height - logStripHeight)}px`);
    return () => { parent.style.removeProperty("--dock-overlap"); };
  }, [height, docked]);
  useEffect(() => {
    if (!docked) return;
    const parent = dock.current?.parentElement;
    if (!parent) return;
    const resize = () => {
      const other = Array.from(parent.children).filter(
        (e) =>
          e !== dock.current &&
          !e.matches(
            ".profiles-page,.settings-page,.startup-status,.log-anchor",
          ),
      );
      const available = Math.max(
        logStripHeight,
        parent.clientHeight -
          other.reduce((n, e) => n + e.getBoundingClientRect().height, 0),
      );
      setMaximum(available);
      setBottom(
        parent.querySelector(".bottom-connection")?.getBoundingClientRect()
          .height ?? 0,
      );
      setHeight((h) => fitLogHeight(h, available));
    };
    const observer = new ResizeObserver(resize);
    observer.observe(parent);
    const observeSiblings = () => {
      for (const el of parent.children)
        if (
          el !== dock.current &&
          !el.matches(
            ".profiles-page,.settings-page,.startup-status,.log-anchor",
          )
        )
          observer.observe(el);
      resize();
    };
    // The connection bar is inserted after asynchronous library initialization.
    const children = new MutationObserver(observeSiblings);
    children.observe(parent, { childList: true });
    observeSiblings();
    return () => {
      observer.disconnect();
      children.disconnect();
    };
  }, [docked]);
  const list = useRef<HTMLDivElement>(null),
    last = useRef("");
  const pauseFollow = useCallback(() => {
    lastScroll.current = list.current?.scrollTop ?? 0;
    setFollow(mode => mode === "off" ? mode : "reading");
  }, []);
  // The engine queue and the status poll are independent. Drain the queue
  // before reporting a final state, even for a sub-second connection.
  const readEngine = useCallback(async () => {
    if (demoEnabled) return;
    const generation = reset.current;
    try {
      const events = await call<EngineEvent[]>("engine_events", { after: lastEngineEvent.current });
      journal.watch("engine_events", null);
      const fresh = events.filter((event) => event.id > lastEngineEvent.current);
      if (fresh.length) {
        lastEngineEvent.current = fresh[fresh.length - 1].id;
        if (generation === reset.current) journal.events(fresh);
      }
    } catch (e) {
      journal.watch("engine_events", "Журнал движка: " + errorText(e));
    }
  }, [journal]);
  useEffect(() => {
    if (demoEnabled) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      await readEngine();
      if (!disposed) timer = setTimeout(poll, 750);
    }
    void poll();
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [readEngine]);
  useEffect(() => {
    // Load the profile labels before consuming the first batch of routes.
    if (demoEnabled || !library) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      const generation = reset.current;
      try {
        if (clearing.current) return;
        const after = lastTrafficEvent.current;
        const events = await call<TrafficEvent[]>("traffic_events", { after });
        if (disposed || generation !== reset.current) return;
        journal.watch("traffic_events", null);
        const fresh = events.filter((event) => event.seq > after);
        if (fresh.length) {
          lastTrafficEvent.current = fresh[fresh.length - 1].seq;
          journal.traffic(fresh, profileNames.current);
        }
      } catch (e) {
        if (!disposed) journal.watch("traffic_events", "Журнал маршрутов: " + errorText(e));
      } finally {
        if (!disposed && runtime.session_active) timer = setTimeout(poll, 750);
      }
    }
    void poll();
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [journal, runtime.session_active, !!library]);
  async function clearLogs() {
    if (clearing.current) return;
    clearing.current = true;
    reset.current++;
    journal.clear();
    setFollow(mode => mode === "reading" ? "live" : mode);
    try {
      if (!demoEnabled) await call("clear_traffic_events");
    } catch (e) {
      journal.error(e);
    } finally {
      clearing.current = false;
    }
  }
  async function diagnose() {
    setChecking(true);
    try {
      if (demoEnabled)
        throw new Error("Для проверки требуется реальное VPN-подключение.");
      const generation = reset.current;
      const [report, streams] = await Promise.all([
        call<Diagnostics>("connection_diagnostics"),
        call<ActiveConnection[]>("active_connections")
          .then(youtubeStreams)
          .catch(() => "YouTube. Список активных видеопотоков недоступен"),
      ]);
      if (generation !== reset.current) return;
      append(
        `Проверка подключения. DNS по UDP: ${report.dns_udp ? "OK" : "ошибка"}, HTTPS: ${report.https ? "OK" : "ошибка"}`,
        report.dns_udp && report.https ? "info" : "error",
      );
      if (report.youtube) {
        const { page, thumbnails, redirector } = report.youtube;
        append(
          `YouTube через локальный прокси. Страница Shorts: ${youtubeCheck(page)}, обложки: ${youtubeCheck(thumbnails)}, видеосервер: ${youtubeCheck(redirector)}`,
          [page, thumbnails, redirector].every((code) => code === "ok") ? "info" : "warn",
        );
        append(streams);
      }
    } catch (e) {
      append(errorText(e), "error");
    } finally {
      setChecking(false);
    }
  }
  useEffect(() => {
    const key = [
      runtime.state,
      runtime.profile_id,
      runtime.error,
      runtime.switches,
    ].join("|");
    if (key === last.current) return;
    last.current = key;
    const state: Record<string, string> = {
      disconnected: "Отключено",
      connecting: "Подключение",
      switching: "Переключение",
      connected: "Подключено",
      failed: "Ошибка подключения",
    };
    const profile = profiles.find((p) => p.id === runtime.profile_id);
    const status = state[runtime.state] || runtime.state;
    const details = runtime.state === "connected" && runtime.mode === "vpn"
      ? runtime.profile_id === localServiceId ? "Без сервера" : "VPN устройства" : "";
    const message = [status, profile && (profileNames.current.get(profile.id) || profile.name), details, runtime.error && errorText(runtime.error)]
      .filter(Boolean).join(": ");
    const generation = reset.current;
    const publish = () => {
      if (key !== last.current || generation !== reset.current) return;
      journal.status(runtime.state, runtime.profile_id, message, runtime.error);
      if (runtime.state === "connected" && library?.settings.advanced?.network?.log_level === "none")
        journal.append("Запись адресов отключена. Измените уровень журнала в настройках движков.");
    };
    if (runtime.state === "connected" || runtime.error) void readEngine().then(publish);
    else publish();
  }, [journal, readEngine, runtime.state, runtime.profile_id, runtime.error, runtime.switches, runtime.mode, runtime.port, profiles]);
  useEffect(() => {
    const faults = new Map<string, string>();
    for (const target of runtime.route_targets ?? []) {
      if (target.state !== "failed") continue;
      const profile = profiles.find((p) => p.id === target.profile_id);
      const reason = errorText(target.error || "connection_refused");
      faults.set(target.profile_id || "", (profile?.name || "Назначенный выход") + ": " + reason);
    }
    journal.sync("route:", faults);
  }, [journal, runtime.route_targets, profiles]);
  const lastPanel = useRef(new Map<string, string>());
  useEffect(() => {
    const faults = new Map<string, string>();
    const used = new Map<string, string>();
    for (const sub of library?.subscriptions ?? []) {
      if (sub.mirror_count && sub.last_authority) {
        const previous = lastPanel.current.get(sub.id);
        used.set(sub.id, sub.last_authority);
        if (previous !== sub.last_authority && (previous || sub.using_mirror)) {
          const label = sub.using_mirror ? "Резервная панель" : "Основная панель";
          journal.append(label + " " + sub.last_authority + " для подписки «" + sub.name + "»");
        }
      }
      if (sub.error) faults.set(sub.id, "Подписка " + sub.name + ": " + errorText(sub.error));
      else if (sub.kind === "sbp" && sub.active === false && sub.refreshed_at > 0) {
        faults.set(sub.id, "Подписка «" + sub.name + "» отключена на сервере. После продления обновите подписку.");
      }
    }
    lastPanel.current = used;
    journal.sync("subscription:", faults);
  }, [journal, library?.subscriptions]);

  const showing = mobileOpen !== false && pane === "logs" && !collapsed;
  const [seen, setSeen] = useState(0);
  const latestError = entries.reduce((id, entry) => entry.level === "error" ? entry.id : id, 0);
  const unread = !showing && latestError > seen;
  useEffect(() => {
    if (showing && latestError > seen) setSeen(latestError);
  }, [showing, latestError, seen]);
  useLayoutEffect(() => {
    if (!showing || follow !== "live" || !list.current) return;
    list.current.scrollTop = list.current.scrollHeight;
    lastScroll.current = list.current.scrollTop;
  }, [showing, height, follow, entries, query, level]);
  // Reading history pauses following. Only a deliberate return to the
  // latest row resumes it, and an explicit "off" always wins.
  function trackLogScroll(box: HTMLDivElement) {
    if (!showing) return;
    const previous = lastScroll.current;
    lastScroll.current = box.scrollTop;
    const atEnd = box.scrollHeight - box.clientHeight - box.scrollTop <= 1;
    if (follow === "live" && !atEnd && box.scrollTop < previous) pauseFollow();
    if (follow === "reading" && atEnd && box.scrollTop > previous) setFollow("live");
  }
  const needle = query.trim().toLocaleLowerCase();
  const visible = entries.filter(
    (entry) =>
      (level === "all" || entry.level === level || entry.route === level ||
        (level === "proxy" && entry.route === "profile") ||
        (level === "traffic" && !!entry.route) ||
        (level === "zapret" && /\bZapret\b/i.test(entry.text)) ||
        (level === "service" && !entry.route)) &&
      `${entry.time} ${entry.level} ${entry.text}`
        .toLocaleLowerCase()
        .includes(needle),
  );
  async function copyLogs() {
    const text = visible
      .map((e) => `${e.time} ${e.level.toUpperCase()} ${e.text}`)
      .join("\n");
    try {
      if (isTauri()) await invoke("copy_text", { text });
      else await navigator.clipboard.writeText(text);
      setCopied(true);
    } catch (e) {
      append(errorText(e), "error");
    }
  }
  return (
    <>
      <div className="log-anchor" aria-hidden="true" />
      <section
        className={`connection-log log-docked ${pane === "connections" ? "connections-mode" : ""}${collapsed ? " log-compact log-strip" : ""}`}
        ref={dock}
        hidden={mobileOpen === false}
        aria-label="Логи подключения"
        style={docked ? { height, bottom } : undefined}
      >
        <div
          className="log-resize"
          role="separator"
          aria-label="Высота логов"
          aria-orientation="horizontal"
          aria-valuemin={36}
          aria-valuemax={Math.round(maximum)}
          aria-valuenow={Math.round(height)}
          tabIndex={0}
          onPointerDown={begin}
          onPointerMove={move}
          onPointerUp={end}
          onPointerCancel={end}
          onLostPointerCapture={end}
          onKeyDown={(e) => {
            if (e.key === "ArrowUp" || e.key === "ArrowDown") {
              e.preventDefault();
              setHeight((h) =>
                e.key === "ArrowUp" && h === logStripHeight
                  ? boundedHeight(logExpandedMinimum)
                  : boundedHeight(h + (e.key === "ArrowUp" ? 20 : -20)),
              );
            }
          }}
        />
        <div className="log-heading">
          <Terminal size={13} />
          <button
            className={`dock-tab ${pane === "logs" ? "active" : ""}`}
            data-unread={unread || undefined}
            aria-description={unread ? "Новые ошибки в логах" : undefined}
            onClick={() => setPane("logs")}
          >
            Логи
          </button>
          <button
            className={`dock-tab ${pane === "connections" ? "active" : ""}`}
            onClick={() => setPane("connections")}
          >
            Соединения
          </button>
          {pane === "connections" && !collapsed && (
            <input className="connections-search" type="search" aria-label="Фильтр соединений"
              placeholder="Приложение, адрес или правило"
              value={connectionQuery} onChange={(e) => setConnectionQuery(e.target.value)} />
          )}
          <div className="log-filters">
            <input
              type="search"
              aria-label="Фильтр логов"
              placeholder="Поиск в логах"
              aria-description="Адрес, сервер или правило. Запросы в обход SBP здесь не видны."
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            <ServerSelect
              aria-label="Уровень логов"
              value={level}
              onChange={(e) => setLevel(e.target.value as typeof level)}
            >
              <option value="all">Все события</option>
              <option value="traffic">Трафик</option>
              <option value="proxy">Через сервер</option>
              <option value="direct">Напрямую</option>
              {isAndroid && <option value="byedpi">ByeDPI</option>}
              <option value="block">Блокировки</option>
              <option value="service">Служебные</option>
              {!isAndroid && <option value="zapret">Zapret</option>}
              <option value="info">Информация</option>
              <option value="warn">Предупреждения</option>
              <option value="error">Ошибки</option>
            </ServerSelect>
          </div>
          <div className="follow-log">
            <ToggleSwitch
              aria-label="Автопрокрутка логов"
              checked={follow === "live"}
              onChange={(e) => setFollow(e.target.checked ? "live" : "off")}
            />
            <ListEnd className="follow-log-icon" size={14} aria-hidden="true" />
            <span>Автопрокрутка</span>
          </div>
          {pane === "logs" && mobileOpen !== false && <LogReportMenu
            connected={runtime.state === "connected"} checking={checking}
            onCheck={() => void diagnose()}
            onExport={async () => {
              try {
                if (demoEnabled)
                  throw new Error("Отчёт доступен в реальном клиенте.");
                if (await call<boolean>("export_diagnostics"))
                  append("Отчёт диагностики сохранён");
              } catch (e) {
                append(errorText(e), "error");
              }
            }}
          />}
          <button
            className="icon-button"
            aria-label="Скопировать логи"
            aria-description={copied ? "Скопировано" : "С учётом фильтра"}
            disabled={!visible.length}
            onClick={() => void copyLogs()}
          >
            {copied ? <Check size={13} /> : <Copy size={13} />}
          </button>
          <button
            className="icon-button"
            aria-label="Очистить логи"
            onClick={() => void clearLogs()}
          >
            <Trash2 size={13} />
          </button>
        </div>
        <div className="dock-content">
          <div className="dock-pane" hidden={pane !== "connections"}>
            <Connections
              query={connectionQuery}
              onClearFilter={() => setConnectionQuery("")}
              runtime={runtime}
              library={library}
              profileNames={profileNames}
              onSaved={onSaved}
              active={mobileOpen !== false && pane === "connections" && !collapsed}
            />
          </div>
          <div className="log-content" hidden={pane !== "logs"}>
            <TrafficBackdrop points={traffic} />
            <div className="log-lines" id="log-viewport" ref={list} role="log" aria-live="polite"
              onScroll={event => trackLogScroll(event.currentTarget)}>
              <JournalRows entries={visible} onInspect={pauseFollow}>
                <span className="muted log-empty">
                  {entries.length ? "Нет событий по фильтру" : "Событий пока нет"}
                  {(query || level !== "all") && (
                    <button type="button" className="clear-dock-filter"
                      onClick={() => { setQuery(""); setLevel("all"); }}>Сбросить фильтры</button>
                  )}
                </span>
              </JournalRows>
            </div>
            <OverlayScrollbar viewport={list} controls="log-viewport" label="Прокрутка логов" />
          </div>
        </div>
      </section>
    </>
  );
}
