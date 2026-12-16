import { ServerChevron } from "./ServerChevron";
import {
  Fragment,
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
  type MouseEvent,
  type PointerEvent,
} from "react";
import { CircleAlert, GripVertical, RefreshCw, Settings2, Trash2 } from "lucide-react";
import { call, errorText, type Library, type Profile, type TestResults } from "./api";
import type { ConnectionSection, ServerNode } from "./connections";
import { profileMeasurements, subscriptionExpiry } from "./connections";
import { SubscriptionOptions } from "./Subscriptions";

const NarrowTable = createContext(false);

export function ConnectionRows({
  sections,
  replaceLink,
  collapsed,
  toggle,
  search,
  render,
  accept,
  task,
  busy,
  active,
  selected,
  select,
  moveSection,
  sortDelay,
}: {
  sections: ConnectionSection[];
  replaceLink: (id: string) => void;
  collapsed: Set<string>;
  toggle: (key: string) => void;
  search: boolean;
  render: (
    profile: Profile,
    server: ServerNode,
    choose: (id: string, event?: MouseEvent) => void,
  ) => ReactNode;
  accept: (lib: Library) => void;
  task: (work: () => Promise<void>) => Promise<void>;
  busy: boolean;
  active: string | null;
  selected: string | null;
  select: (id: string, event?: MouseEvent) => void;
  moveSection: (source: string, target: string, after: boolean) => void;
  sortDelay?: (a: string, b: string) => number;
}) {
  const [columns, setColumns] = useState(() =>
    window.matchMedia("(max-width: 700px)").matches ? 3 : 9,
  );
  useEffect(() => {
    const media = window.matchMedia("(max-width: 700px)");
    const update = () => setColumns(media.matches ? 3 : 9);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);
  const dragging = useRef<{
    key: string;
    x: number;
    y: number;
    active: boolean;
    target?: { key: string; after: boolean };
  } | null>(null);
  const [drop, setDrop] = useState<{ key: string; after: boolean } | null>(
    null,
  );
  function moveGroup(e: PointerEvent<HTMLButtonElement>) {
    const g = dragging.current;
    if (!g) return;
    if (!g.active && Math.hypot(e.clientX - g.x, e.clientY - g.y) < 5) return;
    g.active = true;
    const list = e.currentTarget.closest(".table-wrap");
    if (!list) return;
    const bounds = list.getBoundingClientRect();
    if (e.clientY < bounds.top + 28) list.scrollTop -= 16;
    else if (e.clientY > bounds.bottom - 28) list.scrollTop += 16;
    let row = document.elementFromPoint(e.clientX, e.clientY)?.closest("tr");
    const overServer = !!row && !row.hasAttribute("data-section-key");
    while (row && !row.hasAttribute("data-section-key"))
      row = row.previousElementSibling as HTMLTableRowElement | null;
    const key = row?.getAttribute("data-section-key");
    if (!row || !key || key === g.key) {
      g.target = undefined;
      setDrop(null);
      return;
    }
    const r = row.getBoundingClientRect();
    g.target = { key, after: overServer || e.clientY > r.top + r.height / 2 };
    setDrop(g.target);
  }
  function endGroup(commit: boolean) {
    const g = dragging.current;
    if (commit && g?.active && g.target)
      moveSection(g.key, g.target.key, g.target.after);
    dragging.current = null;
    setDrop(null);
  }
  const [picks, setPicks] = useState<Record<string, string>>({});
  useEffect(() => {
    if (!selected) return;
    const server = sections
      .flatMap((s) => s.servers)
      .find((s) => s.profiles.some((p) => p.id === selected));
    if (server)
      setPicks((old) =>
        old[server.key] === selected ? old : { ...old, [server.key]: selected },
      );
  }, [selected, sections]);
  const [options, setOptions] = useState<string | null>(null);
  return (
    <NarrowTable.Provider value={columns === 3}>
      {sections
        .filter((section) => !search || section.servers.length)
        .map((section) => {
          const s = section.subscription,
            open = search || !collapsed.has(section.key),
            count = section.servers.reduce((n, s) => n + s.profiles.length, 0);
          const awaitingSync = s?.kind === "sbp" && s.refreshed_at === 0;
          // Sort the values actually shown, not the fastest hidden protocol.
          const rows = open ? section.servers.map((server) => ({
            server,
            profile: server.profiles.find((p) => p.id === selected) ||
              server.profiles.find((p) => p.id === picks[server.key]) ||
              server.profiles.find((p) => p.id === active) ||
              server.profiles[0],
          })) : [];
          if (sortDelay) rows.sort((a, b) => sortDelay(a.profile.id, b.profile.id));
          const expiry = awaitingSync
            ? { label: "Срок уточнится после подключения", state: "pending" }
            : subscriptionExpiry(s?.expires_at ?? "");
          const refresh = (useProxy: boolean) =>
            void task(async () =>
              accept(
                await call<Library>("refresh_subscription", {
                  id: s!.id,
                  useProxy,
                }),
              ),
            );
          return (
            <Fragment key={section.key}>
              <tr
                data-section-key={section.key}
                className={`subscription-row${drop?.key === section.key ? (drop.after ? " drop-after" : " drop-before") : ""}`}
              >
                <td colSpan={columns}>
                  <div className="section-heading">
                    <button
                      className="group-drag-handle"
                      data-drag-handle
                      aria-label={`Переместить ${section.label}`}
                      title="Перетащите группу или нажмите Alt со стрелкой вверх или вниз"
                      onPointerDown={(e) => {
                        if (e.button !== 0) return;
                        e.preventDefault();
                        e.currentTarget.setPointerCapture(e.pointerId);
                        dragging.current = {
                          key: section.key,
                          x: e.clientX,
                          y: e.clientY,
                          active: false,
                        };
                      }}
                      onPointerMove={moveGroup}
                      onPointerUp={() => endGroup(true)}
                      onPointerCancel={() => endGroup(false)}
                      onLostPointerCapture={() => endGroup(false)}
                      onKeyDown={(e) => {
                        if (
                          !e.altKey ||
                          !["ArrowUp", "ArrowDown"].includes(e.key)
                        )
                          return;
                        e.preventDefault();
                        const index = sections.findIndex(
                          (s) => s.key === section.key,
                        );
                        const target =
                          sections[index + (e.key === "ArrowUp" ? -1 : 1)];
                        if (target)
                          moveSection(
                            section.key,
                            target.key,
                            e.key === "ArrowDown",
                          );
                      }}
                    >
                      <GripVertical size={14} />
                    </button>
                    <button
                      className="tree-toggle"
                      aria-expanded={open}
                      aria-label={`${open ? "Свернуть" : "Развернуть"} ${section.label}`}
                      onClick={() => toggle(section.key)}
                    >
                      {open ? (
                        <ServerChevron />
                      ) : (
                        <ServerChevron open={false} />
                      )}
                      {s && (
                        <span className="section-kind">
                          {s.kind === "external" ? "SUB" : "SBP"}
                        </span>
                      )}
                      <strong title={section.label}>{section.label}</strong>
                    </button>
                    {s && (
                      <>
                        <div className="subscription-summary">
                          {s.usage &&
                            (s.usage.upload != null ||
                              s.usage.download != null) &&
                            (() => {
                              const used =
                                (s.usage.upload ?? 0) + (s.usage.download ?? 0);
                              const total = s.usage.total;
                              const complete =
                                s.usage.upload != null &&
                                s.usage.download != null;
                              const size = (n: number) => {
                                const unit = n >= 1073741824 ? 1073741824 : 1048576;
                                const value = n / unit;
                                const label = value > 0 && value < 0.1
                                  ? "меньше 0,1" : value.toLocaleString("ru", { maximumFractionDigits: 1 });
                                return label + (unit === 1073741824 ? " ГБ" : " МБ");
                              };
                              const remaining = Math.max(0, (total ?? 0) - used);
                              const quota = (limit: number) => {
                                const left = size(remaining);
                                const cap = size(limit);
                                if (!remaining) return "0 из " + cap;
                                return (left.slice(-3) === cap.slice(-3) ? left.slice(0, -3) : left) + " из " + cap;
                              };
                              return (
                                <span
                                  className={`subscription-usage ${complete && total && used >= total ? "exhausted" : ""}`}
                                  title={
                                    complete
                                      ? `Использовано ${size(used)}${total ? ` из ${size(total)}` : ""}. Данные провайдера на момент обновления подписки.`
                                      : "Провайдер не передал полные счётчики трафика. Остаток неизвестен."
                                  }
                                >
                                  {!complete
                                    ? total
                                      ? `Лимит ${size(total)}`
                                      : "Трафик не указан"
                                    : total
                                      ? <><span className="quota-remaining" aria-hidden="true"><span style={{ width: Math.min(100, 100 * remaining / total) + "%" }} /></span><span aria-label={"Доступно " + quota(total)}>{quota(total)}</span></>
                                      : `Трафик ${size(used)}`}
                                </span>
                              );
                            })()}
                          <span
                            className={`subscription-expiry ${expiry.state}`}
                            title={
                              awaitingSync
                                ? undefined
                                : s.error
                                ? errorText(s.error)
                                : `${!s.active ? "Подписка отключена. " : ""}Обновлена ${new Date(s.refreshed_at * 1000).toLocaleString("ru")}`
                            }
                          >
                            {expiry.label}
                          </span>
                        </div>
                        {!awaitingSync && s.error && (
                          <span
                            className="subscription-error"
                            title={errorText(s.error)}
                          >
                            <CircleAlert aria-hidden="true" size={12} /> Не удалось обновить подписку
                          </span>
                        )}
                        <button
                          className="icon-button"
                          aria-label={`Обновить ${s.name}`}
                          disabled={busy}
                          onClick={() => refresh(!!s.preferences?.use_proxy)}
                        >
                          <RefreshCw size={13} />
                        </button>
                        <button
                          className="icon-button"
                          aria-label={`Параметры ${s.name}`}
                          onClick={() =>
                            setOptions(options === s.id ? null : s.id)
                          }
                        >
                          <Settings2 size={13} />
                        </button>
                      </>
                    )}
                  </div>
                </td>
              </tr>
              {s && options === s.id && (
                <tr className="subscription-settings-row">
                  <td colSpan={columns}>
                    <div className="subscription-inline-settings">
                      <SubscriptionOptions
                        expanded
                        key={s.id + JSON.stringify(s.preferences)}
                        subscription={s}
                        task={task}
                        accept={accept}
                        replaceLink={() => replaceLink(s.id)}
                        busy={busy}
                        save={(preferences) =>
                          void task(async () =>
                            accept(
                              await call<Library>(
                                "update_subscription_preferences",
                                { id: s.id, preferences },
                              ),
                            ),
                          )
                        }
                      />
                      <div className="inline-actions">
                        <button
                          className="button"
                          disabled={busy}
                          onClick={() => refresh(false)}
                        >
                          Обновить напрямую
                        </button>
                        <button
                          className="button"
                          disabled={busy}
                          onClick={() => refresh(true)}
                        >
                          Через прокси
                        </button>
                        <button
                          className="button danger"
                          disabled={busy}
                          onClick={() => {
                            if (
                              window.confirm(
                                `Удалить «${s.name}» и её подключения?`,
                              )
                            )
                              void task(async () =>
                                accept(
                                  await call<Library>("remove_subscription", {
                                    id: s.id,
                                  }),
                                ),
                              );
                          }}
                        >
                          <Trash2 size={13} />
                          Удалить
                        </button>
                      </div>
                    </div>
                  </td>
                </tr>
              )}
              {rows.map(({ server, profile }) => {
                  return (
                    <Fragment key={server.key}>
                      {render(profile, server, (id, event) => {
                        setPicks((old) => ({ ...old, [server.key]: id }));
                        select(id, event);
                      })}
                    </Fragment>
                  );
                })}
              {open && !count && (
                <tr className="server-empty">
                  <td colSpan={columns}>Нет подключений</td>
                </tr>
              )}
            </Fragment>
          );
        })}
    </NarrowTable.Provider>
  );
}

export function ServerProtocols({
  delay,
  testResults,
  singleClick,
  server,
  labels,
  profile,
  active,
  context,
  selected,
  activate,
}: {
  delay: { live: boolean; ms: number | null };
  testResults: TestResults;
  singleClick: boolean;
  activate: (id: string) => void;
  selected: string | null;
  context: (event: MouseEvent, profile: Profile) => void;
  server: ServerNode;
  labels: ReadonlyMap<string, string>;
  profile: Profile;
  active: string | null;
}) {
  const narrow = useContext(NarrowTable);
  const readings = narrow ? profileMeasurements(delay, testResults[profile.id]) : [];
  return (
    <>
      <td className="server-cell">
        <div className="server-identity">
          <div className="server-title">
            <strong title={server.label}>{server.label}</strong>
          </div>
          {readings.length > 0 && (
            <div className="server-measurements">
              {readings.map(({ kind, label, value, failed, error }) => (
                <span
                  key={kind}
                  data-test-kind={kind}
                  className={failed ? "row-delay failed" : "row-delay"}
                  title={error ? errorText(error) : undefined}
                >
                  {label} {value}
                </span>
              ))}
            </div>
          )}
          {server.label !== profile.server && (
            <div className="server-endpoint" title={profile.server}>
              {profile.server || "Конфигурация"}
            </div>
          )}
        </div>
      </td>
      <td className="protocols-cell">
        <div
          className="protocol-blocks"
          aria-label={`Протоколы ${server.label}`}
        >
          {server.profiles.map((p) => (
            <button
              key={p.id}
              data-protocol-id={p.id}
              aria-label={singleClick ? `Выбрать ${p.name}` : `Выбрать ${p.name} двойным кликом`}
              aria-pressed={p.id === selected}
              aria-description={
                p.id === active
                  ? p.id === selected
                    ? "Выбран и подключён"
                    : "Сейчас подключён"
                  : p.id === selected
                    ? "Выбран, не подключён"
                    : "Не подключён"
              }
              className={`protocol-block ${p.id === selected ? "picked" : ""} ${p.id === active ? "live" : ""}`}
              onClick={(e) => {
                e.stopPropagation();
                if (singleClick) activate(p.id);
              }}
              onDoubleClick={(e) => {
                e.stopPropagation();
                if (!singleClick) activate(p.id);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  e.stopPropagation();
                  activate(p.id);
                }
              }}
              onContextMenu={(e) => {
                e.stopPropagation();
                context(e, p);
              }}
            >
              {labels.get(p.id)}
            </button>
          ))}
        </div>
      </td>
    </>
  );
}
