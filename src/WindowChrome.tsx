import { useJournal, type EngineEvent, type Entry } from "./journal";
import { ToggleSwitch } from "./ToggleSwitch";
import { ServerSelect } from "./ServerSelect";
import { Connections } from "./ActiveConnections";
import { TrafficBackdrop, useTrafficHistory } from "./TrafficBackdrop";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type PointerEvent,
} from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow, ProgressBarStatus } from "@tauri-apps/api/window";
import {
  Minus,
  Square,
  Copy,
  X,
  Terminal,
  Trash2,
  Activity,
  Download,
  Check,
} from "lucide-react";
import {
  call,
  demoEnabled,
  errorText,
  type Library,
  type Profile,
  type Runtime,
} from "./api";

// The real client follows the native engine independently of the WebView.
// Only the development stand mirrors its simulated connection here.
export function useDemoTaskbar(runtime: Runtime) {
  useEffect(() => {
    if (!demoEnabled || !isTauri() || !/Windows/i.test(navigator.userAgent))
      return;
    const status =
      runtime.state === "connected" && runtime.session_active
        ? ProgressBarStatus.Normal
        : ["connecting", "switching"].includes(runtime.state)
          ? ProgressBarStatus.Indeterminate
          : runtime.state === "failed"
            ? ProgressBarStatus.Error
            : ProgressBarStatus.None;
    void getCurrentWindow()
      .setProgressBar({
        status,
        progress:
          status === ProgressBarStatus.Normal ||
          status === ProgressBarStatus.Error
            ? 100
            : undefined,
      })
      .catch(console.error);
  }, [runtime.state, runtime.session_active]);
}
export function WindowBar({
  navigation,
  onError,
}: {
  navigation: ReactNode;
  onError: (e: string) => void;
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
  return (
    <header className="window-bar" aria-label="Управление окном">
      {navigation}
      <div className="window-drag" data-tauri-drag-region />
      {desktop && (
        <>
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
            aria-label="Закрыть окно"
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
// A readable panel or a compact strip; no partial text rows while dragging.
const logStripHeight = 36;
const logExpandedMinimum = 112;
const logSnapThreshold = 96;
function fitLogHeight(value: number, maximum: number) {
  if (maximum < logExpandedMinimum || value < logSnapThreshold)
    return logStripHeight;
  return Math.max(logExpandedMinimum, Math.min(value, maximum));
}
export function ConnectionLog({
  runtime,
  profiles,
  library,
  onSaved,
}: {
  library?: Library | null;
  onSaved?: (lib: Library) => void;
  runtime: Runtime;
  profiles: Profile[];
}) {
  const [pane, setPane] = useState("logs");
  const dock = useRef<HTMLElement>(null);
  const [maximum, setMaximum] = useState(window.innerHeight - 100);
  const [bottom, setBottom] = useState(0);
  const traffic = useTrafficHistory(runtime);
  const journal = useJournal();
  const entries = useSyncExternalStore(journal.subscribe, journal.snapshot);
  const append = journal.append;
  const [follow, setFollow] = useState(true);
  const [height, setHeight] = useState(155);
  const [query, setQuery] = useState("");
  const [checking, setChecking] = useState(false);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  const lastEngineEvent = useRef(0);
  const [level, setLevel] = useState<"all" | Entry["level"]>("all");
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
    const parent = dock.current?.parentElement;
    if (!parent) return;
    // Keep the server scrollbar above the dock and the last settings field
    // reachable. Update before paint so the viewport and dock move together.
    parent.style.setProperty("--dock-overlap", `${Math.max(0, height - logStripHeight)}px`);
    return () => { parent.style.removeProperty("--dock-overlap"); };
  }, [height]);
  useEffect(() => {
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
        36,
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
  }, []);
  const list = useRef<HTMLDivElement>(null),
    last = useRef("");
  useEffect(() => {
    if (demoEnabled) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const after = lastEngineEvent.current;
        const events = await call<EngineEvent[]>("engine_events", { after });
        if (disposed) return;
        journal.watch("engine_events", null);
        const fresh = events.filter((event) => event.id > after);
        if (fresh.length) {
          lastEngineEvent.current = fresh[fresh.length - 1].id;
          journal.events(fresh);
        }
      } catch (e) {
        if (!disposed) journal.watch("engine_events", "Журнал движка: " + errorText(e));
      }
      if (!disposed) timer = setTimeout(poll, 750);
    }
    void poll();
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, []);
  async function diagnose() {
    setChecking(true);
    try {
      if (demoEnabled)
        throw new Error("Для проверки требуется реальное VPN-подключение.");
      const report = await call<{ dns_udp: boolean; https: boolean }>(
        "connection_diagnostics",
      );
      append(
        `Проверка подключения. DNS/UDP: ${report.dns_udp ? "OK" : "ошибка"}, HTTPS: ${report.https ? "OK" : "ошибка"}`,
        report.dns_udp && report.https ? "info" : "error",
      );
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
    const details = runtime.state === "connected"
      ? runtime.mode === "vpn" ? "VPN устройства" : runtime.port ? "Прокси 127.0.0.1:" + runtime.port : "Прокси"
      : "";
    const message = [status, profile?.name, details, runtime.error && errorText(runtime.error)]
      .filter(Boolean).join(": ");
    journal.status(runtime.state, runtime.profile_id, message, runtime.error);
  }, [journal, runtime.state, runtime.profile_id, runtime.error, runtime.switches, runtime.mode, runtime.port, profiles]);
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
  useEffect(() => {
    const faults = new Map<string, string>();
    for (const sub of library?.subscriptions ?? []) {
      if (sub.error) faults.set(sub.id, "Подписка " + sub.name + ": " + errorText(sub.error));
    }
    journal.sync("subscription:", faults);
  }, [journal, library?.subscriptions]);

  const showing = pane === "logs" && height !== logStripHeight;
  const [seen, setSeen] = useState(0);
  const latestError = entries.reduce((id, entry) => entry.level === "error" ? entry.id : id, 0);
  const unread = !showing && latestError > seen;
  useEffect(() => {
    if (showing && latestError > seen) setSeen(latestError);
  }, [showing, latestError, seen]);
  useEffect(() => {
    if (showing && follow && list.current)
      list.current.scrollTop = list.current.scrollHeight;
  }, [showing, height, follow, entries, query, level]);
  const needle = query.trim().toLocaleLowerCase();
  const visible = entries.filter(
    (entry) =>
      (level === "all" || entry.level === level) &&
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
        className={`connection-log log-docked ${pane === "connections" ? "connections-mode" : ""}${height === logStripHeight ? " log-compact log-strip" : ""}`}
        ref={dock}
        aria-label="Логи подключения"
        style={{ height, bottom }}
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
            title={unread ? "Новые ошибки в логах" : undefined}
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
          <div className="log-filters">
            <input
              type="search"
              aria-label="Фильтр логов"
              placeholder="Поиск в логах"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            <ServerSelect
              aria-label="Уровень логов"
              value={level}
              onChange={(e) => setLevel(e.target.value as typeof level)}
            >
              <option value="all">Все уровни</option>
              <option value="info">INFO</option>
              <option value="warn">WARN</option>
              <option value="error">ERROR</option>
            </ServerSelect>
          </div>
          <label>
            <ToggleSwitch
              title="Автопрокрутка логов"
              checked={follow}
              onChange={(e) => setFollow(e.target.checked)}
            />
            Автопрокрутка
          </label>
          <button
            className="icon-button"
            title="Проверить DNS и HTTPS через подключение"
            aria-label="Диагностика подключения"
            disabled={checking || runtime.state !== "connected"}
            onClick={() => void diagnose()}
          >
            <Activity size={13} />
          </button>
          <button
            className="icon-button"
            title="Сохранить отчёт без адресов и учётных данных"
            aria-label="Экспорт диагностики"
            onClick={() =>
              void (async () => {
                try {
                  if (demoEnabled)
                    throw new Error("Отчёт доступен в реальном клиенте.");
                  if (await call<boolean>("export_diagnostics"))
                    append("Отчёт диагностики сохранён");
                } catch (e) {
                  append(errorText(e), "error");
                }
              })()
            }
          >
            <Download size={13} />
          </button>
          <button
            className="icon-button"
            aria-label="Скопировать логи"
            title={copied ? "Скопировано" : "Скопировать логи с учётом фильтра"}
            disabled={!visible.length}
            onClick={() => void copyLogs()}
          >
            {copied ? <Check size={13} /> : <Copy size={13} />}
          </button>
          <button
            className="icon-button"
            aria-label="Очистить логи"
            onClick={journal.clear}
          >
            <Trash2 size={13} />
          </button>
        </div>
        <div className="dock-content">
          <div className="dock-pane" hidden={pane !== "connections"}>
            <Connections
              runtime={runtime}
              library={library}
              onSaved={onSaved}
              active={pane === "connections" && height !== logStripHeight}
            />
          </div>
          <div className="log-content" hidden={pane !== "logs"}>
            <TrafficBackdrop points={traffic} />
            <div className="log-lines" ref={list} role="log" aria-live="polite">
              {visible.map((entry) => (
                <div key={entry.id} className={entry.level}>
                  <time>{entry.time}</time>
                  <span>{entry.level.toUpperCase()}</span>
                  <span>{entry.text}</span>
                </div>
              ))}
              {!visible.length && (
                <span className="muted">
                  {entries.length
                    ? "Нет событий по фильтру"
                    : "Событий пока нет"}
                </span>
              )}
            </div>
          </div>
        </div>
      </section>
    </>
  );
}
