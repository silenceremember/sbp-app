import { useJournal, type TrafficEvent } from "./journal";
import { useEffect, useRef, useState } from "react";
import { Plus, X } from "lucide-react";
import {
  call,
  demoEnabled,
  errorText,
  defaultAdvanced,
  type ActiveConnection,
  type Library,
  type RouteRule,
  type Runtime,
} from "./api";
import { RuleEditor, newRule } from "./RoutingRules";

export function Connections({
  runtime,
  library,
  onSaved,
  profileNames,
  active = true,
}: {
  profileNames: { current: Map<string, string> };
  active?: boolean;
  runtime: Runtime;
  library?: Library | null;
  onSaved?: (lib: Library) => void;
}) {
  const journal = useJournal();
  const [rows, setRows] = useState<ActiveConnection[]>([]),
    [query, setQuery] = useState(""),
    [draft, setDraft] = useState<RouteRule | null>(null);
  // Windows TUN has its own controller, outside the local proxy observer.
  // Keep only new active IDs from the latest snapshot. Never store full process paths.
  const seen = useRef(new Set<string>());
  const trackTun = runtime.session_active && runtime.mode === "vpn" &&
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
              const route = row.action === "proxy" || row.action === "direct" ||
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
    rule.name = r.host || r.process.split(/[\\/]/).pop() || r.ip;
    rule.conditions = [];
    if (r.process)
      rule.conditions.push({
        kind: "process_path",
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
  const filtered = rows.filter((r) =>
    `${r.process} ${r.host} ${r.ip} ${r.port} ${r.rule}`
      .toLowerCase()
      .includes(query.toLowerCase()),
  );
  return (
    <div className="connections-pane">
      <div className="connections-toolbar">
        <input
          type="search"
          aria-label="Фильтр соединений"
          placeholder="Приложение, адрес или правило…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      </div>
      <div className="connections-scroll">
        <table className="policy-table connection-table">
          <thead>
            <tr>
              <th>Приложение</th>
              <th>Адрес</th>
              <th>Сеть</th>
              <th>Правило / выход</th>
              <th>↓ / ↑</th>
              <th />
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
                <td title={r.process}>
                  {r.process.split(/[\\/]/).pop() || "Не определено"}
                </td>
                <td>
                  {r.host || r.ip}:{r.port}
                </td>
                <td>{r.network.toUpperCase()}</td>
                <td title={r.rule}>
                  {r.rule}
                  {r.target &&
                    ` → ${library?.profiles.find((p) => p.id === r.target)?.name || r.target}`}
                </td>
                <td>
                  {Math.round(r.download / 1024)} /{" "}
                  {Math.round(r.upload / 1024)} КиБ
                </td>
                <td className="rule-actions">
                  <button
                    className="icon-button"
                    aria-label={`Создать исключение ${r.id}`}
                    disabled={!library}
                    onClick={() => createException(r)}
                  >
                    <Plus size={13} />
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
        </table>
        {!filtered.length && (
          <p className="muted">
            {demoEnabled
              ? "Соединения появятся при работе реального VPN."
              : runtime.session_active
                ? "Нет активных соединений по фильтру"
                : "Подключите VPN, чтобы видеть соединения."}
          </p>
        )}
      </div>
      {draft && library && (
        <RuleEditor
          initial={draft}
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
