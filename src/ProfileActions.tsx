import { pendingLocation, premiumDeviceCount, premiumSection, type PremiumActions } from "./premiumCatalog";
import { useProfileChecks } from "./profileChecks";
import { ScrollPane } from "./OverlayScrollbar";
import "./profile-actions.css";
import { groupSuggestions } from "./profileGroups";
import { useDialogFocus } from "./useDialogFocus";
import { ServerChevron, ServerDisclosure } from "./ServerChevron";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { connectionSections, profileGroup, type ConnectionSection } from "./connections";
import { invoke } from "@tauri-apps/api/core";
import {
  ArrowUpDown, CheckCheck, CircleCheck, ClipboardPaste, Copy, CopyCheck,
  Download, FileDown, FileJson, Files, FileText, FileUp, FolderInput, Gauge, GitFork, Link2, ListFilter,
  ListChecks, Network, Pencil, Plus, RefreshCw, ScanQrCode, Settings2, Square, Timer,
  PanelTopClose, PanelTopOpen, ExternalLink, Share2, MonitorSmartphone, Power, KeyRound,
  Trash2, X, type LucideIcon,
} from "lucide-react";
import { customProfiles } from "./ConfigurationMenu";
import {
  call,
  defaultNetwork,
  isAndroid,
  newDraft,
  protocols,
  type Library,
  type Profile,
  type ProfileDraft,
  type TestKind,
  type TestResult,
} from "./api";

export type ContextTarget = {
  x: number;
  y: number;
  ids: string[];
  origin?: "toolbar" | "row" | "protocol";
  list?: boolean;
  sectionKey?: string;
  serverIds?: string[];
};
const plurals = new Intl.PluralRules("ru");
export function profileCount(count: number) {
  const form = plurals.select(count);
  return `${count} ${form === "one" ? "профиль" : form === "few" ? "профиля" : "профилей"}`;
}
export function toolbarTargets(visible: Profile[], checked: Set<string>) {
  const selected = visible.filter((profile) => checked.has(profile.id));
  const profiles = selected.length ? selected : visible;
  return { ids: profiles.map((profile) => profile.id), list: !selected.length && visible.length > 1 };
}
const actionIcons: Record<string, LucideIcon> = {
  select: CircleCheck, edit: Pencil, clone: Copy, remove: Trash2,
  delay: Timer, group: FolderInput, share: ScanQrCode,
};

function tcpServer(profile: Profile) {
  return !profile.premium_country && (profile.has_endpoint ?? !!profile.server) && profile.port > 0 && profile.engine !== "bypass" && profile.engine !== "awg" &&
    !profile.protocol.startsWith("bypass-") &&
    !["chain", "policy", "custom", "amneziawg", "wireguard", "hysteria2", "tuic"].includes(profile.protocol);
}

// Keep the same methods and labels in the group menu and the row actions.
export function CheckOptions({ profiles, run, disabled, shortcuts = false }: {
  profiles: Profile[];
  run: (kind: TestKind) => void;
  disabled: boolean;
  shortcuts?: boolean;
}) {
  return <>
    {!shortcuts && <button type="button" role="menuitem" disabled={disabled} onClick={() => run("delay")}>
      <Timer size={14} aria-hidden="true" />HTTPS через профиль
    </button>}
    <button type="button" role="menuitem" disabled={disabled} onClick={() => run("speed")}>
      <Gauge size={14} aria-hidden="true" />Скорость загрузки{shortcuts && <kbd>Ctrl T</kbd>}
    </button>
    {profiles.some(tcpServer) && <button type="button" role="menuitem" disabled={disabled} onClick={() => run("tcp")}>
      <Network size={14} aria-hidden="true" />Проверить TCP{shortcuts && <kbd>Ctrl O</kbd>}
    </button>}
  </>;
}
type Props = {
  library: Library;
  testGroupRef?: React.MutableRefObject<{ start: (ids: string[], kind: TestKind) => void; stop: () => void } | null>;
  onGroupProgress?: (progress: { ids: string[]; done: number; total: number } | null) => void;
  premium?: PremiumActions;
  labels: Map<string, string>;
  section?: ConnectionSection;
  folded: boolean;
  toggleSection?: (key: string) => void;
  subscriptionOptions: string | null;
  setSubscriptionOptions: (id: string | null) => void;
  addSubscription: () => void;
  importProfiles: (text: string) => void;
  visible: Profile[];
  selected: string | null;
  checked: Set<string>;
  setChecked: (ids: Set<string>) => void;
  context: ContextTarget | null;
  setContext: (target: ContextTarget | null) => void;
  select: (id: string) => void;
  edit: (p: Profile) => void;
  create: (d: ProfileDraft) => void;
  accept: (l: Library) => void;
  remove: (ids: string[]) => void;
  sort: (key: "manual" | TestKind) => void;
  result: (id: string, result: TestResult) => void;
  clearResult: (id: string, kind: TestKind) => void;
  task: (work: () => Promise<void>) => Promise<void>;
  busy: boolean;
  connecting: boolean;
  enabled: boolean;
};

// Ctrl+R checks every protocol on the selected servers. Menu commands are
// limited to the exact profiles shown in the menu heading.
export function httpsTargets(
  p: Pick<Props, "library" | "visible" | "checked" | "selected" | "context">,
  sectionKey?: string,
) {
  if (p.context) return p.context.ids;
  const allVisible = p.visible.length > 0 && p.visible.every((v) => p.checked.has(v.id));
  if (sectionKey && !allVisible) {
    const section = connectionSections(p.library, p.library.profiles)
      .find((s) => s.key === sectionKey);
    return section?.servers.flatMap((s) => s.profiles.map((v) => v.id)) ?? [];
  }
  if (!p.checked.size)
    return p.selected ? [p.selected] : p.visible.map((v) => v.id);
  return connectionSections(p.library, p.visible)
    .flatMap((s) => s.servers)
    .filter((server) => server.profiles.some((v) => p.checked.has(v.id)))
    .flatMap((server) => server.profiles.map((v) => v.id));
}

export function ProfileActions(p: Props) {
  const checks = useProfileChecks(p);
  const { progress } = checks;
  const [dialog, setDialog] = useState<"group" | "share" | "countries" | "speed" | null>(null),
    [group, setGroup] = useState(""),
    [target, setTarget] = useState<string[]>([]),
    [shared, setShared] = useState<{ text: string; svg: string | null } | null>(
      null,
    ),
    [notice, setNotice] = useState(""),
    [copied, setCopied] = useState(false);
  const menu = useRef<HTMLDivElement>(null),
    trigger = useRef<HTMLButtonElement>(null);
  const selectedIds = () =>
    p.checked.size ? [...p.checked] : p.selected ? [p.selected] : [];
  const close = () => p.setContext(null);
  const mutate = (ids: string[], action: string, value?: string) =>
    void p.task(async () => {
      p.accept(await call<Library>("profile_action", { ids, action, value }));
      if (["up", "down", "top", "bottom"].includes(action)) p.sort("manual");
      close();
      setDialog(null);
    });
  const cleanup = (kind: string) =>
    void p.task(async () => {
      const ids = await call<string[]>("profile_cleanup_candidates", {
        ids: p.context?.ids ?? [],
        kind,
      });
      close();
      if (ids.length) p.remove(ids);
      else
        setNotice(
          kind === "failed"
            ? "Нет актуальных неудачных проверок HTTPS."
            : "Дубликатов в текущем списке нет.",
        );
    });
  function tests(ids: string[], kind: TestKind) {
    if (p.busy || p.connecting || checks.manual || !ids.length) return;
    close();
    setNotice("");
    if (kind === "tcp") {
      const selected = new Set(ids);
      if (!p.library.profiles.some(profile => selected.has(profile.id) && tcpServer(profile))) {
        setNotice("Для этих профилей проверка TCP недоступна.");
        return;
      }
    }
    if (kind === "speed" || (kind === "delay" && ids.some(pendingLocation))) {
      setTarget(ids);
      setDialog(kind === "speed" ? "speed" : "countries");
      return;
    }
    void checks.start(ids, kind);
  }
  useLayoutEffect(() => {
    const ref = p.testGroupRef;
    if (!ref) return;
    ref.current = {
      start: (ids, kind) => { if (!dialog && p.enabled) tests(ids, kind); },
      stop: checks.stop,
    };
    return () => { ref.current = null; };
  });
  const report = useRef(p.onGroupProgress);
  useLayoutEffect(() => { report.current = p.onGroupProgress; });
  useEffect(() => {
    if (!progress || progress.background) return;
    const { ids, done, total } = progress;
    report.current?.({ ids, done, total });
  }, [progress?.ids, progress?.done, progress?.total, progress?.background]);
  useEffect(() => {
    if (checks.manual) return () => report.current?.(null);
  }, [checks.manual]);
  const dialogRef = useDialogFocus(!!dialog, () => { if (!p.busy) setDialog(null); });
  const share = (id: string) =>
    void p.task(async () => {
      setShared(await call("share_profile", { id }));
      setCopied(false);
      setDialog("share");
      close();
    });
  const policy = (ids: string[], strategy: string) => {
    p.create({
      ...newDraft("policy"),
      name: "Новая Policy Group",
      members: ids,
      strategy,
    });
    close();
  };
  function action(name: string, ids: string[]) {
    if (p.busy || checks.manual || !ids.length) return;
    if (name !== "select" && !["tcp", "delay", "speed"].includes(name) &&
        ids.some(id => p.premium?.locations.has(id) || pendingLocation(id))) return;
    const first = p.library.profiles.find((v) => v.id === ids[0]);
    if (name === "select") {
      p.select(ids[0]);
      close();
    } else if (name === "edit" && first) {
      p.edit(first);
      close();
    } else if (name === "remove") {
      p.remove(ids);
      close();
    } else if (name === "share") share(ids[0]);
    else if (name === "group") {
      setTarget(ids);
      setGroup(first ? profileGroup(first) : "Без группы");
      setDialog("group");
      close();
    } else if (["tcp", "delay", "speed"].includes(name))
      void tests(ids, name as TestKind);
    else mutate(ids, name);
  }
  useEffect(() => {
    const pointer = (e: PointerEvent) => {
      if (
        menu.current &&
        !menu.current.contains(e.target as Node) &&
        !trigger.current?.contains(e.target as Node)
      )
        close();
    };
    const key = (e: KeyboardEvent) => {
      if (!p.enabled || e.defaultPrevented) return;
      if (e.key === "Escape") {
        if (!p.context || document.querySelector('.modal[role="dialog"]')) return;
        e.preventDefault();
        close();
        return;
      }
      const target = e.target instanceof Element ? e.target : null;
      if (
        target?.closest(
          'input,textarea,select,[contenteditable="true"],[role="dialog"],.configuration-menu[open]',
        ) ||
        document.querySelector('[role="dialog"], .ui-select-popup:popover-open, .configuration-menu[open]')
      )
        return;
      if (p.context && e.key === "Tab") {
        close();
        return;
      }
      if (p.context && single && e.key === "Enter" && target === menu.current) {
        e.preventDefault();
        if (!e.repeat) action("select", ids);
        return;
      }
      if (p.context && (e.key === "ArrowRight" || e.key === "ArrowLeft")) {
        const section = target?.closest("details");
        if (!section) return;
        e.preventDefault();
        section.open = e.key === "ArrowRight";
        const focus = section.open ? section.querySelector("button") : section.querySelector("summary");
        focus?.focus();
        return;
      }
      if (
        p.context &&
        ["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)
      ) {
        e.preventDefault();
        const items = Array.from(
          menu.current?.querySelectorAll<HTMLElement>(
            "button:not(:disabled), summary",
          ) || [],
        ).filter((el) => !!el.getClientRects().length);
        let index = items.indexOf(document.activeElement as HTMLButtonElement);
        index =
          e.key === "Home"
            ? 0
            : e.key === "End"
              ? items.length - 1
              : index < 0
                ? (e.key === "ArrowDown" ? 0 : items.length - 1)
                : (index + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
        items[index]?.focus();
        return;
      }
      const mod = e.ctrlKey || e.metaKey,
        k = /^Key[ADORST]$/.test(e.code) ? e.code.slice(-1).toLowerCase() : e.key.toLowerCase();
      if (mod && k === "a") {
        e.preventDefault();
        p.setChecked(new Set(p.visible.map((v) => v.id)));
        close();
        return;
      }
      if (mod && k === "r") {
        e.preventDefault();
        const section = target?.closest<HTMLElement>("[data-section-key]");
        const key = p.context?.sectionKey ?? section?.dataset.sectionKey;
        const targets = key === premiumSection && p.premium
          ? [...p.premium.locations.keys()]
          : p.context?.sectionKey ? sectionIds : httpsTargets(p, section?.dataset.sectionKey);
        if (targets.length && !e.repeat) void tests(targets, "delay");
        return;
      }
      const name =
        mod && k === "d"
          ? "edit"
          : mod && k === "o"
            ? "tcp"
            : mod && k === "t"
              ? "speed"
              : mod && e.shiftKey && k === "s"
                ? "share"
                : e.key === "Delete" || e.key === "Backspace"
                  ? "remove"
                  : null;
      if (name) {
        e.preventDefault();
        // Never fall back to the connection picker for destructive shortcuts.
        if (p.context && name === "remove" && !isSelection) return;
        if (p.context?.sectionKey && name !== "speed" && name !== "tcp") return;
        const targets = p.context ? (name === "speed" && section?.key === premiumSection ? premiumIds : ids)
          : name === "remove" ? [...p.checked] : selectedIds();
        if ((name === "edit" || name === "share") && targets.length !== 1) return;
        if (!e.repeat) action(name, targets);
      }
    };
    document.addEventListener("pointerdown", pointer);
    window.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("pointerdown", pointer);
      window.removeEventListener("keydown", key);
    };
  });
  useLayoutEffect(() => {
    const el = menu.current, anchor = p.context;
    if (!el || !anchor) return;
    const position = () => {
      const { width, height } = el.getBoundingClientRect();
      el.style.top = Math.max(6, Math.min(anchor.y, window.innerHeight - height - 6)) + "px";
      el.style.left = Math.max(6, Math.min(anchor.x, window.innerWidth - width - 6)) + "px";
    };
    const showSection = (event: Event) => {
      const details = event.target;
      if (!(details instanceof HTMLDetailsElement) || !details.open) return;
      for (const other of el.querySelectorAll("details[open]"))
        if (other !== details) other.removeAttribute("open");
      position();
      const scroller = details.closest<HTMLElement>(".menu-scroll")!;
      const section = details.getBoundingClientRect(), bounds = scroller.getBoundingClientRect();
      if (section.bottom > bounds.bottom || section.top < bounds.top)
        scroller.scrollTop += section.height >= bounds.height || section.top < bounds.top
          ? section.top - bounds.top - 5 : section.bottom - bounds.bottom + 5;
    };
    const observer = new ResizeObserver(position);
    observer.observe(el);
    window.addEventListener("resize", position);
    el.addEventListener("toggle", showSection, true);
    position();
    el.focus({ preventScroll: true });
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", position);
      el.removeEventListener("toggle", showSection, true);
    };
  }, [p.context]);
  const section = p.section;
  const sectionIds = section?.servers.flatMap((server) => server.profiles.map((profile) => profile.id)) ?? [];
  const ids = section ? sectionIds : p.context?.ids ?? [];
  const disabled = p.busy || checks.manual;
  const single = ids.length === 1 && !section ? p.visible.find((item) => item.id === ids[0]) : undefined;
  const locations = ids.filter(id => p.premium?.locations.has(id));
  const account = section?.subscription?.kind === "premium" || (locations.length && !p.context?.list)
    ? p.premium : undefined;
  const country = single && account?.locations.get(single.id);
  const deviceCount = account && premiumDeviceCount(account.status);
  const mixed = locations.length > 0 && locations.length !== ids.length;
  const onThisPC = single && account?.active && account.status.profile_id === single.id;
  const serverIds = p.context?.serverIds;
  const subscription = section?.subscription;
  const isList = p.context?.list;
  const isSelection = !isList && !section && ids.length > 0;
  const movable = single ? !single.source : isSelection && !p.visible.some((item) => item.source && p.checked.has(item.id));
  const item = (label: string, name: string, shortcut?: string, text = label) => {
    const Icon = actionIcons[name];
    return (
      <button
        role="menuitem"
        aria-label={label}
        className={name === "remove" ? "context-delete" : undefined}
        disabled={disabled}
        onClick={() => action(name, ids)}
      >
        <Icon aria-hidden="true" size={14} />{text}
        {name === "remove" && ids.length > 1 && <span className="delete-count">{ids.length}</span>}
        {shortcut && <kbd>{shortcut}</kbd>}
      </button>
    );
  };
  const selectProfiles = (targets: string[]) => {
    if (section && p.folded) p.toggleSection?.(section.key);
    p.setChecked(new Set(targets));
    close();
  };
  const scope = section?.label ?? (single
    ? single.server_label || single.server || single.name
    : isList ? "В списке" : "Выбрано");
  const toolbar = p.context?.origin === "toolbar";
  const premiumIds = p.premium ? [...p.premium.locations.keys()] : [];
  const checkIds = section?.key === premiumSection ? premiumIds : ids;
  const requested = new Set(checkIds);
  const checkProfiles = checkIds.length ? p.library.profiles.filter(profile => requested.has(profile.id)) : [];
  const choices = <CheckOptions profiles={checkProfiles} shortcuts
    run={kind => tests(checkIds, kind)} disabled={disabled || p.connecting} />;
  const extraChecks = checkIds.length > 0 && (checkProfiles.some(tcpServer) ? (
    <details>
      <ServerDisclosure><Gauge size={14} />Другие проверки</ServerDisclosure>
      <div>{choices}</div>
    </details>
  ) : choices);
  const allCountries = premiumIds.length > 0 && (
    <button role="menuitem" disabled={disabled || p.connecting}
      onClick={() => tests(premiumIds, "delay")}>
      <Timer size={14} aria-hidden="true" />Проверить все страны
    </button>
  );
  const testingCountries = target.filter(id => p.premium?.locations.has(id));
  const pending = target.some(pendingLocation);
  const testLocation = testingCountries.length === 1 ? p.premium?.locations.get(testingCountries[0]) : undefined;
  const blocked = p.premium?.active && pending;
  const speedLimit = p.library.settings.advanced?.network?.speed_test_mib ?? defaultNetwork.speed_test_mib;
  const dialogTitle = dialog === "countries" ? "Проверка HTTPS Amnezia Premium"
    : dialog === "speed" ? "Скорость загрузки"
    : dialog === "group" ? "Перенести в группу" : "Поделиться профилем";
  const allProfiles = toolbar && ids.length === p.library.profiles.length;
  const checkAll = toolbar && p.library.profiles.length > 0 && (
    <button role="menuitem" disabled={disabled || p.connecting}
      onClick={() => tests(p.library.profiles.map(profile => profile.id), "delay")}>
      <Timer size={14} aria-hidden="true" />Проверить все подключения
    </button>
  );
  const count = single ? p.labels.get(single.id) : profileCount(ids.length);
  return (
    <>
      <button
        className="button"
        ref={trigger}
        aria-haspopup="menu"
        aria-expanded={p.context?.origin === "toolbar"}
        disabled={disabled}
        onClick={(e) => {
          if (p.context?.origin === "toolbar") {
            close();
            return;
          }
          const r = e.currentTarget.getBoundingClientRect();
          p.setContext({
            origin: "toolbar",
            x: r.left,
            y: r.bottom + 4,
            ...toolbarTargets(p.checked.size ? p.visible : p.visible.filter(v => !p.premium?.locations.has(v.id)), p.checked),
          });
        }}
      >
        <ListChecks size={16} aria-hidden="true" />
        Действия
      </button>
      {progress && (
        <span className="test-progress" role="status" aria-label={progress.background ? "Автопроверка HTTPS" : "Проверка профилей"} aria-description={progress.name}>
          <span>{progress.done + 1} из {progress.total}</span>
          <button
            className="icon-button"
            aria-label="Остановить проверки"
            onClick={checks.stop}
          >
            <Square size={12} />
          </button>
        </span>
      )}
      {notice && (
        <button className="action-notice" onClick={() => setNotice("")}>
          {notice}<X size={13} aria-label="Закрыть" />
        </button>
      )}
      {p.context && (
        <div
          ref={menu}
          role="menu"
          aria-label="Действия с профилями"
          tabIndex={-1}
          className="profile-context"
          style={{
            maxHeight:
              p.context.origin === "toolbar"
                ? `max(80px, calc(100dvh - ${p.context.y + 6}px))`
                : undefined,
            left: Math.max(4, Math.min(p.context.x, window.innerWidth - 292)),
            top: Math.max(4, Math.min(p.context.y, window.innerHeight - 40)),
          }}
        >
          <ScrollPane menu className="menu-scroll" label="Прокрутка меню действий">
            {(section || ids.length > 0) && (
              <div className="context-scope">
                <strong>{scope}</strong>
                <span>{count}</span>
              </div>
            )}
            {account ? <>
              {single && country && <>
                {!onThisPC && <button role="menuitem" disabled={disabled || p.connecting}
                  onClick={() => { close(); account.connect(single.id); }}>
                  <Power size={14} />Подключиться
                </button>}
                {item("Выбрать активным", "select", "Enter")}
              </>}
              {!section && ids.length > 0 && (
                <button role="menuitem" disabled={disabled || p.connecting}
                  onClick={() => tests(ids, "delay")}>
                  <Timer size={14} aria-hidden="true" />
                  {mixed ? "Проверить выбранные подключения" : single ? "Проверить HTTPS" : "Проверить выбранные страны"}
                  <kbd>Ctrl R</kbd>
                </button>
              )}
              {section && allCountries}
              {extraChecks}
              <hr />
              {mixed ? (
                <button role="menuitem" onClick={() => selectProfiles([])}>
                  <X size={14} />Снять выделение
                </button>
              ) : <>
                <button role="menuitem" disabled={disabled} onClick={() => account.open("devices")}>
                  <MonitorSmartphone size={14} />Устройства
                  {deviceCount != null && account.status.limit != null && <kbd>{deviceCount} из {account.status.limit}</kbd>}
                </button>
                {!isAndroid && (
                  <button role="menuitem" disabled={disabled} onClick={() => account.open("share")}>
                    <Share2 size={14} />Поделиться подпиской
                  </button>
                )}
                <button role="menuitem" disabled={disabled} onClick={() => { close(); account.refresh(); }}>
                  <RefreshCw size={14} />Обновить подписку
                </button>
                {section && account.status.country && account.status.profile_id && (
                  <button role="menuitem" disabled={disabled || account.active || p.connecting}
                    onClick={() => { close(); account.renew(); }}>
                    <FileDown size={14} />Обновить конфигурацию
                  </button>
                )}
                {!isAndroid && (
                  <button role="menuitem" disabled={disabled} onClick={() => account.open("dashboard")}>
                    <ExternalLink size={14} />Открыть кабинет
                  </button>
                )}
                {section && p.toggleSection && ids.length > 0 && (
                  <button role="menuitem" onClick={() => { p.toggleSection?.(section.key); close(); }}>
                    {p.folded ? <><PanelTopOpen size={14} />Развернуть группу</> : <><PanelTopClose size={14} />Свернуть группу</>}
                  </button>
                )}
                <hr />
                <button role="menuitem" className="context-delete" disabled={disabled || account.active || p.connecting}
                  onClick={() => account.open("forget")}>
                  <KeyRound size={14} />Забыть ключ
                </button>
              </>}
            </> : <>
            {!section && !ids.length && <>
              <button role="menuitem" disabled={disabled} onClick={() => { close(); p.addSubscription(); }}>
                <Link2 size={14} />Добавить подписку
              </button>
              <button role="menuitem" disabled={disabled} onClick={() => { close(); p.importProfiles(""); }}>
                <FileUp size={14} />Импортировать ссылки или файл
              </button>
              <button role="menuitem" disabled={disabled} onClick={() => {
                close();
                void p.task(async () => p.importProfiles(await invoke<string>("read_clipboard")));
              }}>
                <ClipboardPaste size={14} />Из буфера обмена
              </button>
            </>}
            {!subscription && (section || !ids.length) && (
              <details>
                <ServerDisclosure><Plus size={14} />Добавить профиль</ServerDisclosure>
                <div className="context-protocols">
                  {[...protocols, ...customProfiles].map(([key, label]) => (
                    <button role="menuitem" key={key} disabled={disabled}
                      onClick={() => { close(); p.create(newDraft(key, section?.label)); }}>
                      {label}
                    </button>
                  ))}
                </div>
              </details>
            )}
            {section && <>
              {subscription && <>
                <button role="menuitem" disabled={disabled} onClick={() => {
                  close();
                  void p.task(async () => p.accept(await call<Library>("refresh_subscription", {
                    id: subscription.id, useProxy: !!subscription.preferences?.use_proxy,
                  })));
                }}>
                  <RefreshCw size={14} />Обновить подписку
                </button>
                <button role="menuitem" onClick={() => {
                  p.setSubscriptionOptions(p.subscriptionOptions === subscription.id ? null : subscription.id);
                  close();
                }}>
                  <Settings2 size={14} />
                  {p.subscriptionOptions === subscription.id ? "Скрыть параметры" : "Параметры подписки"}
                </button>
              </>}
              {p.toggleSection && ids.length > 0 && (
                <button role="menuitem" onClick={() => { p.toggleSection?.(section.key); close(); }}>
                  {p.folded ? <><PanelTopOpen size={14} />Развернуть группу</> : <><PanelTopClose size={14} />Свернуть группу</>}
                </button>
              )}
            </>}
            {(section || isList) && ids.length > 0 && (
              <button role="menuitem" onClick={() => selectProfiles(ids)}>
                <CheckCheck size={14} />
                {section ? (p.toggleSection ? "Выбрать всю группу" : "Выбрать найденные") : "Выбрать все"}
                {isList && <kbd>Ctrl A</kbd>}
              </button>
            )}
            {isSelection && <>
              {single && item("Выбрать активным", "select", "Enter")}
              {single && item("Изменить", "edit", "Ctrl D")}
              {item("Клонировать выбранные", "clone", undefined, single ? "Клонировать" : undefined)}
              {movable && item("Перенести в группу", "group")}
              {single && serverIds && serverIds.length > 1 && (
                <button role="menuitem" onClick={() => selectProfiles(serverIds)}>
                  <CheckCheck size={14} />Выделить все протоколы
                </button>
              )}
              {(movable || p.context.origin === "toolbar") && (
                <details>
                  <ServerDisclosure><ArrowUpDown size={14} />Порядок профилей</ServerDisclosure>
                  <div>
                    {[
                      ["up", "Выше"], ["down", "Ниже"], ["top", "В начало"], ["bottom", "В конец"],
                    ].map(([key, label]) => (
                      <button role="menuitem" key={key} disabled={disabled} onClick={() => mutate(ids, key)}>
                        {label}
                      </button>
                    ))}
                  </div>
                </details>
              )}
              {!single && (
                <details>
                  <ServerDisclosure><GitFork size={14} />Создать группу с автовыбором</ServerDisclosure>
                  <div>
                    {[
                      ["leastPing", "Минимальная задержка"],
                      ["leastLoad", "Минимальная нагрузка"],
                      ["random", "Случайный"],
                      ["roundRobin", "По очереди"],
                      ["fallback", "Первый доступный"],
                    ].map(([key, label]) => (
                      <button role="menuitem" disabled={disabled} key={key} onClick={() => policy(ids, key)}>
                        {label}
                      </button>
                    ))}
                  </div>
                </details>
              )}
            </>}
            {!ids.length && checkAll}
            {toolbar && !ids.length && allCountries}
            {ids.length > 0 && <>
              <hr />
              {checkAll}
              {toolbar && allCountries}
              {!allProfiles && item("Реальная задержка", "delay", "Ctrl R")}
              {extraChecks}
              {p.context.origin === "toolbar" && <>
                <details>
                  <ServerDisclosure><ArrowUpDown size={14} />Сортировать по результату</ServerDisclosure>
                  <div>
                    {([["tcp", "TCP"], ["delay", "HTTPS"], ["speed", "Скорость"]] as const).map(([key, label]) => (
                      <button role="menuitem" key={key} onClick={() => { p.sort(key); close(); }}>
                        {label}
                      </button>
                    ))}
                  </div>
                </details>
                {ids.length > 1 && (
                  <details>
                    <ServerDisclosure><Files size={14} />Найти лишние профили</ServerDisclosure>
                    <div>
                      <button role="menuitem" disabled={disabled} onClick={() => cleanup("duplicates")}>
                        <Files size={14} />Найти дубликаты
                      </button>
                      <button role="menuitem" disabled={disabled} onClick={() => cleanup("failed")}>
                        <ListFilter size={14} />Удалить не прошедшие проверку
                      </button>
                    </div>
                  </details>
                )}
              </>}
              <hr />
              <details>
                <ServerDisclosure><Download size={14} />{single ? "Поделиться и экспортировать" : isSelection ? "Экспорт выбранных" : "Экспорт профилей"}</ServerDisclosure>
                <div>
                  {single && item("Поделиться ссылкой или QR", "share", "Ctrl Shift S", "Ссылка и QR-код")}
                  {[["archive", "SBP JSON с зависимостями"], ["links", "Ссылки (TXT)"]].map(([format, label]) => (
                    <button role="menuitem" disabled={disabled} key={format}
                      onClick={() => void p.task(async () => {
                        if (await call("export_profiles", { ids, format })) setNotice("Профили экспортированы.");
                        close();
                      })}>
                      {format === "archive" ? <FileJson size={14} /> : <FileText size={14} />}{label}
                    </button>
                  ))}
                </div>
              </details>
              {isSelection && item("Удалить выбранные", "remove", "Delete", single ? "Удалить" : undefined)}
            </>}
            </>}
          </ScrollPane>
        </div>
      )}
      {dialog && (
        <div className="modal-backdrop" onClick={() => { if (!p.busy) setDialog(null); }}>
          <section
            ref={dialogRef}
            role="dialog"
            aria-modal="true"
            aria-label={dialogTitle}
            className="modal share-dialog"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-heading">
              <h2>{dialogTitle}</h2>
              <button
                className="icon-button"
                aria-label="Закрыть"
                disabled={p.busy}
                onClick={() => setDialog(null)}
              >
                <X size={18} />
              </button>
            </div>
            {dialog === "countries" || dialog === "speed" ? (
              <>
                {blocked ? (
                  <p>Сейчас можно проверить только активный профиль. Чтобы проверить другие страны или протоколы, сначала отключите Amnezia Premium.</p>
                ) : dialog === "speed" ? (
                  <div className="speed-check-summary">
                    <p>{target.length > 1
                      ? `SBP по очереди загрузит до ${speedLimit} МиБ через каждый выбранный профиль.`
                      : `SBP загрузит до ${speedLimit} МиБ через выбранный профиль, чтобы измерить скорость.`}</p>
                    {target.length > 1 && <div>
                      <span>{profileCount(target.length)}</span>
                      <strong>До {(target.length * speedLimit).toLocaleString("ru")} МиБ всего</strong>
                    </div>}
                    {pending && <p>Для проверки стран Amnezia Premium может потребоваться одно место в подписке.</p>}
                  </div>
                ) : (
                  <p>{testLocation
                    ? "SBP проверит доступ в интернет через сервер «" + testLocation.name + "» по протоколу " + testLocation.protocol.toUpperCase() + "."
                    : "SBP по очереди проверит выбранные профили Amnezia."} Для этого устройства может потребоваться одно место в подписке.</p>
                )}
                <div className="modal-actions">
                  <button className="button" onClick={() => setDialog(null)}>{blocked ? "Понятно" : "Отмена"}</button>
                  {!blocked && <button className="button primary"
                    disabled={disabled || p.connecting || !target.length || (dialog === "countries" && !testingCountries.length) ||
                      target.some(id => pendingLocation(id) && !p.premium?.locations.has(id))}
                    onClick={() => {
                      setDialog(null);
                      void checks.start(target, dialog === "speed" ? "speed" : "delay");
                    }}>
                    {dialog === "speed"
                      ? <><Gauge size={14} />Начать замер</>
                      : <><Timer size={14} />Проверить{target.length > 1 ? " (" + target.length + ")" : ""}</>}
                  </button>}
                </div>
              </>
            ) : dialog === "group" ? (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!p.busy && group.trim()) mutate(target, "group", group.trim());
                }}
              >
                <label className="setting-row vertical">
                  Группа
                  <span className="editable-group">
                    <input
                      autoFocus
                      list="action-groups"
                      placeholder="Выберите группу или введите новую"
                      disabled={p.busy}
                      value={group}
                      onChange={(e) => setGroup(e.target.value)}
                      required
                      maxLength={256}
                    />
                    <ServerChevron />
                  </span>
                </label>
                <datalist id="action-groups">
                  {groupSuggestions(p.library.profiles).map((g) => (
                    <option key={g} value={g} />
                  ))}
                </datalist>
                <div className="modal-actions">
                  <button type="button" className="button secondary" disabled={p.busy} onClick={() => setDialog(null)}>Отмена</button>
                  <button className="button primary" disabled={p.busy || !group.trim()}>
                    <FolderInput size={14} aria-hidden="true" />
                    Перенести {target.length}
                  </button>
                </div>
              </form>
            ) : (
              shared && (
                <>
                  <p className="muted">
                    Ссылка даёт доступ к профилю. Отправляйте её только получателю.
                    {shared.text.startsWith("sbp-profile:")
                      ? " Формат SBP сохраняет все параметры профиля."
                      : ""}
                  </p>
                  {shared.svg ? (
                    <img
                      className="share-qr"
                      alt="QR профиля"
                      src={
                        "data:image/svg+xml;charset=utf-8," +
                        encodeURIComponent(shared.svg)
                      }
                    />
                  ) : (
                    <p>
                      Профиль не помещается в QR-код. Скопируйте ссылку.
                    </p>
                  )}
                  <textarea
                    aria-label="Ссылка профиля"
                    readOnly
                    spellCheck={false}
                    onFocus={(event) => event.target.select()}
                    value={shared.text}
                    rows={4}
                  />
                  <div className="modal-actions">
                    <button
                      className="button primary"
                      aria-live="polite"
                      disabled={p.busy}
                      onClick={() =>
                        void p.task(async () => {
                          await invoke("copy_text", { text: shared.text });
                          setCopied(true);
                        })
                      }
                    >
                      {copied ? <CopyCheck size={14} /> : <Copy size={14} />}
                      {copied ? "Ссылка скопирована" : "Копировать ссылку"}
                    </button>
                  </div>
                </>
              )
            )}
          </section>
        </div>
      )}
    </>
  );
}
