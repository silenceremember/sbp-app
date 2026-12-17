import { ToggleSwitch } from "./ToggleSwitch";
import { ScrollPane } from "./OverlayScrollbar";
import { useJournal } from "./journal";
import { useDialogFocus } from "./useDialogFocus";
import { SettingLabel } from "./SettingHint";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  FolderOpen,
  Route,
  Ban,
  ShieldCheck,
  Cable,
  Waypoints,
  Plus,
  Pencil,
  Trash2,
  Copy,
  GripVertical,
  Info,
  Monitor,
  Undo2,
  X,
} from "lucide-react";
import { ServerSelect } from "./ServerSelect";
import {
  call,
  isAndroid,
  type Profile,
  type RouteRule,
  type RouteCondition,
} from "./api";

export const ruleKinds: Record<string, string> = {
  process_name: "Приложение по имени",
  process_path: "Полный путь приложения",
  domain: "Домен или маска",
  domain_suffix: "Домен и поддомены",
  ip_cidr: "IP-адрес или подсеть",
  port: "Порт или диапазон",
  network: "TCP или UDP",
  geosite: "GeoSite",
  geoip: "GeoIP",
  domain_keyword: "Домен содержит",
  domain_regex: "Домен по регулярному выражению",
};
export const ruleConditions = (r: RouteRule): RouteCondition[] =>
  r.conditions?.length
    ? r.conditions
    : [{ kind: r.kind || "domain_suffix", values: r.value ? [r.value] : [] }];
const windowsCondition = (kind: string) => kind === "process_name" || kind === "process_path";
const availableKinds = Object.entries(ruleKinds).filter(([id]) => !isAndroid || !windowsCondition(id));
// HEV forwards Android traffic without Windows process metadata. The runtime skips
// the whole rule. Dropping only its process condition would broaden the match.
const unsupportedOnPhone = (rule: RouteRule) =>
  isAndroid && ruleConditions(rule).some(condition => windowsCondition(condition.kind));
function routeId() {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  return Array.from(bytes, (b,i) => ([4,6,8,10].includes(i) ? "-" : "") + b.toString(16).padStart(2,"0")).join("");
}
export const newRule = (): RouteRule => ({
  id: routeId(),
  name: "",
  kind: "",
  value: "",
  action: "direct",
  target: "",
  conditions: [{ kind: "domain_suffix", values: [] }],
});
const examples: Record<string, string> = {
  process_name: "browser.exe; app*.exe",
  process_path: "C:\\Apps\\browser.exe",
  port: "443; 8000-8100",
  domain: "*.example.org",
  domain_suffix: "example.org",
  ip_cidr: "192.0.2.0/24",
  geosite: "category-ads-all",
  geoip: "ru",
  domain_keyword: "example",
  domain_regex: "^www\\.example\\.org$",
  network: "tcp; udp",
};
export function RuleEditor({
  initial,
  profiles,
  onSave,
  onClose,
  saveLabel = "Готово",
  fromConnection = false,
}: {
  initial: RouteRule;
  profiles: Profile[];
  onSave: (r: RouteRule) => void | Promise<void>;
  onClose: () => void;
  saveLabel?: string;
  fromConnection?: boolean;
}) {
  const targets = useMemo(() => {
    const names = new Map<string, number>();
    const labels = new Map<string, number>();
    for (const {name} of profiles) names.set(name, (names.get(name) || 0) + 1);
    return profiles.map(({id, name, protocol, transport}) => {
      const kind = protocol === "amneziawg" ? "AWG"
        : protocol === "vless" && transport?.toLowerCase() === "xhttp" ? "XHTTP"
        : protocol.replace(/^bypass-/, "").toUpperCase();
      const label = names.get(name) === 1 || name.toUpperCase().includes(kind)
        ? name : `${name} (${kind})`;
      const index = (labels.get(label) || 0) + 1;
      labels.set(label, index);
      return {id, label: index > 1 ? `${label} ${index}` : label};
    });
  }, [profiles]);
  const [draft, set] = useState<RouteRule>({
    ...initial,
    id: initial.id || routeId(),
    conditions: ruleConditions(initial),
  });
  const journal = useJournal();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [scopeConfirmed, setScopeConfirmed] = useState(false);
  const confirmScope = isAndroid && fromConnection;
  const readOnly = unsupportedOnPhone(initial);
  const missingCondition = draft.conditions!.findIndex(c => !c.values.some(v => v.trim()));
  const needsTarget = draft.action === "profile" && !profiles.some(p => p.id === draft.target);
  const guidance = missingCondition >= 0
    ? draft.conditions!.length === 1 ? "Введите значение условия" : `Заполните условие ${missingCondition + 1}`
    : needsTarget ? profiles.length ? "Укажите сервер для этого правила" : "Сначала добавьте профиль"
    : "";
  const cannotSave = busy || readOnly || (confirmScope && !scopeConfirmed) || !!guidance;
  const dialogRef = useDialogFocus(true, () => {
    if (!busy) onClose();
  });
  function update(index: number, patch: Partial<RouteCondition>) {
    set({
      ...draft,
      conditions: draft.conditions!.map((c, i) =>
        i === index ? { ...c, ...patch } : c,
      ),
    });
  }
  return createPortal(
    <div className="modal-backdrop">
      <section
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="Правило маршрутизации"
        className="modal profile-editor rule-editor ui-compact-form"
      >
        <header>
          <h2><Route size={16} aria-hidden="true" /> Правило маршрутизации</h2>
          <button
            type="button"
            className="icon-button"
            onClick={onClose}
            aria-label="Закрыть правило"
            disabled={busy}
          >
            <X size={16} />
          </button>
        </header>
        {readOnly ? (
          <ScrollPane className="editor-scroll android-rule-preview" label="Прокрутка условий правила">
            {initial.name && <strong>{initial.name}</strong>}
            <p className="android-rule-note">
              <Monitor size={16} aria-hidden="true" />
              Правило действует только в Windows. Android пропускает его целиком. Выбрать приложения для VPN можно на вкладке «Приложения» в разделе «Сервисы».
            </p>
            <dl>
              {ruleConditions(initial).map((c, i) => (
                <div key={i}>
                  <dt>{ruleKinds[c.kind] || c.kind}</dt>
                  <dd>{c.negate ? "кроме " : ""}{c.values.join(", ")}</dd>
                </div>
              ))}
              <div>
                <dt>Маршрут</dt>
                <dd>{initial.action === "profile"
                  ? targets.find(p => p.id === initial.target)?.label || "Сервер не найден"
                  : {direct: "Напрямую", block: "Блокировать", proxy: "Выбранный профиль"}[initial.action]}</dd>
              </div>
            </dl>
          </ScrollPane>
        ) : (
        <form
          aria-busy={busy}
          onChange={() => setFailed(false)}
          onSubmit={(e) => {
            e.preventDefault();
            if (cannotSave) return;
            setFailed(false);
            setBusy(true);
            Promise.resolve()
              .then(() =>
                onSave({
                  ...draft,
                  kind: "",
                  value: "",
                  conditions: draft.conditions!.map((c) => ({
                    ...c,
                    values: c.values.map((v) => v.trim()).filter(Boolean),
                  })),
                }),
              )
              .then(onClose)
              .catch((error) => {
                setFailed(true);
                journal.error(error);
              })
              .finally(() => setBusy(false));
          }}
        >
          <ScrollPane className="editor-scroll" label="Прокрутка параметров правила" inert={busy}>
            <label>
              Название
              <input
                aria-label="Название правила"
                placeholder="Необязательно"
                value={draft.name || ""}
                maxLength={160}
                onChange={(e) => set({ ...draft, name: e.target.value })}
              />
            </label>
            <SettingLabel hint={isAndroid
              ? "Все условия должны совпасть. Значения одного условия разделяйте точкой с запятой. Достаточно одного из них. Приложения выбирайте в разделе «Сервисы»."
              : "Все условия должны совпасть. Значения одного условия разделяйте точкой с запятой. Достаточно одного из них. Для правил по приложениям включите «VPN устройства»."}>
              Условия
            </SettingLabel>
            {draft.conditions!.map((c, i) => (
              <div className="compound-condition" key={i}>
                <ServerSelect
                  aria-label={`Условие ${i + 1}`}
                  value={c.kind}
                  onChange={(e) => update(i, { kind: e.target.value })}
                >
                  {availableKinds.map(([id, name]) => (
                    <option key={id} value={id}>
                      {name}
                    </option>
                  ))}
                </ServerSelect>
                <input
                  required
                  aria-label={`Значения условия ${i + 1}`}
                  value={c.values.join(";")}
                  onChange={(e) =>
                    update(i, { values: e.target.value.split(";") })
                  }
                  placeholder={examples[c.kind]}
                  autoComplete="off"
                  spellCheck={false}
                />
                {!isAndroid && c.kind.startsWith("process") ? (
                  <button
                    type="button"
                    className="icon-button"
                    aria-label={`Выбрать приложение ${i + 1}`}
                    onClick={() =>
                      void call<string | null>("pick_route_application")
                        .then((path) => {
                          if (path)
                            update(i, {
                              values: [
                                ...c.values.filter(Boolean),
                                c.kind === "process_name"
                                  ? path.split(/[\\/]/).pop()!
                                  : path,
                              ],
                            });
                        })
                        .catch(journal.error)
                    }
                  >
                    <FolderOpen size={14} />
                  </button>
                ) : (
                  <span />
                )}
                <div className="rule-negate">
                  <ToggleSwitch
                    aria-label="Кроме"
                    checked={!!c.negate}
                    onChange={(e) => update(i, { negate: e.target.checked })}
                  />
                  Кроме
                </div>
                <button
                  type="button"
                  className="icon-button"
                  aria-label={`Удалить условие ${i + 1}`}
                  disabled={draft.conditions!.length === 1}
                  onClick={() =>
                    set({
                      ...draft,
                      conditions: draft.conditions!.filter((_, n) => n !== i),
                    })
                  }
                >
                  <Trash2 size={14} />
                </button>
              </div>
            ))}
            <button
              type="button"
              className="button secondary"
              disabled={draft.conditions!.length >= 12}
              onClick={() =>
                set({
                  ...draft,
                  conditions: [
                    ...draft.conditions!,
                    { kind: "port", values: [] },
                  ],
                })
              }
            >
              <Plus size={14} />
              Условие
            </button>
            <div className="setting-row rule-output control-field">
              Действие
              <ServerSelect
                aria-label="Действие правила"
                value={draft.action}
                onChange={(e) => set({ ...draft, action: e.target.value })}
              >
                <option value="proxy">Выбранный профиль</option>
                <option value="direct">Напрямую</option>
                <option value="block">Блокировать</option>
                <option value="profile">Другой сервер или цепочка</option>
              </ServerSelect>
            </div>
            {draft.action === "profile" && (
              <div className="setting-row rule-output control-field">
                <SettingLabel hint="Выход запускается отдельно. При его отказе соединение не переходит напрямую.">
                  Выход
                </SettingLabel>
                <ServerSelect
                  aria-label="Выход правила"
                  required
                  value={draft.target || ""}
                  onChange={(e) => set({ ...draft, target: e.target.value })}
                >
                  <option value="" disabled hidden>
                    Выберите профиль
                  </option>
                  {targets.map(({id, label}) => (
                    <option key={id} value={id}>{label}</option>
                  ))}
                </ServerSelect>
              </div>
            )}

            {confirmScope && (
              <div className="android-rule-scope">
                <p className="android-rule-note">
                  <Info size={16} aria-hidden="true" />
                  Android не передаёт имя процесса. Исключение затронет все приложения с подходящим трафиком. Выбор приложений доступен в разделе «Сервисы».
                </p>
                <div className="scope-control">
                  <span>Применить ко всем приложениям</span>
                  <ToggleSwitch aria-label="Применить ко всем приложениям" checked={scopeConfirmed} onChange={event => setScopeConfirmed(event.target.checked)} />
                </div>
              </div>
            )}
          </ScrollPane>
          <div className="modal-actions">
            {(failed || guidance) && (
              <small role={failed ? "alert" : "status"} className="rule-guidance">
                {failed ? "Не удалось сохранить правило. Подробности в логах." : guidance}
              </small>
            )}
            <button
              type="button"
              className="button secondary"
              disabled={busy}
              onClick={onClose}
            >
              Отмена
            </button>
            <button className="button primary" disabled={cannotSave}>
              {saveLabel}
            </button>
          </div>
        </form>
        )}
      </section>
    </div>,
    document.querySelector(".app") || document.body,
  );
}
export function RoutingRules({
  rules,
  profiles,
  onChange,
  heading,
  presets,
}: {
  rules: RouteRule[];
  profiles: Profile[];
  onChange: (rules: RouteRule[]) => void;
  heading?: ReactNode;
  presets: (apply: (next: RouteRule[]) => void) => ReactNode;
}) {
  const [editing, setEditing] = useState<{
    index: number;
    rule: RouteRule;
  } | null>(null);
  const [drag, setDrag] = useState<number | null>(null);
  const [query, setQuery] = useState("");
  const [undo, setUndo] = useState<{ before: RouteRule[]; after: RouteRule[]; message: string } | null>(null);
  // A settings refresh can replace the array without changing any of its rules.
  const canUndo = useMemo(() => !!undo && (undo.after === rules ||
    JSON.stringify(undo.after) === JSON.stringify(rules)), [rules, undo]);
  useEffect(() => {
    if (undo && !canUndo) setUndo(null);
  }, [undo, canUndo]);
  const visibleRules = rules
    .map((r, i) => ({ r, i }))
    .filter(({ r }) =>
      [r.name, r.action === "profile" ? profiles.find(p => p.id === r.target)?.name
        : {direct: "Напрямую", block: "Блокировать", proxy: "Выбранный профиль"}[r.action],
        ...ruleConditions(r).flatMap(c => [ruleKinds[c.kind], ...c.values])]
        .join(" ").toLowerCase().includes(query.trim().toLowerCase()),
    );
  return (
    <div className="routing-rules">
      {heading && <div className="routing-heading">{heading}</div>}
      <div className="toolbar routing-tools">
        <input
          type="search"
          aria-label="Поиск правил"
          placeholder="Найти правило"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        {presets((after) => {
          setQuery("");
          setUndo({ before: rules, after, message: after.length ? "Шаблон применён" : "Правила очищены" });
          onChange(after);
        })}
        <button
          type="button"
          className="button secondary"
          onClick={() => setEditing({ index: rules.length, rule: newRule() })}
        >
          <Plus size={14} />
          Правило
        </button>
      </div>
      {undo && canUndo && (
        <div className="rule-undo" role="status">
          {undo.message}
          <button type="button" className="button secondary" onClick={() => {
            onChange(undo.before);
            setUndo(null);
          }}>
            <Undo2 size={14} aria-hidden="true" />
            Вернуть
          </button>
          <button type="button" className="icon-button" onClick={() => setUndo(null)}
            aria-label="Скрыть сообщение">
            <X size={14} aria-hidden="true" />
          </button>
        </div>
      )}
      <div className="policy-table-wrap">
        <table className="policy-table routing-table">
          <colgroup>
            <col className="rule-handle-column" />
            <col className="rule-enabled-column" />
            <col />
            <col className="rule-target-column" />
            <col className="rule-actions-column" />
          </colgroup>
          <thead>
            <tr>
              <th aria-label="Порядок" />
              <th aria-label="Активность" />
              <th>Условия</th>
              <th>Выход</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {!visibleRules.length && (
              <tr>
                <td className="rules-empty" colSpan={5}>
                  {query ? (
                    <div className="editor-search-empty">
                      <span>Правила не найдены</span>
                      <button type="button" className="button secondary" onClick={() => setQuery("")}>Сбросить поиск</button>
                    </div>
                  ) : "Добавьте правило или выберите готовый шаблон"}
                </td>
              </tr>
            )}
            {visibleRules.map(({ r, i }) => (
              <tr
                key={r.id || i}
                className={r.disabled ? "muted" : ""}
                onDragOver={(e) => {
                  if (drag !== null) e.preventDefault();
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  if (drag === null) return;
                  const next = [...rules];
                  const [moved] = next.splice(drag, 1);
                  next.splice(i, 0, moved);
                  onChange(next);
                  setDrag(null);
                }}
              >
                <td>
                  <button
                    type="button"
                    className="icon-button"
                    draggable
                    onDragStart={() => setDrag(i)}
                    onDragEnd={() => setDrag(null)}
                    aria-keyshortcuts="ArrowUp ArrowDown"
                    aria-label={`Переместить правило ${i + 1}`}
                    onKeyDown={e => {
                      if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
                      e.preventDefault();
                      const j = i + (e.key === "ArrowUp" ? -1 : 1);
                      if (j < 0 || j >= rules.length) return;
                      const next = [...rules];
                      [next[i], next[j]] = [next[j], next[i]];
                      onChange(next);
                    }}
                  >
                    <GripVertical size={14} />
                  </button>
                </td>
                <td>
                  {unsupportedOnPhone(r) ? (
                    <Monitor size={16} aria-label="Только Windows" />
                  ) : <ToggleSwitch
                    aria-label={`Включить правило ${i + 1}`}
                    checked={!r.disabled}
                    onChange={(e) =>
                      onChange(
                        rules.map((v, n) =>
                          n === i ? { ...v, disabled: !e.target.checked } : v,
                        ),
                      )
                    }
                  />}
                </td>
                <td>
                  <button
                    type="button"
                    className="rule-open"
                    onClick={() => setEditing({ index: i, rule: r })}
                  >
                    {r.name && <strong>{r.name}</strong>}
                    {unsupportedOnPhone(r) && <small className="android-rule-unsupported">Не действует на Android</small>}
                    {ruleConditions(r).map((c, n) => (
                      <span key={n} className="condition-summary">
                        <small>{ruleKinds[c.kind] || c.kind}</small>
                        <span>{c.negate ? "кроме " : ""}{c.values.join(", ")}</span>
                      </span>
                    ))}
                  </button>
                </td>
                <td>
                  <span className="rule-destination" data-action={r.action}>
                    {r.action === "profile" ? <Waypoints size={14} /> :
                      r.action === "proxy" ? <ShieldCheck size={14} /> :
                      r.action === "block" ? <Ban size={14} /> : <Cable size={14} />}
                  <span>{r.action === "profile"
                    ? profiles.find((p) => p.id === r.target)?.name ||
                      "Сервер не найден"
                    : {
                        direct: "Напрямую",
                        proxy: "Выбранный профиль",
                        block: "Блокировать",
                      }[r.action] || r.action}</span>
                  </span>
                </td>
                <td className="rule-actions">
                  <button
                    type="button"
                    className="icon-button"
                    aria-label={`${unsupportedOnPhone(r) ? "Просмотреть" : "Редактировать"} правило ${i + 1}`}
                    onClick={() => setEditing({ index: i, rule: r })}
                  >
                    {unsupportedOnPhone(r) ? <Info size={13} /> : <Pencil size={13} />}
                  </button>
                  <button
                    type="button"
                    className="icon-button"
                    aria-label={`Копировать правило ${i + 1}`}
                    disabled={unsupportedOnPhone(r)}
                    onClick={() =>
                      onChange([
                        ...rules.slice(0, i + 1),
                        {
                          ...r,
                          id: routeId(),
                          name: `${r.name || "Правило"} (копия)`,
                        },
                        ...rules.slice(i + 1),
                      ])
                    }
                  >
                    <Copy size={13} />
                  </button>
                  <button
                    type="button"
                    className="icon-button"
                    aria-label={`Удалить правило ${i + 1}`}
                    onClick={() => {
                      const after = rules.filter((_, n) => n !== i);
                      setUndo({ before: rules, after, message: "Правило удалено" });
                      onChange(after);
                    }}
                  >
                    <Trash2 size={13} />
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {editing && (
        <RuleEditor
          initial={editing.rule}
          profiles={profiles}
          onClose={() => setEditing(null)}
          onSave={(r) => {
            setQuery("");
            onChange(
              editing.index === rules.length
                ? [...rules, r]
                : rules.map((v, i) => (i === editing.index ? r : v)),
            );
          }}
        />
      )}
    </div>
  );
}
