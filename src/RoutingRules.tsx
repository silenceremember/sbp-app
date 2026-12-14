import { useJournal } from "./journal";
import { useDialogFocus } from "./useDialogFocus";
import { SettingLabel } from "./SettingHint";
import { useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  FolderOpen,
  Plus,
  Pencil,
  Trash2,
  Copy,
  GripVertical,
  X,
} from "lucide-react";
import { ServerSelect } from "./ServerSelect";
import {
  call,
  type Profile,
  type RouteRule,
  type RouteCondition,
} from "./api";

export const ruleKinds: Record<string, string> = {
  process_name: "Приложение / маска имени",
  process_path: "Полный путь приложения",
  domain: "Домен / маска",
  domain_suffix: "Домен и поддомены",
  ip_cidr: "IP / CIDR",
  port: "Порт / диапазон",
  network: "TCP / UDP",
  geosite: "GeoSite",
  geoip: "GeoIP",
  domain_keyword: "Домен содержит",
  domain_regex: "Домен (regex)",
};
export const ruleConditions = (r: RouteRule): RouteCondition[] =>
  r.conditions?.length
    ? r.conditions
    : [{ kind: r.kind || "domain_suffix", values: r.value ? [r.value] : [] }];
export const newRule = (): RouteRule => ({
  id: crypto.randomUUID(),
  name: "",
  kind: "",
  value: "",
  action: "direct",
  target: "",
  conditions: [{ kind: "domain_suffix", values: [] }],
});
export function RuleEditor({
  initial,
  profiles,
  onSave,
  onClose,
  saveLabel = "Готово",
}: {
  initial: RouteRule;
  profiles: Profile[];
  onSave: (r: RouteRule) => void | Promise<void>;
  onClose: () => void;
  saveLabel?: string;
}) {
  const [draft, set] = useState<RouteRule>({
    ...initial,
    id: initial.id || crypto.randomUUID(),
    conditions: ruleConditions(initial),
  });
  const journal = useJournal();
  const [busy, setBusy] = useState(false);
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
          <h2>Правило маршрутизации</h2>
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
        <form
          onSubmit={(e) => {
            e.preventDefault();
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
              .catch(journal.error)
              .finally(() => setBusy(false));
          }}
        >
          <div className="editor-scroll">
            <label>
              Название
              <input
                aria-label="Название правила"
                value={draft.name || ""}
                maxLength={160}
                onChange={(e) => set({ ...draft, name: e.target.value })}
              />
            </label>
            <SettingLabel hint="Все условия должны совпасть. Внутри условия достаточно совпадения с любым значением из списка через точку с запятой. Правила приложений работают в VPN / TUN.">
              Условия
            </SettingLabel>
            {draft.conditions!.map((c, i) => (
              <div className="compound-condition" key={i}>
                <ServerSelect
                  aria-label={`Условие ${i + 1}`}
                  value={c.kind}
                  onChange={(e) => update(i, { kind: e.target.value })}
                >
                  {Object.entries(ruleKinds).map(([id, name]) => (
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
                  placeholder={
                    c.kind === "port"
                      ? "443; 8000-8100"
                      : c.kind === "network"
                        ? "tcp; udp"
                        : c.kind.startsWith("process")
                          ? "browser.exe"
                          : "*.example.org"
                  }
                />
                {c.kind.startsWith("process") ? (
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
                <label className="rule-negate">
                  <input
                    type="checkbox"
                    checked={!!c.negate}
                    onChange={(e) => update(i, { negate: e.target.checked })}
                  />
                  Кроме
                </label>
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
            <label className="setting-row rule-output">
              Действие
              <ServerSelect
                aria-label="Действие правила"
                value={draft.action}
                onChange={(e) => set({ ...draft, action: e.target.value })}
              >
                <option value="proxy">Текущий VPN</option>
                <option value="direct">Напрямую</option>
                <option value="block">Блокировать</option>
                <option value="profile">Другой сервер / цепочка</option>
              </ServerSelect>
            </label>
            {draft.action === "profile" && (
              <label className="setting-row rule-output">
                <SettingLabel hint="Выход запускается отдельно. При его отказе соединение не переходит напрямую.">
                  Выход
                </SettingLabel>
                <ServerSelect
                  aria-label="Выход правила"
                  required
                  value={draft.target || ""}
                  onChange={(e) => set({ ...draft, target: e.target.value })}
                >
                  <option value="" disabled>
                    Выберите профиль…
                  </option>
                  {profiles.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name} ({p.protocol})
                    </option>
                  ))}
                </ServerSelect>
              </label>
            )}

          </div>
          <div className="modal-actions">
            <button
              type="button"
              className="button secondary"
              disabled={busy}
              onClick={onClose}
            >
              Отмена
            </button>
            <button className="button primary" disabled={busy}>
              {saveLabel}
            </button>
          </div>
        </form>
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
  presets?: ReactNode;
}) {
  const [editing, setEditing] = useState<{
    index: number;
    rule: RouteRule;
  } | null>(null);
  const [drag, setDrag] = useState<number | null>(null);
  const [query, setQuery] = useState("");
  const visibleRules = rules
    .map((r, i) => ({ r, i }))
    .filter(({ r }) =>
      (r.name + JSON.stringify(ruleConditions(r)))
        .toLowerCase()
        .includes(query.toLowerCase()),
    );
  return (
    <div className="routing-rules">
      {heading && <div className="routing-heading">{heading}</div>}
      <div className="toolbar routing-tools">
        <input
          type="search"
          aria-label="Поиск правил"
          placeholder="Найти правило…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        {presets}
        <button
          type="button"
          className="button secondary"
          onClick={() => setEditing({ index: rules.length, rule: newRule() })}
        >
          <Plus size={14} />
          Правило
        </button>
      </div>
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
              <th />
              <th />
              <th>Правило / условия</th>
              <th>Выход</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {!visibleRules.length && (
              <tr>
                <td className="rules-empty" colSpan={5}>
                  {query ? "Правила не найдены" : "Нет личных правил"}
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
                    aria-label={`Переместить правило ${i + 1}`}
                  >
                    <GripVertical size={14} />
                  </button>
                </td>
                <td>
                  <input
                    type="checkbox"
                    aria-label={`Включить правило ${i + 1}`}
                    checked={!r.disabled}
                    onChange={(e) =>
                      onChange(
                        rules.map((v, n) =>
                          n === i ? { ...v, disabled: !e.target.checked } : v,
                        ),
                      )
                    }
                  />
                </td>
                <td>
                  <button
                    type="button"
                    className="rule-open"
                    onClick={() => setEditing({ index: i, rule: r })}
                  >
                    <strong>{r.name || `Правило ${i + 1}`}</strong>
                    <small>
                      {ruleConditions(r)
                        .map(
                          (c) =>
                            `${c.negate ? "кроме " : ""}${ruleKinds[c.kind] || c.kind}: ${c.values.join(", ")}`,
                        )
                        .join(" ∧ ")}
                    </small>
                  </button>
                </td>
                <td>
                  {r.action === "profile"
                    ? profiles.find((p) => p.id === r.target)?.name ||
                      "Сервер не найден"
                    : {
                        direct: "Напрямую",
                        proxy: "Текущий VPN",
                        block: "Блокировать",
                      }[r.action] || r.action}
                </td>
                <td className="rule-actions">
                  <button
                    type="button"
                    className="icon-button"
                    aria-label={`Редактировать правило ${i + 1}`}
                    onClick={() => setEditing({ index: i, rule: r })}
                  >
                    <Pencil size={13} />
                  </button>
                  <button
                    type="button"
                    className="icon-button"
                    aria-label={`Копировать правило ${i + 1}`}
                    onClick={() =>
                      onChange([
                        ...rules.slice(0, i + 1),
                        {
                          ...r,
                          id: crypto.randomUUID(),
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
                    onClick={() => onChange(rules.filter((_, n) => n !== i))}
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
          onSave={(r) =>
            onChange(
              editing.index === rules.length
                ? [...rules, r]
                : rules.map((v, i) => (i === editing.index ? r : v)),
            )
          }
        />
      )}
    </div>
  );
}
