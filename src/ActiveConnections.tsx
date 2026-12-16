import { useJournal, type TrafficEvent } from "./journal";
import { useEffect, useRef, useState } from "react";
import { ArrowDown, ArrowUp, Ban, CornerUpRight, ListFilterPlus, Network, Server, X } from "lucide-react";
import {
  call,
  demoEnabled,
  isAndroid,
  errorText,
  defaultAdvanced,
  type ActiveConnection,
  type Library,
  type RouteRule,
  type Runtime,
} from "./api";
import { RuleEditor, newRule } from "./RoutingRules";
import { OverlayScrollbar } from "./OverlayScrollbar";
import { useColumnResize } from "./ColumnResize";
import { formatBytes } from "./trafficSize";
import { connectionEndpoint, FlowAddress } from "./FlowAddress";

const flowColumns = ["Приложение", "Адрес", "Сеть", "Маршрут", "Трафик", ""] as const;

export function Connections({
  query,
  onClearFilter,
  runtime,
  library,
  onSaved,
  profileNames,
  active = true,
}: {
  query: string;
  onClearFilter: () => void;
  profileNames: { current: Map<string, string> };
  active?: boolean;
  runtime: Runtime;
  library?: Library | null;
  onSaved?: (lib: Library) => void;
}) {
  const journal = useJournal();
  const viewport = useRef<HTMLDivElement>(null);
  const columns = useColumnResize("connections");
  const [rows, setRows] = useState<ActiveConnection[]>([]),
    [draft, setDraft] = useState<RouteRule | null>(null);
  // Windows TUN has its own controller, outside the local proxy observer.
  // Keep only new active IDs from the latest snapshot. Never store full process paths.
  const seen = useRef(new Set<string>());
  // Android routes VPN flows through the monitored local proxy. Reading the
  // same flows from both sources would duplicate traffic in the journal.
  const trackTun = !isAndroid && runtime.session_active && runtime.mode === "vpn" &&
    runtime.state === "connected" && library?.settings.advanced?.network?.log_level !== "none";
  useEffect(() => {
    if (!trackTun) seen.current.clear();
    if (!active && !trackTun) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const next = demoEnabled
          ? []
          : await call<ActiveConnection[]>("active_connections");
        if (!stopped) {
          if (active) setRows(next);
          if (trackTun) {
            const now = Date.now();
            const events: TrafficEvent[] = [];
            for (const row of next) {
              if (!row.id || seen.current.has(row.id)) continue;
              const route = row.action === "proxy" || row.action === "direct" || row.action === "byedpi" ||
                row.action === "profile" || row.action === "block" ? row.action : "unknown";
              events.push({
                seq: 0, at_ms: now, protocol: row.network.toUpperCase(),
                host: row.host || row.ip, port: row.port, route, rule: row.rule,
                target: route === "proxy" ? runtime.profile_id || "" : row.target,
                state: row.download > 0 ? "connected" : "routed", reason: "",
              });
            }
            seen.current = new Set(next.map((row) => row.id));
            journal.traffic(events, profileNames.current);
          }
          journal.watch("connections", null);
        }
      } catch (e) {
        if (!stopped) journal.watch("connections", "Соединения: " + errorText(e));
      } finally {
        if (!stopped) timer = setTimeout(poll, 1000);
      }
    }
    void poll();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [runtime.session_active, active, trackTun, runtime.profile_id, journal]);
  function createException(r: ActiveConnection) {
    const rule = newRule();
    rule.name = r.host || (isAndroid ? r.ip : r.process.split(/[\\/]/).pop() || r.ip);
    rule.conditions = [];
    if (!isAndroid && r.process)
      rule.conditions.push({
        kind: /[\\/]/.test(r.process) ? "process_path" : "process_name",
        values: [r.process],
      });
    if (r.host)
      rule.conditions.push({
        kind: "domain",
        values: [r.host],
      });
    else if (r.ip)
      rule.conditions.push({
        kind: "ip_cidr",
        values: [r.ip],
      });
    else if (isAndroid)
      rule.conditions.push({ kind: "domain", values: [] });
    if (r.port)
      rule.conditions.push({
        kind: "port",
        values: [String(r.port)],
      });
    if (r.network)
      rule.conditions.push({
        kind: "network",
        values: [r.network],
      });
    if (!rule.conditions.length)
      rule.conditions = [{ kind: "domain", values: [] }];
    setDraft(rule);
  }
  const path = (r: ActiveConnection) => {
    if (r.action === "direct") return "Напрямую";
    if (r.action === "block") return "Блокировка";
    if (r.action === "byedpi") return "ByeDPI";
    if (r.action !== "profile" && r.action !== "proxy") return "Не определено";
    const target = r.action === "profile" ? r.target : runtime.profile_id;
    return (target && profileNames.current.get(target)) || "Через сервер";
  };
  const needle = query.trim().toLowerCase();
  const filtered = rows.filter((r) => !needle ||
    [r.process, connectionEndpoint(r), r.ip, r.network, r.rule, path(r)].join(" ").toLowerCase().includes(needle));
  const empty = !filtered.length && (
    <p className="muted flow-empty">
      <Network aria-hidden="true" size={15} />
      {needle ? <>
        Нет совпадений
        <button className="clear-dock-filter" type="button" onClick={onClearFilter}>Сбросить фильтр</button>
      </> : runtime.session_active
          ? "Активных соединений пока нет"
          : "Подключите профиль, чтобы видеть соединения."}
    </p>
  );
  return (
    <div className="connections-pane">
      <div className="connections-scroll" id="connections-viewport" ref={viewport}>
        <table className="policy-table connection-table">
          <thead>
            <tr ref={columns.ref}>
              {flowColumns.map((column, i) => <th key={column} aria-label={column || undefined}>
                {column}{i < flowColumns.length - 2 && columns.handle(i, column)}
              </th>)}
            </tr>
          </thead>
          <tbody>
            {filtered.map((r) => (
              <tr
                key={r.id}
                onContextMenu={(e) => {
                  e.preventDefault();
                  if (library) createException(r);
                }}
              >
                <td aria-label={r.process || undefined}>
                  {r.process.split(/[\\/]/).pop() || "Не определено"}
                </td>
                <td><FlowAddress endpoint={connectionEndpoint(r)} /></td>
                <td>{r.network.toUpperCase()}</td>
                <td data-route={r.action}>
                  <div className="flow-route">
                    {r.action === "block" ? <Ban size={13} /> : r.action === "direct" ? <CornerUpRight size={13} /> : <Server size={13} />}
                    <span>{path(r)}</span>
                    {r.rule && r.rule !== "По умолчанию" && <small className="flow-rule">{r.rule}</small>}
                  </div>
                </td>
                <td>
                  <div className="flow-bytes">
                    <span><ArrowDown aria-label="Получено" size={12}/>{formatBytes(r.download)}</span>
                    <span><ArrowUp aria-label="Отправлено" size={12}/>{formatBytes(r.upload)}</span>
                  </div>
                </td>
                <td className="rule-actions">
                  <button
                    className="icon-button"
                    aria-label={`Создать исключение ${r.id}`}
                    disabled={!library}
                    onClick={() => createException(r)}
                  >
                    <ListFilterPlus size={15} />
                  </button>
                  <button
                    className="icon-button"
                    aria-label={`Закрыть соединение ${r.id}`}
                    onClick={() =>
                      void call("close_active_connection", { id: r.id }).catch(
                        journal.error,
                      )
                    }
                  >
                    <X size={13} />
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
          <tfoot aria-hidden={filtered.length > 0}>
            <tr>{empty ? <td colSpan={flowColumns.length}>{empty}</td> :
              flowColumns.map(column => <td key={column} />)}</tr>
          </tfoot>
        </table>
      </div>
      <OverlayScrollbar viewport={viewport} controls="connections-viewport" label="Прокрутка соединений" />
      {draft && library && (
        <RuleEditor
          initial={draft}
          fromConnection={isAndroid}
          profiles={library.profiles}
          onClose={() => setDraft(null)}
          saveLabel={
            runtime.session_active ? "Сохранить и переподключить" : "Сохранить"
          }
          onSave={async (rule) => {
            const settings = {
              ...library.settings,
              advanced: {
                ...defaultAdvanced,
                ...library.settings.advanced,
                routing_mode: "rules",
                default_route:
                  library.settings.advanced?.routing_mode === "direct"
                    ? "direct"
                    : library.settings.advanced?.routing_mode === "global"
                      ? "proxy"
                      : library.settings.advanced?.default_route || "proxy",
                rules: [rule, ...(library.settings.advanced?.rules || [])],
              },
            };
            const next = await call<Library>("save_settings", { settings });
            onSaved?.(next);
            if (runtime.session_active && runtime.profile_id)
              await call("connect_profile", { id: runtime.profile_id });
          }}
        />
      )}
    </div>
  );
}
