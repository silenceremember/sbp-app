import { ServerSelect } from "./ServerSelect";
import { ServerChevron } from "./ServerChevron";
import { CheckOptions } from "./ProfileActions";
import { createPortal } from "react-dom";
import { bindPopover, consumePopoverToggle } from "./vendor/sbp/popover.js";
import { ScrollPane } from "./OverlayScrollbar";
import "./protocolReadings.css";
import {
  Fragment,
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type MouseEvent,
  type PointerEvent,
} from "react";
import { premiumDeviceCount, type PremiumActions } from "./premiumCatalog";
import { Activity, Square, CircleAlert, Ellipsis, GripVertical, RefreshCw, Settings2, Trash2 } from "lucide-react";
import { call, errorText, type Library, type Profile, type Subscription, type TestKind, type TestResult, type TestResults } from "./api";
import type { ConnectionSection, ServerNode } from "./connections";
import { profileMeasurements, slowHttpsMs, subscriptionExpiry } from "./connections";
import { SubscriptionOptions } from "./Subscriptions";
import { narrowViewport } from "./useDesktopLayout";

export const PROFILE_COLUMNS = 9;
const NARROW_COLUMNS = 3;
const NarrowTable = createContext(false);

export function EmptyProfileCells({ count = PROFILE_COLUMNS }: { count?: number }) {
  return Array.from({ length: count }, (_, i) => <td key={i} />);
}

const MIB = 1024 ** 2;
const GIB = 1024 * MIB;
const TIB = 1024 * GIB;
const quotaNumber = new Intl.NumberFormat("ru", { maximumFractionDigits: 1 });

function quotaUnit(bytes: number) {
  return bytes >= TIB ? TIB : bytes >= GIB ? GIB : MIB;
}

function size(bytes: number, omitUnit = false) {
  const unit = quotaUnit(bytes);
  const value = bytes / unit;
  const label = value > 0 && value < 0.1 ? "меньше 0,1" : quotaNumber.format(value);
  return omitUnit ? label : label + (unit === TIB ? " ТБ" : unit === GIB ? " ГБ" : " МБ");
}

function SubscriptionUsage({ usage }: { usage: Subscription["usage"] }) {
  if (!usage || (usage.upload == null && usage.download == null)) return null;
  const { upload, download, total } = usage;
  const used = (upload ?? 0) + (download ?? 0);
  const complete = upload != null && download != null;
  let content: ReactNode;
  if (!complete) {
    content = total ? `Лимит ${size(total)}` : "Трафик не указан";
  } else if (total) {
    const left = Math.max(0, total - used);
    const sameUnit = quotaUnit(left) === quotaUnit(total);
    const quota = (left ? size(left, sameUnit) : "0") + " из " + size(total);
    content = (
      <>
        <span className="quota-remaining" aria-hidden="true">
          <span style={{ width: Math.min(100, 100 * left / total) + "%" }} />
        </span>
        <span aria-label={"Доступно " + quota}>{quota}</span>
      </>
    );
  } else {
    content = `Трафик ${size(used)}`;
  }
  return (
    <span
      className={`subscription-usage ${complete && total && used >= total ? "exhausted" : ""}`}
      aria-description={
        complete
          ? `Использовано ${size(used)}${total ? ` из ${size(total)}` : ""}. Данные провайдера на момент обновления подписки.`
          : "Провайдер не передал полные счётчики трафика. Остаток неизвестен."
      }
    >
      {content}
    </span>
  );
}

function GroupBand({ title, usage, expiry, error, actions }: {
  title: ReactNode;
  usage: ReactNode;
  expiry: ReactNode;
  error: ReactNode;
  actions: ReactNode;
}) {
  const narrow = useContext(NarrowTable);
  return (
    <td colSpan={narrow ? NARROW_COLUMNS : PROFILE_COLUMNS}>
      <div className="subscription-band">
        <div className="section-heading">{title}</div>
        <div className="group-details">
          {error}
          {usage}
          {expiry}
        </div>
        {actions && <div className="group-actions">{actions}</div>}
      </div>
    </td>
  );
}

type GroupCheck = {
  running: boolean;
  connecting: boolean;
  allSections?: ConnectionSection[];
  key?: string;
  percent: number;
  start: (key: string, kind: TestKind) => void;
  stop: () => void;
};

function CheckButton({ section, check, busy }: { section: ConnectionSection; check: GroupCheck; busy: boolean }) {
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const popup = useRef<HTMLDivElement>(null);
  const focusLast = useRef(false);
  const running = check.key === section.key;
  const premium = section.subscription?.kind === "premium";
  const label = premium ? "Amnezia Premium" : section.label;
  const disabled = busy || check.connecting || check.running;
  const percent = Math.max(0, Math.min(100, check.percent));
  useLayoutEffect(() => {
    if (!anchor) return;
    if (disabled || !popup.current) {
      setAnchor(null);
      return;
    }
    const element = popup.current;
    let active = true;
    const overlay = bindPopover(element, anchor, {
      align: "end", minWidth: 186,
      onClose: () => { if (active) setAnchor(null); },
    });
    overlay.open();
    const buttons = element.querySelectorAll("button");
    buttons[focusLast.current ? buttons.length - 1 : 0]?.focus({ preventScroll: true });
    return () => { active = false; overlay.destroy(); };
  }, [anchor, disabled]);
  return <>
    {running && <span className="group-percent" role="progressbar" aria-valuenow={percent}
      aria-label={`Проверка группы ${label}`}>{percent}%</span>}
    <span className="group-check-controls">
      <button type="button" className="icon-button group-check"
        aria-label={(running ? "Остановить проверку группы " : "Проверить группу ") + label}
        aria-description={running ? undefined : "HTTPS через профиль"}
        disabled={!running && disabled}
        onClick={e => {
          e.stopPropagation();
          if (running) check.stop();
          else check.start(section.key, "delay");
        }}>
        {running ? <>
          <svg className="group-check-ring" viewBox="0 0 24 24" aria-hidden="true">
            <circle className="check-track" cx="12" cy="12" r="10" />
            <circle cx="12" cy="12" r="10" pathLength="100" strokeDasharray="100" strokeDashoffset={100 - percent} />
          </svg>
          <Square size={8} fill="currentColor" aria-hidden="true" />
        </> : <Activity aria-hidden="true" size={13} />}
      </button>
      {!running && <button type="button" className="icon-button group-check-toggle"
        aria-label={"Варианты проверки группы " + label}
        aria-haspopup="menu" aria-expanded={!!anchor} disabled={disabled}
        onClick={e => {
          e.stopPropagation();
          focusLast.current = false;
          setAnchor(consumePopoverToggle(e.currentTarget) || anchor ? null : e.currentTarget);
        }}
        onKeyDown={e => {
          if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
          e.preventDefault();
          e.stopPropagation();
          focusLast.current = e.key === "ArrowUp";
          setAnchor(e.currentTarget);
        }}>
        <ServerChevron />
      </button>}
    </span>
    {anchor && !disabled && createPortal(
      <div className="profile-context group-check-menu" ref={popup} role="menu" popover="auto"
        aria-label={"Проверки группы " + label}
        onClick={e => e.stopPropagation()} onPointerDown={e => e.stopPropagation()}
        onContextMenu={e => { e.preventDefault(); e.stopPropagation(); }}
        onKeyDown={e => {
          e.stopPropagation();
          if (e.key === "Tab") {
            anchor.focus({ preventScroll: true });
            setAnchor(null);
            return;
          }
          if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
          e.preventDefault();
          const items = Array.from(e.currentTarget.querySelectorAll("button"));
          const i = items.indexOf(document.activeElement as HTMLButtonElement);
          const index = e.key === "Home" ? 0 : e.key === "End" ? items.length - 1
            : (i + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
          items[index]?.focus();
        }}>
        <CheckOptions profiles={section.servers.flatMap(s => s.profiles)}
          disabled={disabled} run={kind => {
            anchor.focus({ preventScroll: true });
            setAnchor(null);
            check.start(section.key, kind);
          }} />
      </div>,
      anchor.closest(".profiles-page") ?? document.body,
    )}
  </>;
}

export function ConnectionRows({
  sections,
  groupCheck,
  premium,
  premiumMenu,
  options,
  setOptions,
  replaceLink,
  collapsed,
  toggle,
  search,
  render,
  accept,
  task,
  busy,
  displayedProtocol,
  moveSection,
}: {
  sections: ConnectionSection[];
  groupCheck: GroupCheck;
  premium?: PremiumActions;
  premiumMenu: (button: HTMLButtonElement) => void;
  options: string | null;
  setOptions: (value: string | null) => void;
  replaceLink: (id: string) => void;
  collapsed: Set<string>;
  toggle: (key: string) => void;
  search: boolean;
  render: (
    profile: Profile,
    server: ServerNode,
  ) => ReactNode;
  accept: (lib: Library) => void;
  task: (work: () => Promise<void>) => Promise<void>;
  busy: boolean;
  displayedProtocol: (server: ServerNode) => Profile;
  moveSection: (source: string, target: string, after: boolean) => void;
}) {
  const [columns, setColumns] = useState(() =>
    window.matchMedia(narrowViewport).matches ? NARROW_COLUMNS : PROFILE_COLUMNS,
  );
  const completeGroups = useMemo(() => search && groupCheck.allSections
    ? new Map(groupCheck.allSections.map(section => [section.key, section]))
    : null, [search, groupCheck.allSections]);
  useEffect(() => {
    const media = window.matchMedia(narrowViewport);
    const update = () => setColumns(media.matches ? NARROW_COLUMNS : PROFILE_COLUMNS);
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
  return (
    <NarrowTable.Provider value={columns === NARROW_COLUMNS}>
      {sections
        .filter((section) => !search || section.servers.length)
        .map((section) => {
          const s = section.subscription,
            open = search || !collapsed.has(section.key),
            count = section.servers.reduce((n, s) => n + s.profiles.length, 0);
          const account = s?.kind === "premium" ? premium : undefined;
          const devices = account && premiumDeviceCount(account.status);
          const awaitingSync = s?.kind === "sbp" && s.refreshed_at === 0;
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
                <GroupBand
                  title={
                    <>
                      <button
                        className="group-drag-handle"
                        data-drag-handle
                        aria-label={`Переместить ${section.label}`}
                        aria-description="Перетащите группу или нажмите Alt со стрелкой вверх или вниз"
                        aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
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
                            {account ? "AMNEZIA" : s.kind === "external" ? "SUB" : "SBP"}
                          </span>
                        )}
                        {!(s?.kind === "external" && section.label === "SUB") && (
                          <strong>{account ? "Premium" : section.label}</strong>
                        )}
                      </button>
                    </>
                  }
                  usage={account ? (
                    devices != null && account.status.limit != null && <span className="subscription-usage">
                      {columns !== NARROW_COLUMNS && "Устройств "}{devices} из {account.status.limit}
                    </span>
                  ) : <SubscriptionUsage usage={s?.usage} />}
                  expiry={s && expiry.label && (
                    <span
                      className={`subscription-expiry ${expiry.state}`}
                      aria-description={
                        awaitingSync
                          ? expiry.label
                          : account ? expiry.label
                          : s.error
                          ? errorText(s.error)
                          : `${!s.active ? "Подписка отключена. " : ""}Обновлена ${new Date(s.refreshed_at * 1000).toLocaleString("ru")}`
                      }
                    >
                      {awaitingSync && columns === NARROW_COLUMNS ? "Срок уточняется" : expiry.label}
                    </span>
                  )}
                  error={!awaitingSync && s?.error && (
                    <span
                      className="subscription-error"
                      aria-description={errorText(s.error)}
                    >
                      <CircleAlert aria-hidden="true" size={12} /> <span>Не удалось обновить подписку</span>
                    </span>
                  )}
                  actions={<>
                    {count > 0 && <CheckButton section={completeGroups?.get(section.key) ?? section}
                      check={groupCheck} busy={busy} />}
                    {account ? (
                    <button className="icon-button" aria-label="Действия с подпиской Amnezia Premium"
                      aria-haspopup="menu" disabled={busy} onClick={e => premiumMenu(e.currentTarget)}>
                      <Ellipsis size={15} />
                    </button>
                  ) : s && (
                    <>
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
                  </>}
                />
              </tr>
              {s && !account && options === s.id && (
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
                                s.kind === "external"
                                  ? "Удалить эту подписку и все её подключения?"
                                  : `Удалить «${s.name}» и её подключения?`,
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
              {open && section.servers.map((server) => (
                <Fragment key={server.key}>
                  {render(displayedProtocol(server), server)}
                </Fragment>
              ))}
              {open && !count && (
                <tr className="server-empty">
                  <td colSpan={columns}>{account
                    ? account.status.issue ? errorText(account.status.issue) : "Нет доступных локаций AWG или VLESS"
                    : "Нет подключений"}</td>
                </tr>
              )}
            </Fragment>
          );
        })}
    </NarrowTable.Provider>
  );
}

type ReadingProps = {
  server: ServerNode;
  labels: ReadonlyMap<string, string>;
  testResults: TestResults;
  children: ReactNode;
};

function readingTone(result?: TestResult) {
  if (!result) return;
  if (!result.ok) return "failed";
  return result.latency_ms != null && result.latency_ms >= slowHttpsMs ? "slow" : "ok";
}

function readingText(result: TestResult) {
  if (!result.ok) return "Ошибка";
  return result.latency_ms == null ? "Доступно" : result.latency_ms + " мс";
}

function readingReason(result: TestResult) {
  if (result.ok) return "";
  const reason = errorText(result.error);
  // Never expose arbitrary engine output or a subscription URL.
  return result.error && reason !== result.error ? reason : "Проверка не удалась";
}

function readingDescription(state: string, result?: TestResult) {
  return result ? state + ". HTTPS " + (readingReason(result) || readingText(result)) : state;
}

const checkTime = new Intl.DateTimeFormat("ru", { timeStyle: "medium" });

function ReadingDetails({ server, labels, testResults, children }: ReadingProps) {
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const popup = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!anchor) return;
    const element = popup.current!;
    let active = true;
    const overlay = bindPopover(element, anchor, {
      align: "end", minWidth: 288, maxHeight: 320,
      onClose: () => { if (active) setAnchor(null); },
    });
    overlay.open();
    element.focus({ preventScroll: true });
    const observer = new ResizeObserver(overlay.position);
    observer.observe(element);
    return () => {
      active = false;
      observer.disconnect();
      overlay.destroy();
    };
  }, [anchor]);
  const label = "Результаты HTTPS для " + server.label;
  return <>
    <button className="protocol-readings-trigger" type="button" aria-haspopup="dialog"
      aria-label={label} aria-expanded={!!anchor}
      onClick={e => {
        e.stopPropagation();
        const wasOpen = consumePopoverToggle(e.currentTarget);
        setAnchor(wasOpen || anchor ? null : e.currentTarget);
      }}
      onDoubleClick={e => e.stopPropagation()}
      onContextMenu={e => { e.preventDefault(); e.stopPropagation(); }}>
      <ServerChevron />{children}
    </button>
    {/* Keep the popup outside the table so dragging inside cannot select rows. */}
    {anchor && createPortal(
      <div className="protocol-readings" ref={popup} role="dialog" popover="auto" tabIndex={-1}
        aria-label={label} onClick={e => e.stopPropagation()}
        onDoubleClick={e => e.stopPropagation()}
        onContextMenu={e => { e.preventDefault(); e.stopPropagation(); }}>
        <header><strong>{server.label}</strong><span>HTTPS</span></header>
        <ScrollPane label="Прокрутка результатов HTTPS" className="protocol-readings-list">
          {server.profiles.map(p => {
            const result = testResults[p.id]?.delay;
            return (
              <div key={p.id} className="protocol-reading" data-https={readingTone(result)}>
                <span>{labels.get(p.id)}</span>
                {result && Number.isFinite(result.tested_at) &&
                  <time>{checkTime.format(result.tested_at * 1000)}</time>}
                <span className="protocol-measurement">{result ? readingText(result) : "Не проверено"}</span>
                {result && !result.ok && <div>{readingReason(result)}</div>}
              </div>
            );
          })}
        </ScrollPane>
      </div>,
      anchor.closest(".app") ?? document.body,
    )}
  </>;
}

export function ProtocolReadings(props: ReadingProps) {
  return props.server.profiles.some(p => props.testResults[p.id]?.delay)
    ? <ReadingDetails {...props} /> : props.children;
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
  choose,
}: {
  delay: { live: boolean; ms: number | null };
  testResults: TestResults;
  singleClick: boolean;
  activate: (id: string) => void;
  choose: (id: string) => void;
  selected: string | null;
  context: (event: MouseEvent, profile: Profile) => void;
  server: ServerNode;
  labels: ReadonlyMap<string, string>;
  profile: Profile;
  active: string | null;
}) {
  const narrow = useContext(NarrowTable);
  const slot = useRef<HTMLDivElement>(null);
  const strip = useRef<HTMLDivElement>(null);
  const [overflow, setOverflow] = useState(false);
  const multiple = server.profiles.length > 1;
  const folded = multiple && overflow;
  const hiddenActive = folded && active !== profile.id && server.profiles.some((p) => p.id === active);
  // The full strip retains its intrinsic size even while hidden. The arrow never
  // participates in the fit calculation, so the threshold is the same both ways.
  useLayoutEffect(() => {
    if (!multiple) return;
    const container = slot.current!;
    const content = strip.current!;
    const measure = () => setOverflow(
      content.getBoundingClientRect().width > container.getBoundingClientRect().width,
    );
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    observer.observe(content);
    return () => observer.disconnect();
  }, [multiple]);
  const chip = (p: Profile) => (
    <button
      key={p.id}
      data-protocol-id={p.id}
      data-https={readingTone(testResults[p.id]?.delay)}
      aria-label={singleClick ? `Выбрать ${p.name}` : `Выбрать ${p.name} двойным кликом`}
      aria-pressed={p.id === selected}
      aria-description={readingDescription(
        p.id === active
          ? p.id === selected
            ? "Выбран и подключён"
            : "Сейчас подключён"
          : p.id === selected
            ? "Выбран, не подключён"
            : "Не подключён",
        testResults[p.id]?.delay,
      )}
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
  );
  const readings = narrow ? profileMeasurements(delay, testResults[profile.id]) : [];
  const otherTests = narrow && !readings.some(r => r.kind === "delay") &&
    server.profiles.some(p => testResults[p.id]?.delay);
  return (
    <>
      <td className="server-cell">
        <div className="server-identity">
          <div className="server-title">
            <strong>{server.label}</strong>
          </div>
          {(readings.length > 0 || otherTests) && (
            <div className="server-measurements">
              {readings.map(({ kind, label, value, failed, error }) => {
                const reading = <span key={kind} data-test-kind={kind}
                  className={failed ? "row-delay failed" : "row-delay"}
                  aria-description={error ? errorText(error) : undefined}>{label} {value}</span>;
                return kind === "delay" ? (
                  <ProtocolReadings key={kind} server={server} labels={labels} testResults={testResults}>
                    {reading}
                  </ProtocolReadings>
                ) : reading;
              })}
              {otherTests && (
                <ProtocolReadings server={server} labels={labels} testResults={testResults}>HTTPS</ProtocolReadings>
              )}
            </div>
          )}
          {profile.server && server.label !== profile.server && (
            <div className="server-endpoint">
              {profile.server}
            </div>
          )}
        </div>
      </td>
      <td className="protocols-cell">
        <div ref={slot} className="protocol-list" role="group" aria-label={`Протоколы ${server.label}`}>
          <div className="protocol-blocks" ref={strip} aria-hidden={folded || undefined}>
            {server.profiles.map((p) => folded
              ? <button className="protocol-block" type="button" tabIndex={-1} key={p.id}>{labels.get(p.id)}</button>
              : chip(p))}
          </div>
          {folded && <>
            {chip(profile)}
            <div className={hiddenActive ? "protocol-chooser has-active" : "protocol-chooser"}
              onClick={(e) => e.stopPropagation()}
              onDoubleClick={(e) => e.stopPropagation()}
              onPointerDown={(e) => e.stopPropagation()}
              onContextMenu={(e) => e.stopPropagation()}>
              <ServerSelect
                aria-label={`Выбрать протокол для ${server.label}`}
                value={profile.id}
                onChange={(e) => choose(e.target.value)}
              >
                {server.profiles.map((p) => {
                  const result = testResults[p.id]?.delay;
                  return (
                    <option value={p.id} key={p.id}>
                      {labels.get(p.id)}{result && "  " + readingText(result)}{active === p.id ? " (активен)" : ""}
                    </option>
                  );
                })}
              </ServerSelect>
            </div>
          </>}
        </div>
      </td>
    </>
  );
}
