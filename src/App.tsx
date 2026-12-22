import { ConnectionOrb, ProfileStrip, TransferRates } from "./ConnectionOrb";
import { focusSearchField } from "./focusSearchField";
import { formatBytes, formatMbps } from "./trafficSize";
import { useTrafficHistory } from "./TrafficBackdrop";
import { ConnectionJournal, JournalContext, useJournal } from "./journal";
import { isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { SegmentedControl } from "./SegmentedControl";
import {
  connectionMode,
  connectionModeSettings,
  routingModes,
} from "./connectionModes";
import { useDialogFocus } from "./useDialogFocus";
import {
  connectionSettingsChanged,
  settingsChanged,
  mergeSettingsDraft,
  applyQuickSettings,
  type QuickSettingsPatch,
} from "./settingsChanges";
import { ServerSelect } from "./ServerSelect";
import { OverlayScrollbar } from "./OverlayScrollbar";
import { useColumnResize } from "./ColumnResize";
import { useProfileSelection } from "./useProfileSelection";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { ProfileActions, profileCount, type ContextTarget } from "./ProfileActions";
import { type TestKind } from "./api";
import { useProfileResults } from "./profileChecks";
import { SubscriptionAdd, useSubscriptionTrust } from "./Subscriptions";
import { useSubscriptionLink } from "./useSubscriptionLink";
import { isAmneziaInput, isSubscriptionLink, subscriptionTarget, unwrapLink } from "./subscriptionLink";
import { UpdateAction, UpdateProvider } from "./Updates";
import { WindowBar, ConnectionLog } from "./WindowChrome";
import { useDesktopLayout } from "./useDesktopLayout";
import { useProfileSheet } from "./useProfileSheet";
import { ConnectionRows, EmptyProfileCells, PROFILE_COLUMNS, ProtocolReadings, ServerProtocols } from "./ConnectionRows";
import { type ServerNode, compareDelay, connectionSections, httpsDelay, PICKS_STORAGE, preferredProtocol, profileGroup, protocolLabels, readProtocolPicks, rememberProtocol } from "./connections";
import { validProxyPort } from "./ProxyPortField";
import { SettingsPanel } from "./SettingsPanel";
import { Services } from "./Services";
import { localServiceId, needsServiceProfile } from "./serviceRules";
import { ZapretIndicator, ZapretProvider, useZapretController } from "./ZapretStatus";
import { ProfileEditor } from "./ProfileEditor";
import { profilePreview } from "./profilePreview";
import { defaultImportGroup, groupSuggestions } from "./profileGroups";
import { ConfigurationMenu } from "./ConfigurationMenu";
import { PremiumActionDialog, type PremiumAction, type PremiumStatus } from "./PremiumDialog";
import { countryAliases, pendingLocation, premiumCatalog, premiumSection, premiumTarget, profileProtocol, type PremiumActions } from "./premiumCatalog";
import { usePremiumCatalog } from "./usePremiumCatalog";
import { newDraft, type ProfileDraft } from "./api";
import {
  Check,
  Undo2,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  CircleAlert,
  ClipboardPaste,
  FileUp,
  FileInput,
  Link2,
  SearchX,
  Server,
  ShieldCheck,
  ShieldOff,
  Network,
  Power,
  List,
  LoaderCircle,
  Pencil,
  ArrowLeft,
  ListFilter,
  Ellipsis,
  Settings as SettingsIcon,
  Settings2,
  SlidersHorizontal,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import {
  call,
  defaultAdvanced,
  demoEnabled,
  errorText,
  isAndroid,
  type ServiceSettings,
  type Library,
  type Profile,
  type Runtime,
  type Settings,
} from "./api";

type Page = "profiles" | "services" | "settings" | "journal";
const offline: Runtime = {
  mode: "proxy",
  session_active: false,
  state: "disconnected",
  profile_id: null,
  error: null,
  port: null,
  latency_ms: null,
  sent: 0,
  received: 0,
  switches: 0,
};
const profileHeaders = [
  ["name", "Сервер", "server-column"],
  ["protocol", "Протоколы", "protocols-column"],
  ["port", "Порт", "metadata-column port-column"],
  ["transport", "Транспорт", "metadata-column transport-column"],
  ["tls", "TLS", "metadata-column tls-column"],
  ["tcp", "TCP", "latency-column"],
  ["delay", "HTTPS", "latency-column"],
  ["speed", "Скорость", "latency-column"],
] as const;

export function App() {
  const [journal] = useState(() => new ConnectionJournal());
  return (
    <JournalContext.Provider value={journal}>
      <AppWindow />
    </JournalContext.Provider>
  );
}

function AppWindow() {
  const journal = useJournal();
  const layout = useDesktopLayout(journal.error);
  const compact = layout.compact;
  const phoneLayout = isAndroid || compact;
  const [library, setLibrary] = useState<Library | null>(null);
  const [subscriptionDialog, setSubscriptionDialog] = useState<{
    url: string;
    replaceId?: string;
  } | null>(null);
  const [page, setPage] = useState<Page>("profiles");
  const [drawer, setDrawer] = useState(false);
  const showingProfiles = page === "profiles" && (!phoneLayout || drawer);
  const home = phoneLayout && page === "profiles" && !drawer;
  const returnHome = () => {
    setDrawer(false);
    setPage("profiles");
    requestAnimationFrame(() => document.querySelector<HTMLButtonElement>(".profile-strip")?.focus({ preventScroll: true }));
  };
  const [serviceTab, setServiceTab] = useState("routes");
  const [actionError, setActionError] = useState("");
  const windows = /Windows/i.test(navigator.userAgent);
  const [settingsTab, setSettingsTab] = useState(() => {
    try {
      return sessionStorage.getItem("sbp.settings-tab") || "general";
    } catch {
      return "general";
    }
  });
  const servicePage = windows && compact && page === "services";
  const shownTab = servicePage ? "zapret" : page === "settings" ? settingsTab : null;
  const zapret = useZapretController(windows && !!library, shownTab === "zapret");
  const openComponent = (tab: string) => {
    if (compact) {
      setPage("services");
    } else {
      setSettingsTab(tab);
      setPage("settings");
    }
  };
  const [query, setQuery] = useState("");
  const [collapsed, setCollapsed] = useState<Set<string>>(() => {
    try {
      return new Set(
        JSON.parse(localStorage.getItem("sbp.connection-folds") || "[]"),
      );
    } catch {
      return new Set();
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem(
        "sbp.connection-folds",
        JSON.stringify([...collapsed].slice(0, 4096)),
      );
    } catch {}
  }, [collapsed]);
  const toggleSection = (key: string) =>
    setCollapsed((old) => {
      const next = new Set(old);
      next.has(key) ? next.delete(key) : next.add(key);
      return next;
    });
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [highlighted, setHighlighted] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [requestingProfile, setRequestingProfile] = useState<Profile | null>(null);
  const [pendingSwitch, setPendingSwitch] = useState<string | null>(null);
  const selection = useProfileSelection(checked, setChecked, setHighlighted);
  const homeViewport = useRef<HTMLElement>(null);
  const deletionViewport = useRef<HTMLUListElement>(null);
  const profileColumns = useColumnResize("profiles");
  const [sectionOrder, setSectionOrder] = useState<string[]>(() => {
    try {
      const saved = JSON.parse(
        localStorage.getItem("sbp.section-order") || "[]",
      );
      return Array.isArray(saved)
        ? saved.filter((v): v is string => typeof v === "string")
        : [];
    } catch {
      return [];
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem("sbp.section-order", JSON.stringify(sectionOrder));
    } catch {}
  }, [sectionOrder]);

  const [sort, setSort] = useState<
    | "name"
    | "protocol"
    | "server"
    | "port"
    | "transport"
    | "tls"
    | "manual"
    | TestKind
  >("manual");
  const [reverse, setReverse] = useState(false);
  const cycleSort = (key: Exclude<typeof sort, "manual">) => {
    if (sort !== key) {
      setSort(key);
      setReverse(false);
    } else if (!reverse) {
      setReverse(true);
    } else {
      setSort("manual");
      setReverse(false);
    }
  };
  const [context, setContext] = useState<ContextTarget | null>(null);
  const [subscriptionOptions, setSubscriptionOptions] = useState<string | null>(null);
  const previousCompact = useRef(compact);
  useLayoutEffect(() => {
    if (previousCompact.current === compact) return;
    previousCompact.current = compact;
    setContext(null);
    // Resizing preserves list work. The explicit compact button opens the dial.
    setDrawer(layout.automatic && page === "profiles" && !!(query || checked.size || subscriptionOptions));
    if (!compact && page === "services") {
      setSettingsTab("zapret");
      setPage("settings");
    } else if (!compact && page === "journal") {
      setPage("profiles");
    } else if (compact && windows && settingsTab === "zapret") {
      setSettingsTab("general");
      if (page === "settings") setPage("services");
    }
  }, [compact, layout.automatic, page, windows, settingsTab, query, checked, subscriptionOptions]);
  const testGroupRef = useRef<{ start: (ids: string[], kind: TestKind) => void; stop: () => void } | null>(null);
  const [groupProgress, setGroupProgress] = useState<{ ids: string[]; done: number; total: number } | null>(null);
  const [deleteTargets, setDeleteTargets] = useState<Set<string>>(new Set());
  const [modal, setModal] = useState<"import" | "delete" | "premium" | null>(null);
  const [importText, setImportText] = useState("");
  const [premiumAction, setPremiumAction] = useState<PremiumAction | null>(null);
  const premiumEnabled = windows || isAndroid;
  const premium = usePremiumCatalog(library, premiumEnabled && isTauri() && !demoEnabled);
  const directory = premium.view;
  const { results: testResults, result, clearResult } = useProfileResults(library, premium.locations, premium.status?.cache_id);
  const testLibrary = useMemo(() => {
    const id = premium.status?.profile_id;
    // Managed countries use the explicit country test, never a scheduled profile sweep.
    if (!library || !id) return library;
    return { ...library, profiles: library.profiles.filter(p => p.id !== id) };
  }, [library, premium.status]);
  const [importIssue, setImportIssue] = useState("");
  const amneziaKey = isAmneziaInput(importText);
  const importingSubscription = isSubscriptionLink(importText);
  const [importGroupOverride, setImportGroupOverride] = useState<string | null>(null);
  const suggestedGroup = useMemo(() => defaultImportGroup(importText), [importText]);
  const importGroup = importGroupOverride ?? suggestedGroup;
  const [editor, setEditor] = useState<ProfileDraft | null>(null);
  const [settings, setSettings] = useState<Settings | null>(null);
  const savedSettings = useRef<Settings | null>(null);
  const settingsWriteEpoch = useRef(0);
  const settingsWritePending = useRef(false);
  const previewApplied = useRef<Settings | null>(null);
  const runtimeEpoch = useRef(0);
  const runtimeRequest = useRef<Promise<Runtime> | null>(null);
  const savedAutomaticMode = useRef<"vpn" | "system">("system");
  const draftAutomaticMode = useRef<"vpn" | "system">("system");
  const [runtime, setRuntime] = useState<Runtime>(offline);
  const runtimeTransition = runtime.state === "connecting" || runtime.state === "switching";
  const pollRuntime = !!library && !(windows && requestingProfile);
  const fastRuntimePoll = windows && runtimeTransition;
  const traffic = useTrafficHistory(runtime);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (modal !== "import") setImportText("");
  }, [modal]);
  const [startupFailed, setStartupFailed] = useState(false);
  const subscriptionImport = useSubscriptionTrust(task, importingSubscription ? importText : "", (value) => {
    accept(value);
    setSelected(value.selected);
    setImportText("");
    setModal(null);
  });
  const dialogRef = useDialogFocus(!!modal && modal !== "premium" && !subscriptionImport.trustDialog, () => {
    if (!busy) setModal(null);
  });
  const sheetEnabled = !!library && phoneLayout && page === "profiles";
  const sheet = useProfileSheet(
    sheetEnabled, drawer, !!(modal || editor || subscriptionDialog || subscriptionImport.trustDialog),
    () => drawer ? returnHome() : setDrawer(true),
  );
  const fileInput = useRef<HTMLInputElement>(null);
  useSubscriptionLink(!!library, busy || !!subscriptionDialog || !!editor || !!modal || !!subscriptionImport.trustDialog,
    (url) => {
      setPage("profiles");
      setDrawer(phoneLayout);
      setContext(null);
      setSubscriptionDialog({ url });
    });
  useEffect(() => {
    try {
      const mode = localStorage.getItem("sbp.last-automatic-mode");
      if (mode === "vpn" || mode === "system") {
        savedAutomaticMode.current = mode;
        draftAutomaticMode.current = mode;
      }
    } catch { /* The current session still remembers its previous mode. */ }
  }, []);

  const accept = (value: Library) => {
    const mode = connectionMode(value.settings);
    if (mode !== "manual") {
      savedAutomaticMode.current = mode;
      draftAutomaticMode.current = mode;
      try { localStorage.setItem("sbp.last-automatic-mode", mode); } catch {}
    }
    setLibrary(value);
    const previous = savedSettings.current;
    savedSettings.current = value.settings;
    setSettings((current) =>
      current && previous
        ? mergeSettingsDraft(current, previous, value.settings)
        : value.settings,
    );
    setSelected((old) =>
      (old && pendingLocation(old)) || value.profiles.some((p) => p.id === old) ? old : value.selected,
    );
  };
  async function task(action: () => Promise<void>) {
    setBusy(true);
    if (isAndroid) setActionError("");
    try {
      await action();
    } catch (e) {
      journal.error(e);
      if (isAndroid) {
        const code = e instanceof Error ? e.message : String(e);
        const message = errorText(code);
        setActionError(message === code ? "Действие не выполнено. Подробности в журнале." : message);
      }
    } finally {
      setBusy(false);
    }
  }
  async function persistSettings(value: Settings) {
    settingsWriteEpoch.current++;
    settingsWritePending.current = true;
    try {
      return await call<Library>("save_settings", { settings: value });
    } finally {
      settingsWritePending.current = false;
      settingsWriteEpoch.current++;
    }
  }
  useEffect(() => {
    let active = true;
    call<Library>("initialize")
      .then((value) => { if (active) accept(value); })
      .catch((e) => {
        if (!active) return;
        setStartupFailed(true);
        journal.error(e);
      });
    return () => { active = false; };
  }, []);
  async function readRuntime() {
    // A command needs a fresh snapshot, even if an older poll is still in flight.
    const previous = runtimeRequest.current;
    const read = () => call<Runtime>("runtime_status");
    const request = previous ? previous.then(read, read) : read();
    runtimeRequest.current = request;
    try {
      return await request;
    } finally {
      if (runtimeRequest.current === request) runtimeRequest.current = null;
    }
  }
  useEffect(() => {
    if (!pollRuntime) return;
    let cancelled = false;
    let timer: number;
    // Cover the engine's 40 s startup budget without polling a stuck session forever.
    const fastUntil = fastRuntimePoll ? performance.now() + 45_000 : 0;
    const schedule = () => window.setTimeout(refresh, performance.now() < fastUntil ? 100 : 1000);
    const refresh = async () => {
      const epoch = runtimeEpoch.current;
      try {
        if (runtimeRequest.current) return;
        const next = await readRuntime();
        if (cancelled || epoch !== runtimeEpoch.current) return;
        if (!next.session_active) {
          previewApplied.current = null;
          setPendingSwitch(null);
        }
        setRuntime(next);
        journal.watch("runtime", null);
      } catch (e) {
        if (!cancelled && epoch === runtimeEpoch.current)
          journal.watch("runtime", "Состояние подключения: " + errorText(e));
      } finally {
        if (!cancelled) timer = schedule();
      }
    };
    if (runtime === offline) void refresh();
    else timer = schedule();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [pollRuntime, fastRuntimePoll]);
  useEffect(() => {
    document.documentElement.dataset.theme = settings?.theme ?? "dark";
  }, [settings?.theme]);
  useEffect(() => {
    if (!isAndroid || !library || demoEnabled || !isTauri()) return;
    let active = true;
    const subscription = listen<ServiceSettings>("android-services-changed", ({payload}) => {
      const previous = savedSettings.current;
      if (!active || !previous) return;
      // Discard any older library poll. Preserve unrelated edits and locally
      // modified service choices if the network changes with the form open.
      settingsWriteEpoch.current++;
      const next = {
        ...previous,
        advanced: { ...defaultAdvanced, ...previous.advanced, services: payload },
      };
      savedSettings.current = next;
      if (previewApplied.current) {
        const preview = previewApplied.current;
        previewApplied.current = {
          ...preview, advanced: { ...defaultAdvanced, ...preview.advanced, services: payload },
        };
      }
      setLibrary(current => current && ({ ...current, settings: next }));
      setSettings(current => current && mergeSettingsDraft(current, previous, next));
    });
    void subscription.catch(() => {
      if (active) journal.error("Не удалось отследить смену Wi-Fi. Правила обновятся при синхронизации.");
    });
    return () => {
      active = false;
      void subscription.then(stop => stop(), () => {});
    };
  }, [!!library, journal]);
  useEffect(() => {
    if (!library) return;
    const timer = setInterval(() => {
      if (settingsWritePending.current) return;
      const epoch = settingsWriteEpoch.current;
      void call<Library>("library")
        .then((value) => {
          journal.watch("library", null);
          if (!settingsWritePending.current && epoch === settingsWriteEpoch.current)
            accept(value);
        })
        .catch((e) => journal.watch("library", "Профили: " + errorText(e)));
    }, 5000);
    return () => clearInterval(timer);
  }, [!!library]);
  useEffect(() => {
    const listener = (event: KeyboardEvent) => {
      if (editor || modal || subscriptionDialog || subscriptionImport.trustDialog || event.defaultPrevented) return;
      if (event.key === "Escape") {
        if (context || document.querySelector('.modal, details[open] > summary:focus, .ui-select-popup:popover-open, .configuration-menu[open]')) return;
        if (showingProfiles && (checked.size || highlighted || selection.box)) {
          event.preventDefault();
          selection.clear();
          if (!phoneLayout || checked.size > 1 || selection.box) return;
        }
        if (phoneLayout && !home) {
          event.preventDefault();
          returnHome();
        }
        return;
      }
      if (
        (event.ctrlKey || event.metaKey) &&
        event.key.toLowerCase() === "i" &&
        library
      ) {
        event.preventDefault();
        reviewImport("");
      }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "f") {
        event.preventDefault();
        if (home) {
          setDrawer(true);
          requestAnimationFrame(() => document.getElementById("profile-search")?.focus());
          return;
        }
        const search = page === "journal"
          ? document.querySelector<HTMLInputElement>('.connections-mode .connections-search, .connection-log:not(.connections-mode) .log-filters input')
          : document.getElementById("profile-search");
        if (page === "profiles" || page === "journal") search?.focus();
      }
    };
    window.addEventListener("keydown", listener);
    return () => window.removeEventListener("keydown", listener);
  }, [!!library, editor, modal, subscriptionDialog, page, phoneLayout, home, context, subscriptionImport.trustDialog, showingProfiles, checked, highlighted, selection.clear, selection.box]);

  const groups = useMemo(
    () => groupSuggestions(library?.profiles ?? [], suggestedGroup),
    [library, suggestedGroup],
  );
  // The five-second library poll must preserve an unprovisioned selection.
  // Drop it only if the account was forgotten or the location disappeared.
  useEffect(() => {
    if (selected && pendingLocation(selected) && !premium.locations.has(selected)) {
      setSelected(library?.selected ?? null);
      setPendingSwitch(null);
    }
  }, [selected, premium.locations, library?.selected]);
  const profiles = useMemo(
    () =>
      (directory?.profiles ?? []).filter((p) => {
        if (!query) return true;
        const country = premium.locations.get(p.id);
        const extra = country ? country.protocol + " " + countryAliases(country) : "";
        return [p.name, p.server_label, p.server, p.port || "", p.transport, p.tls, p.protocol, p.protocol_hint, profileGroup(p), extra]
          .join(" ").toLowerCase().replaceAll("ё", "е").includes(query.trim().toLowerCase().replaceAll("ё", "е"));
      }),
    [directory, query, premium.locations],
  );
  const [protocolPicks, setProtocolPicks] = useState(readProtocolPicks);
  useEffect(() => {
    try { localStorage.setItem(PICKS_STORAGE, JSON.stringify(protocolPicks)); } catch {}
  }, [protocolPicks]);
  const connected = runtime.state === "connected";
  const delayFor = (id: string) => httpsDelay(id, runtime, testResults);
  const displayedProtocol = (server: ServerNode) =>
    preferredProtocol(server, protocolPicks, selected, connected ? runtime.profile_id : null);
  const compareRows = (a: Profile, b: Profile) => {
    if (sort === "manual") return 0;
    if (sort === "delay") return compareDelay(delayFor(a.id).ms, delayFor(b.id).ms, reverse);
    if (sort === "tcp" || sort === "speed") {
      const metric = (id: string) => {
        const r = testResults[id]?.[sort];
        return r?.ok
          ? sort === "speed"
            ? -(r.mbps ?? 0)
            : (r.latency_ms ?? Infinity)
          : Infinity;
      };
      const left = metric(a.id),
        right = metric(b.id);
      if (!Number.isFinite(left)) return Number.isFinite(right) ? 1 : 0;
      if (!Number.isFinite(right)) return -1;
      return (left - right) * (reverse ? -1 : 1);
    }
    if (sort === "port") return (a.port - b.port) * (reverse ? -1 : 1);
    return (
      (sort === "name"
        ? a.server_label || a.server || a.name
        : a[sort] || ""
      ).localeCompare(
        sort === "name"
          ? b.server_label || b.server || b.name
          : b[sort] || "",
        "ru",
      ) * (reverse ? -1 : 1)
    );
  };
  const sections = useMemo(
    () => {
      const groups = (directory ? connectionSections(directory, profiles) : []).sort((a, b) => {
        const rank = (key: string) => {
          const i = sectionOrder.indexOf(key);
          return i < 0 ? sectionOrder.length : i;
        };
        return rank(a.key) - rank(b.key);
      });
      if (sort !== "manual") {
        for (const section of groups)
          section.servers.sort((a, b) => compareRows(displayedProtocol(a), displayedProtocol(b)));
      }
      return groups;
    },
    [directory, profiles, sectionOrder, sort, reverse, testResults, protocolPicks, selected, connected, runtime.profile_id, runtime.latency_ms],
  );
  const allSections = useMemo(
    () => (directory ? connectionSections(directory, directory.profiles) : []),
    [directory],
  );
  // Test the whole group even while a search hides some of its rows.
  const groupIds = useMemo(() => new Map(allSections.map(section => [
    section.key, section.servers.flatMap(server => server.profiles.map(profile => profile.id)),
  ])), [allSections]);
  const progressSection = useMemo(() => {
    if (!groupProgress?.ids.length) return;
    const ids = new Set(groupProgress.ids);
    for (const [section, members] of groupIds) {
      if (members.length === ids.size && members.every(id => ids.has(id))) return section;
    }
  }, [groupProgress, groupIds]);
  const labels = useMemo(() => protocolLabels(allSections), [allSections]);
  const moveSection = (source: string, target: string, after: boolean) => {
    if (source === target) return;
    const keys = [
      ...new Set([...sectionOrder, ...allSections.map((s) => s.key)]),
    ];
    const next = keys.filter((key) => key !== source);
    const index = next.indexOf(target);
    if (index < 0 || !keys.includes(source)) return;
    next.splice(index + (after ? 1 : 0), 0, source);
    setSectionOrder(next);
  };
  const allServers = allSections.flatMap((section) =>
    section.servers.map((server) => ({
      ...server,
      section: section.key,
      sectionLabel: section.label,
    })),
  );
  const selectedServer = allServers.find((server) =>
    server.profiles.some((p) => p.id === selected),
  );
  const visibleProfiles = useMemo(
    () => sections.flatMap((section) =>
      query || !collapsed.has(section.key)
        ? section.servers.flatMap((server) => server.profiles)
        : [],
    ),
    [sections, query, collapsed],
  );
  const visibleIds = useMemo(() => new Set(visibleProfiles.map((p) => p.id)), [visibleProfiles]);
  // Only list actions follow filtering and folding. Keep the connection picker independent.
  useLayoutEffect(() => {
    if (checked.size) {
      const remaining = [...checked].filter((id) => visibleIds.has(id));
      if (remaining.length !== checked.size) setChecked(new Set(remaining));
    }
    if (highlighted && !visibleIds.has(highlighted)) setHighlighted(null);
    if (context?.ids.some((id) => !visibleIds.has(id))) setContext(null);
  }, [visibleIds, checked, highlighted, context]);
  const actionProfile = highlighted ?? selected;
  const active = directory?.profiles.find((p) => p.id === runtime.profile_id);
  const selectedProfile = directory?.profiles.find((p) => p.id === selected);
  useEffect(() => {
    if (selectedServer && selectedProfile)
      setProtocolPicks((old) => rememberProtocol(old, selectedServer, selectedProfile));
  }, [selectedServer?.key, selectedProfile]);
  const liveDelay = runtime.latency_ms == null ? "Нет ответа" : `${runtime.latency_ms} мс`;
  const liveTitle = `Текущая проверка HTTPS: ${liveDelay}`;
  // An automatic fallback changes the active profile without asking the
  // user to switch back. Only an explicit picker choice queues a switch.
  const localSession = isAndroid && runtime.session_active && runtime.profile_id === localServiceId;
  const switchReady = !localSession && runtime.session_active && !!selectedProfile &&
    selected === pendingSwitch && selected !== runtime.profile_id;
  const connectionLabel = (profile?: Profile) => profile?.server_label
    ? `${profile.server_label} (${labels.get(profile.id) ?? profile.protocol.toUpperCase()})`
    : profile?.name;
  const profileCaption = (profile?: Profile) => profile?.server_label
    ? <span className="connection-caption"><span>{profile.server_label}</span><b>{labels.get(profile.id) ?? profile.protocol.toUpperCase()}</b></span>
    : profile?.name;
  const connecting = !!requestingProfile || runtimeTransition;
  const switching = runtime.state === "switching" ||
    (!!requestingProfile && runtime.session_active && requestingProfile.id !== runtime.profile_id);
  const displayedProfile = requestingProfile ?? (connecting && active ? active : selectedProfile);
  const selectProfile = (id: string) => {
    setSelected(id);
    setPendingSwitch(runtime.session_active && runtime.profile_id !== id ? id : null);
    if (!pendingLocation(id)) void call("select_profile", { id }).catch(journal.error);
    // The connection bar also works in Settings. Leave the hidden list as it was.
    if (!showingProfiles) return;
    selection.selectOne(id);
    const section = allSections.find((s) =>
      s.servers.some((n) => n.profiles.some((p) => p.id === id)),
    );
    if (section)
      setCollapsed((old) => {
        const next = new Set(old);
        next.delete(section.key);
        return next;
      });
    if (query && !profiles.some((p) => p.id === id)) setQuery("");
  };
  const dirtyForm = !!(
    settings &&
    library &&
    settingsChanged(settings, library.settings)
  );
  const dirtySettings = dirtyForm || zapret.dirty;
  const serviceDraft = settings?.advanced?.services;
  const invalidPort = !!settings && !validProxyPort(settings.proxy_port);
  const serviceEdit = isAndroid && !!serviceDraft && dirtySettings && (
    JSON.stringify(serviceDraft) !== JSON.stringify(library?.settings.advanced?.services)
  );
  const missingApp = isAndroid && serviceDraft?.app_mode === "include" && !serviceDraft.apps.length;
  const localConflict = localSession && needsServiceProfile(serviceDraft?.rules);
  const manualProxyChange = (enabled: boolean) => {
    if (!settings) return;
    const mode = connectionMode(settings);
    if (enabled && mode !== "manual") draftAutomaticMode.current = mode;
    setSettings({
      ...settings,
      ...connectionModeSettings(enabled ? "manual" : draftAutomaticMode.current),
    });
  };
  async function startConnection(id: string, preview: Settings | null) {
    const profile = directory?.profiles.find((item) => item.id === id);
    journal.beginConnection(id, connectionLabel(profile) || "Профиль");
    setRequestingProfile(profile ?? null);
    try {
      if (pendingLocation(id)) {
        const country = premium.locations.get(id);
        const status = premium.status;
        if (!country || !status) throw new Error("premium_location");
        // The native command prepares the country and switches the runtime
        // under one lock. Until it succeeds the previous country is still live.
        try {
          const prepared = await call<Library>("premium_connect", { code: premiumTarget(country), preview });
          const provisioned = prepared.selected;
          if (!provisioned || !prepared.profiles.some(p => p.id === provisioned && p.protocol === profileProtocol(country.protocol)))
            throw new Error("premium_profile_expired");
          settingsWriteEpoch.current++; // Ignore library polls from before the switch.
          premium.update({ ...status, country: country.code, protocol: country.protocol, profile_id: provisioned, issue: undefined });
          accept(prepared);
          setSelected(provisioned);
          if (showingProfiles) selection.selectOne(provisioned);
        } catch (error) {
          // A gateway failure can leave the old connection active. A later
          // engine failure may already have replaced the stored device profile.
          const epoch = ++runtimeEpoch.current;
          const [current, saved] = await Promise.all([
            readRuntime().catch(() => null),
            call<Library>("library").catch(() => null),
          ]);
          if (saved) {
            settingsWriteEpoch.current++;
            accept(saved);
          }
          if (current && epoch === runtimeEpoch.current) {
            setRuntime(current);
            if (!current.session_active) previewApplied.current = null;
            else if (current.profile_id) {
              setSelected(current.profile_id);
              setPendingSwitch(null);
              if (showingProfiles) selection.selectOne(current.profile_id);
            }
          }
          throw error;
        } finally {
          void premium.load();
        }
      } else {
        await call("connect_profile", { id, preview });
      }
      previewApplied.current = preview;
      const epoch = ++runtimeEpoch.current;
      const current = await readRuntime();
      if (epoch === runtimeEpoch.current) setRuntime(current);
    } finally {
      setRequestingProfile(null);
    }
  }
  async function runLocalService() {
    journal.beginConnection(localServiceId, "Без сервера");
    await call("android_local", { enabled: true });
    runtimeEpoch.current++;
    previewApplied.current = null;
    setPendingSwitch(null);
    setRuntime(await readRuntime());
  }
  const startLocal = () => task(async () => {
    if (!isAndroid || busy || dirtySettings || connecting || runtime.session_active) return;
    const current = await readRuntime();
    if (current.session_active) {
      setRuntime(current);
      return;
    }
    if (needsServiceProfile(savedSettings.current?.advanced?.services?.rules))
      throw new Error("local_requires_profile");
    await runLocalService();
  });
  const disconnect = () => task(async () => {
    await call("disconnect");
    runtimeEpoch.current++;
    previewApplied.current = null;
    setPendingSwitch(null);
    setRuntime(offline);
  });
  async function reconnectCurrent(preview: Settings | null) {
    const current = await readRuntime();
    if (!current.session_active || !current.profile_id) {
      previewApplied.current = null;
      return;
    }
    if (isAndroid && current.profile_id === localServiceId) {
      await runLocalService();
      return;
    }
    await startConnection(current.profile_id, preview);
    // Reapplying settings must not replace a pending picker choice with the
    // active server (including an automatic fallback).
    if (selected && !pendingLocation(selected) && current.profile_id !== selected)
      await call("select_profile", { id: selected });
  }
  const quickSettings = (patch: QuickSettingsPatch) =>
    void task(async () => {
      const saved = savedSettings.current;
      if (!settings || !saved) return;
      const result = await persistSettings(applyQuickSettings(saved, patch));
      const merge = (draft: Settings | null) => applyQuickSettings(
        draft ? mergeSettingsDraft(draft, saved, result.settings) : result.settings,
        patch,
      );
      accept(result);
      // The quick choice wins for its own fields; unrelated form edits survive.
      setSettings(merge);
      // Reuse only the preview that was explicitly connected. New edits in
      // the form can still be incomplete while the quick controls are used.
      const preview = previewApplied.current
        ? applyQuickSettings(previewApplied.current, patch)
        : null;
      await reconnectCurrent(preview);
    });
  const connect = (profile?: Pick<Profile, "id">) =>
    task(async () => {
      const id = profile?.id ?? selected;
      if (!id) return;
      await startConnection(id, dirtyForm ? settings : null);
      setPendingSwitch(null);
    });
  const saveSettings = () =>
    void task(async () => {
      if (!settings || !dirtySettings || missingApp || localConflict || invalidPort) return;
      const form = document.getElementById(
        "settings-form",
      ) as HTMLFormElement | null;
      if (form && !form.reportValidity()) return;
      if (!dirtyForm) return zapret.savePreferences();
      const runningSettings = previewApplied.current ?? savedSettings.current;
      const result = await persistSettings(settings);
      accept(result);
      // Preserve edits made while validation/saving was in flight.
      setSettings((current) =>
        current && settingsChanged(current, settings)
          ? mergeSettingsDraft(current, settings, result.settings)
          : result.settings,
      );
      if (runningSettings && connectionSettingsChanged(result.settings, runningSettings))
        await reconnectCurrent(null);
      previewApplied.current = null;
      await zapret.savePreferences();
    });
  const cancelSettings = () =>
    void task(async () => {
      if (!library) return;
      // Restore the running connection too if the draft has been tried.
      if (previewApplied.current) await reconnectCurrent(null);
      draftAutomaticMode.current = savedAutomaticMode.current;
      zapret.cancelPreferences();
      setSettings(library.settings);
    });
  const activateProtocol = (id: string) => {
    if (busy || connecting) return;
    selectProfile(id);
    if (runtime.session_active && runtime.profile_id !== id) {
      const profile = directory?.profiles.find((p) => p.id === id);
      if (profile) void connect(profile);
    }
  };
  const edit = (profile: Profile) =>
    void task(async () => {
      setHighlighted(profile.id);
      setEditor(await call<ProfileDraft>("get_profile", { id: profile.id }));
    });
  const premiumActions: PremiumActions | undefined = premium.status ? {
    status: premium.status,
    locations: premium.locations,
    refresh: () => void task(() => premium.load(true)),
    renew: () => void task(async () => {
      const updated = await call<Library>("premium_renew");
      settingsWriteEpoch.current++;
      accept(updated);
      await premium.load();
      journal.append("Конфигурация Amnezia Premium обновлена.", "info");
    }),
    reload: () => premium.load(),
    active: runtime.session_active && runtime.profile_id === premium.status.profile_id,
    open: action => {
      setContext(null);
      setPremiumAction(action);
      setModal("premium");
    },
    connect: id => {
      selectProfile(id);
      if (phoneLayout) returnHome();
      void connect({ id });
    },
  } : undefined;
  const addPremium = premiumEnabled ? async (input: string) => {
    const key = unwrapLink(input);
    const status = await call<PremiumStatus>("premium_add", { key });
    premium.update(status);
    const catalog = premiumCatalog(library, status);
    const first = catalog.locations.keys().next().value;
    if (!runtime.session_active && first) {
      setSelected(status.profile_id && catalog.locations.has(status.profile_id) ? status.profile_id : first);
      setPendingSwitch(null);
    }
    setQuery("");
    setCollapsed(old => {
      const next = new Set(old);
      next.delete(premiumSection);
      return next;
    });
    setPage("profiles");
    if (phoneLayout) setDrawer(true);
    requestAnimationFrame(() => {
      const viewport = selection.container.current;
      const row = viewport?.querySelector<HTMLElement>('[data-section-key="' + premiumSection + '"]');
      if (viewport && row) {
        const top = viewport.getBoundingClientRect().top + (viewport.querySelector("thead")?.offsetHeight ?? 0);
        const delta = row.getBoundingClientRect().top - top;
        if (delta < 0 || delta > viewport.clientHeight - 100) viewport.scrollTop += delta;
      }
    });
  } : undefined;
  const reviewImport = (text: string) => {
    if (isSubscriptionLink(text)) {
      try {
        const link = unwrapLink(text);
        // Preserve the original Happ wrapper so the importer knows which format to request.
        setSubscriptionDialog({ url: /^happ:\/\//i.test(link) ? link : subscriptionTarget(link) });
      } catch (error) {
        journal.error(error);
      }
      return;
    }
    if (addPremium && isAmneziaInput(text)) {
      const key = unwrapLink(text);
      void task(async () => {
        if (await call<boolean>("premium_is_key", { text: key })) {
          setSubscriptionDialog({ url: key });
        } else {
          showProfileImport(key);
        }
      });
      return;
    }
    showProfileImport(text);
  };
  const showProfileImport = (text: string) => {
    subscriptionImport.clearError();
    setImportIssue("");
    setImportText(profilePreview(text));
    setImportGroupOverride(null);
    setModal("import");
  };
  const onImport = (event: FormEvent) => {
    event.preventDefault();
    setImportIssue("");
    if (importingSubscription) {
      void subscriptionImport.addSubscription();
      return;
    }
    void task(async () => {
      try {
        const text = amneziaKey ? unwrapLink(importText) : importText;
        if (addPremium && amneziaKey && await call<boolean>("premium_is_key", { text })) {
          await addPremium(text);
        } else {
          const value = await call<Library>("import_profiles", { text, group: importGroup });
          accept(value);
          setSelected(value.selected);
        }
        setImportText("");
        setModal(null);
      } catch (err) {
        const code = err instanceof Error ? err.message : String(err);
        const problem = errorText(code);
        setImportIssue(problem === code ? "Проверьте ссылку и формат файла." : problem);
        if (!amneziaKey || problem !== code) throw err;
      }
    });
  };

  const chooseProtocol = (id: string) => {
    selectProfile(id);
    if (phoneLayout) returnHome();
  };
  const needsProfile = !runtime.session_active && !selectedProfile;
  const powerButton = (large: boolean) => {
    const choose = needsProfile && large;
    const label = large && connecting && !busy && runtime.session_active && !switchReady ? "Отменить"
      : choose ? (directory?.profiles.length ? "Выбрать сервер" : "Добавить профиль")
      : switchReady ? "Переключить" : runtime.session_active ? "Отключить" : "Подключить";
    return <ConnectionOrb
      large={large}
      points={traffic}
      label={label}
      choose={choose}
      phase={connecting ? "connecting" : connected ? "active" : "off"}
      switching={switchReady && !connecting}
      disabled={busy || (!large && needsProfile) || (missingApp && (!runtime.session_active || switchReady))}
      onPress={() => {
        if (choose) setDrawer(true);
        else if (runtime.session_active && !switchReady) void disconnect();
        else void connect();
      }}
    />;
  };
  const stopCurrent = (
    <button className="button stop-current" aria-label="Отключить текущее подключение"
      disabled={busy} onClick={() => void disconnect()}>
      <Power size={14} />
      {home && "Отключить текущий сервер"}
    </button>
  );
  const indicators = windows && zapret.status?.available && (
    <div className="component-indicators">
      <ZapretIndicator onOpen={() => openComponent("zapret")} />
    </div>
  );
  const statusLabel = connecting ? (switching ? "Переключение" : "Подключение")
    : connected ? localSession ? "Без сервера" : (runtime.mode === "vpn" ? "VPN подключён" : "Прокси включён")
    : runtime.state === "failed" ? "Ошибка подключения" : "Не подключено";
  const currentProfile = (connecting ? displayedProfile : connected && !switchReady ? active : selectedProfile) || selectedProfile;
  const currentServer = allServers.find(server => server.profiles.some(p => p.id === currentProfile?.id));
  const rates = connected && !connecting ? traffic.at(-1) : null;

  return (
    <UpdateProvider dirty={dirtySettings}>
    <ZapretProvider value={zapret}>
    <div className={compact ? "app android compact-desktop" : isAndroid ? "app android" : "app"}>
      <WindowBar
        compact={compact}
        resizing={layout.resizing}
        onChangeLayout={() => layout.change(!compact)}
        navigation={
          <nav aria-label="Основная навигация" className={phoneLayout ? "mobile-navigation" : undefined}>
            {phoneLayout && !home && (
              <button className="nav back-home" aria-label="Назад" onClick={returnHome}>
                <ArrowLeft size={18} />
                <span>{drawer && page === "profiles" ? "Профили" : page === "settings" ? "Настройки" : page === "journal" ? "Журнал" : "Сервисы"}</span>
              </button>
            )}
            {!phoneLayout && <button
              aria-label="Профили"
              aria-current={page === "profiles" ? "page" : undefined}
              className={page === "profiles" ? "nav active" : "nav"}
              onClick={() => {
                setPage("profiles");
              }}
            >
              <List size={18} />
              <span>Профили</span>
              <b>{directory?.profiles.length ?? 0}</b>
            </button>}
            {(isAndroid || (compact && windows)) && (
              <button
                aria-label="Сервисы"
                className={page === "services" ? "nav nav-services active" : "nav nav-services"}
                aria-current={page === "services" ? "page" : undefined}
                onClick={() => {setDrawer(false); setPage("services");}}
              >
                <SlidersHorizontal size={16} aria-hidden="true" />
                <span>Сервисы</span>
              </button>
            )}
            <button
              aria-label="Настройки"
              aria-current={page === "settings" ? "page" : undefined}
              className={page === "settings" ? "nav active" : "nav"}
              onClick={() => {setDrawer(false); setPage("settings");}}
            >
              {phoneLayout ? <SettingsIcon size={18} /> : <Settings2 size={18} />}
              <span>Настройки</span>
            </button>
            {phoneLayout && (
              <button
                aria-label="Журнал"
                aria-current={page === "journal" ? "page" : undefined}
                className={page === "journal" ? "nav nav-journal active" : "nav nav-journal"}
                onClick={() => {
                  setActionError("");
                  setDrawer(false);
                  setPage("journal");
                }}
              >
                <Terminal size={17} aria-hidden="true" />
                <span>Журнал</span>
              </button>
            )}
            <UpdateAction compact busy={busy || !library || connecting} task={task} />
          </nav>
        }
        onError={journal.error}
      />
      {(!phoneLayout || dirtySettings || previewApplied.current) && <div
          className="settings-floating-actions"
          role="toolbar"
          aria-label="Несохранённые настройки"
        >
          {serviceEdit && (
            <small>
              {localConflict ? "Для маршрута через сервер сначала отключите локальный режим."
                : missingApp ? "Выберите приложения в разделе «Сервисы»."
                : runtime.session_active ? "Сохранение переподключит SBP с новыми правилами."
                : "Новые правила вступят в силу при подключении."}
            </small>
          )}
          <button
            className="button primary"
            aria-label="Сохранить настройки"
            disabled={busy || !dirtySettings || missingApp || localConflict || invalidPort}
            onClick={saveSettings}
          >
            <Check size={13} />
            Сохранить
          </button>
          <button
            className="button secondary"
            aria-label="Отменить изменения настроек"
            disabled={busy || (!dirtySettings && !previewApplied.current)}
            onClick={cancelSettings}
          >
            <Undo2 size={13} />
            Отменить
          </button>
        </div>}
      <main>
        {!library ? (
          <div className="startup-status" role="status">
            <div className="empty-state">
              {startupFailed && !busy ? <>
                <p>Не удалось загрузить настройки.</p>
                <button
                  className="button"
                  onClick={() =>
                    void task(async () =>
                      accept(await call<Library>("initialize")),
                    )
                  }
                >
                  Повторить загрузку
                </button>
              </> : <>
                <LoaderCircle className="spin" size={24} aria-hidden="true" />
                <p>Загружаем профили</p>
              </>}
            </div>
          </div>
        ) : (
          <>
            {/* ProfileActions owns the running tests. Opening the log must not cancel them. */}
            <div className="profile-sheet" ref={sheet.ref} data-sliding={sheet.moving || undefined}
              data-sheet={sheetEnabled ? (drawer ? "open" : "closed") : undefined}>
              {sheetEnabled && (
                <ProfileStrip open={drawer} handle={sheet.handle}
                  name={currentServer?.label || currentProfile?.name || (directory?.profiles.length ? "Выберите сервер" : "Нет профилей")}
                  detail={switchReady ? "Переключиться на" : currentServer?.sectionLabel}
                  protocol={currentProfile && labels.get(currentProfile.id)}
                  latency={currentProfile ? delayFor(currentProfile.id).ms : null}
                />
              )}
              <section id="profile-drawer" className="profiles-page" hidden={!showingProfiles && !sheet.moving}
                inert={!showingProfiles} aria-label="Профили">
                <div className="toolbar">
                  <div className="search" onMouseDown={focusSearchField}>
                    <ListFilter size={15} aria-hidden="true" />
                    <input
                      id="profile-search"
                      type="search"
                      aria-label="Поиск профилей"
                      placeholder={phoneLayout ? "Поиск" : "Поиск профилей"}
                      value={query}
                      onChange={(e) => setQuery(e.target.value)}
                    />
                    {query && (
                      <button className="icon-button clear-search" aria-label="Очистить поиск" onClick={() => {
                        setQuery("");
                        document.getElementById("profile-search")?.focus();
                      }}><X size={14} /></button>
                    )}
                  </div>
                  <ConfigurationMenu
                    onSubscription={() => setSubscriptionDialog({ url: "" })}
                    disabled={
                      !showingProfiles || busy || !!modal || !!editor || !!subscriptionDialog
                    }
                    onCreate={(protocol) =>
                      setEditor(newDraft(protocol))
                    }
                    onImport={reviewImport}
                    onError={journal.error}
                  />
                  <ProfileActions
                    library={testLibrary ?? library}
                    testGroupRef={testGroupRef}
                    onGroupProgress={setGroupProgress}
                    premium={premiumActions}
                    connecting={connecting}
                    visible={visibleProfiles}
                    labels={labels}
                    section={context?.sectionKey ? sections.find((s) => s.key === context.sectionKey) : undefined}
                    folded={context?.sectionKey ? collapsed.has(context.sectionKey) : false}
                    toggleSection={query ? undefined : toggleSection}
                    subscriptionOptions={subscriptionOptions}
                    setSubscriptionOptions={setSubscriptionOptions}
                    selected={actionProfile && visibleIds.has(actionProfile) ? actionProfile : null}
                    addSubscription={() => setSubscriptionDialog({ url: "" })}
                    importProfiles={reviewImport}
                    checked={checked}
                    setChecked={selection.selectMany}
                    context={context}
                    setContext={setContext}
                    select={selectProfile}
                    edit={edit}
                    create={setEditor}
                    accept={accept}
                    remove={(ids) => {
                      setDeleteTargets(new Set(ids));
                      setModal("delete");
                    }}
                    sort={(key) => {
                      setSort(key);
                      setReverse(false);
                    }}
                    result={result}
                    clearResult={clearResult}
                    task={task}
                    busy={busy}
                    enabled={
                      showingProfiles &&
                      !modal &&
                      !editor &&
                      !subscriptionDialog
                    }
                  />
                </div>
                <div
                  className="table-wrap"
                  id="server-list-scroll"
                  ref={selection.container}
                  onPointerDownCapture={selection.begin}
                  onClickCapture={selection.clickCapture}
                  onContextMenu={(e) => {
                    const target = e.target as HTMLElement;
                    if (target.closest(".server-entry, .subscription-settings-row"))
                      return;
                    e.preventDefault();
                    if (target.closest("thead, [role=separator]")) return;
                    const sectionKey = target.closest<HTMLElement>("[data-section-key]")?.dataset.sectionKey;
                    setContext({ x: e.clientX, y: e.clientY, ids: [], sectionKey });
                  }}
                >
                  {selection.box && (
                    <div
                      className="selection-marquee"
                      style={selection.box}
                      aria-hidden="true"
                    />
                  )}
                  <table aria-label="Список профилей">
                    {(!!directory?.profiles.length || !!directory?.subscriptions.length) && <thead>
                      <tr ref={profileColumns.ref}>
                        {profileHeaders.map(([key, label, className], index) => {
                          const direction = sort !== key ? "none" :
                            (key === "speed" ? !reverse : reverse) ? "descending" : "ascending";
                          const Icon = direction === "none" ? ArrowUpDown : direction === "ascending" ? ArrowUp : ArrowDown;
                          return (
                            <th key={key} className={className} aria-label={label}
                              aria-sort={key === "protocol" ? undefined : direction}>
                              {key === "protocol" ? label : (
                                <button onClick={() => cycleSort(key)}>
                                  <span>{label}</span>
                                  <Icon aria-hidden="true" size={12} />
                                </button>
                              )}
                              {index < profileHeaders.length - 1 && profileColumns.handle(index, label)}
                            </th>
                          );
                        })}
                        <th className="actions-cell" />
                      </tr>
                    </thead>}
                    <tbody>
                      {!directory?.profiles.length && !directory?.subscriptions.length && !query ? (
                        <tr>
                          <td colSpan={PROFILE_COLUMNS}>
                            <div className="start-profiles">
                              <h2>Первое подключение</h2>
                              <p>Вставьте ссылку или ключ подписки, отсканируйте QR-код или откройте файл.</p>
                              <div className="start-actions">
                              <button className="button primary" disabled={busy}
                                onClick={() => setSubscriptionDialog({ url: "" })}>
                                <Link2 size={15} /> Добавить подписку
                              </button>
                              <button className="button" disabled={busy}
                                onClick={() => reviewImport("")}>
                                <FileUp size={14} /> Импортировать профиль
                              </button>
                              </div>
                            </div>
                          </td>
                        </tr>
                      ) : <ConnectionRows
                        sections={sections}
                        groupCheck={{
                          allSections,
                          running: !!groupProgress,
                          key: progressSection,
                          percent: groupProgress?.total ? Math.floor(groupProgress.done * 100 / groupProgress.total) : 0,
                          start: (key, kind) => testGroupRef.current?.start(groupIds.get(key) ?? [], kind),
                          stop: () => testGroupRef.current?.stop(),
                          connecting,
                        }}
                        premium={premiumActions}
                        premiumMenu={button => {
                          const r = button.getBoundingClientRect();
                          setContext({ x: r.right, y: r.bottom, ids: [], sectionKey: premiumSection });
                        }}
                        options={subscriptionOptions}
                        setOptions={setSubscriptionOptions}
                        replaceLink={(replaceId) => setSubscriptionDialog({ url: "", replaceId })}
                        collapsed={collapsed}
                        toggle={toggleSection}
                        search={!!query}
                        accept={accept}
                        task={task}
                        busy={busy}
                        displayedProtocol={displayedProtocol}
                        moveSection={moveSection}
                        render={(profile, server) => {
                          const location = premium.locations.has(profile.id);
                          const checkedId = checked.has(profile.id) ? profile.id
                            : server.profiles.find((item) => checked.has(item.id))?.id;
                          const rowSelected = !!checkedId || (isAndroid && selected === profile.id);
                          return <tr
                            data-profile-id={profile.id}
                            data-selection-id={checkedId}
                            className={`server-entry ${rowSelected ? "selected" : ""} ${active?.id === profile.id && connected ? "connected" : ""}`}
                            onContextMenu={(e) => {
                              e.preventDefault();
                              const ids = checkedId ? [...checked] : [profile.id];
                              if (!checkedId) selection.selectOne(profile.id);
                              setContext({ x: e.clientX, y: e.clientY, ids, origin: "row",
                                serverIds: server.profiles.map((item) => item.id) });
                            }}
                            onClick={(e) => phoneLayout && !(e.shiftKey || e.ctrlKey || e.metaKey)
                              ? selectProfile(profile.id) : selection.pick(profile.id, e, server.profiles)}
                            onDoubleClick={(e) => {
                              if (phoneLayout || busy || e.shiftKey || e.ctrlKey || e.metaKey ||
                                  (e.target as HTMLElement).closest("button,input,select,a")) return;
                              e.preventDefault();
                              if (location) return activateProtocol(profile.id);
                              // Both clicks have already toggled the row. Keep the edit target
                              // selected without changing the protocol used for connections.
                              selection.selectOne(profile.id);
                              edit(profile);
                            }}
                            tabIndex={0}
                            aria-selected={rowSelected}
                            onKeyDown={(e) => {
                              if (e.target !== e.currentTarget) return;
                              if (e.key === "Enter" || e.key === " ") {
                                e.preventDefault();
                                e.stopPropagation();
                                if (e.repeat) return;
                                if (e.key === "Enter")
                                  chooseProtocol(profile.id);
                                else selection.pick(profile.id, e, server.profiles);
                              } else selection.navigate(e);
                            }}
                          >
                            <ServerProtocols
                              delay={delayFor(profile.id)}
                              testResults={testResults}
                              labels={labels}
                              singleClick={phoneLayout}
                              activate={phoneLayout ? chooseProtocol : activateProtocol}
                              choose={chooseProtocol}
                              context={(e, p) => {
                                e.preventDefault();
                                setContext({
                                  x: e.clientX,
                                  y: e.clientY,
                                  origin: "protocol",
                                  ids: [p.id],
                                });
                              }}
                              selected={selected}
                              server={server}
                              profile={profile}
                              active={connected ? runtime.profile_id : null}
                            />
                            <td className="metadata-column port-column">
                              {profile.port || ""}
                            </td>
                            <td className="metadata-column transport-column">
                              {profile.transport || ""}
                            </td>
                            <td className="metadata-column tls-column">
                              {profile.tls === "none"
                                ? ""
                                : profile.tls || ""}
                            </td>
                            {(["tcp", "delay", "speed"] as const).map(
                              (kind) => {
                                if (kind === "delay" && delayFor(profile.id).live) {
                                  return (
                                    <td key={kind} className="latency-column" aria-description={liveTitle}>
                                      <ProtocolReadings server={server} labels={labels} testResults={testResults}>
                                        <span className={runtime.latency_ms == null ? "test-failed" : "latency"}>
                                          {liveDelay}
                                        </span>
                                      </ProtocolReadings>
                                    </td>
                                  );
                                }
                                const result = testResults[profile.id]?.[kind];
                                const value = !result ? <span className="muted" aria-label="Не проверено" />
                                  : !result.ok ? <span className="test-failed">{result.error === "tcp_test_not_applicable" ? "Недоступно" : "Ошибка"}</span>
                                  : <span className="latency">{kind === "speed"
                                    ? (result.mbps == null ? "" : formatMbps(result.mbps))
                                    : `${result.latency_ms} мс`}</span>;
                                return (
                                  <td
                                    key={kind}
                                    className="latency-column"
                                    aria-description={
                                      result
                                        ? `${result.automatic ? "Автопроверка" : "Последняя проверка"} ${new Date(result.tested_at * 1000).toLocaleString("ru")}. ${result.error ? errorText(result.error) : !result.ok ? "Проверка не удалась" : kind === "speed" ? formatBytes(result.bytes) : "Успешно"}`
                                        : undefined
                                    }
                                  >
                                    {kind === "delay" ? <ProtocolReadings server={server} labels={labels} testResults={testResults}>
                                      {value}
                                    </ProtocolReadings> : value}
                                  </td>
                                );
                              },
                            )}
                            <td className="actions-cell"
                              onClick={(event) => event.stopPropagation()}
                              onDoubleClick={(event) => event.stopPropagation()}>
                              <button
                                className="icon-button"
                                aria-label={location ? "Действия с локацией " + server.label : `Изменить ${profile.name}`}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  if (!location) return edit(profile);
                                  const r = e.currentTarget.getBoundingClientRect();
                                  setContext({ x: r.right, y: r.bottom, ids: [profile.id], origin: "row" });
                                }}
                              >
                                {location ? <Ellipsis size={15} /> : <Pencil size={14} />}
                              </button>
                            </td>
                          </tr>;
                        }}
                      />}
                    </tbody>
                    {(profiles.length > 0 || (!query && !!directory?.subscriptions.length)) && (
                      <tfoot>
                        <tr
                          className="table-blank"
                          aria-label="Свободная область списка"
                          onClick={(e) => {
                            if (e.ctrlKey || e.metaKey || e.shiftKey) return;
                            selection.clear();
                          }}
                        >
                          <EmptyProfileCells />
                        </tr>
                      </tfoot>
                    )}
                  </table>
                  {profiles.length === 0 && !!query && (
                    <div className="empty">
                      <SearchX size={21} aria-hidden="true" />
                      <h2>Профили не найдены</h2>
                      <button className="button" onClick={() => {
                        setQuery("");
                        document.getElementById("profile-search")?.focus();
                      }}>Сбросить поиск</button>
                    </div>
                  )}
                </div>
                <OverlayScrollbar
                  viewport={selection.container}
                  controls="server-list-scroll"
                  label="Прокрутка серверов"
                />
              </section>
            </div>
            {isAndroid && page === "services" && settings && (
              <Services
                tab={serviceTab}
                localSession={localSession}
                occupied={runtime.session_active || connecting}
                dirty={dirtySettings}
                startLocal={startLocal}
                setTab={setServiceTab}
                draft={settings}
                setDraft={setSettings}
                profiles={library.profiles}
                busy={busy}
              />
            )}
            {(page === "settings" || servicePage) && settings && (
              <SettingsPanel
                automaticMode={draftAutomaticMode.current}
                compact={compact}
                servicesOnly={servicePage}
                tab={servicePage ? "zapret" : settingsTab}
                setTab={setSettingsTab}
                library={library}
                draft={settings}
                setDraft={setSettings}
                onSave={saveSettings}
                onManualProxyChange={manualProxyChange}
                accept={value => {
                  accept(value);
                  if (premium.status?.profile_id) void premium.load();
                }}
                task={task}
                busy={busy}
              />
            )}
          </>
        )}
        <ConnectionLog
          traffic={traffic}
          mobileOpen={phoneLayout ? page === "journal" : undefined}
          labels={labels}
          library={library}
          onSaved={accept}
          runtime={runtime}
          profiles={library?.profiles || []}
        />
        {isAndroid && actionError && (
          <div className="android-error" role="status">
            {actionError}
            <button className="icon-button" aria-label="Закрыть сообщение" onClick={() => setActionError("")}>
              <X size={16} />
            </button>
          </div>
        )}
        {library && (home || sheet.moving) && (
          <section ref={homeViewport} id="compact-home" className="compact-home" aria-label="Состояние подключения" inert={!home}>
            <div className="home-body">
              <div className="home-status">
                <h1 role="status">{needsProfile && !connecting
                  ? (directory?.profiles.length ? "Выбрать сервер" : "Добавить профиль")
                  : switchReady && !connecting ? "Переключить сервер" : statusLabel}</h1>
                {connecting && displayedProfile && <span className="current-server">{connectionLabel(displayedProfile)}</span>}
                {!connecting && switchReady && <span className="current-server">Сейчас {connectionLabel(active)}</span>}
                {localSession && <span>Сайты видят ваш IP</span>}
                {runtime.state === "failed" && <button className="open-log" onClick={() => setPage("journal")}>Открыть журнал</button>}
              </div>
              {powerButton(true)}
              <div className="home-stats">
                <TransferRates down={rates?.down ?? 0} up={rates?.up ?? 0}
                  totals={connected ? [formatBytes(runtime.received), formatBytes(runtime.sent)] : undefined} />
                {switchReady && !connecting && stopCurrent}
                {indicators}
                {isAndroid && localSession && (
                  <small className="local-stop-hint">Отключите локальный режим, чтобы подключить профиль.</small>
                )}
                {isAndroid && !localSession && (
                  <div className="android-connection-modes">
                    <select
                      aria-label="Способ подключения"
                      disabled={busy || connecting}
                      value={settings?.connection_mode ?? "vpn"}
                      onChange={event => quickSettings(connectionModeSettings(event.target.value === "vpn" ? "vpn" : "manual"))}
                    >
                      <option value="vpn">VPN устройства</option>
                      <option value="proxy">Локальный прокси</option>
                    </select>
                    <select
                      aria-label="Режим маршрутизации"
                      value={settings?.advanced?.routing_mode || "rules"}
                      disabled={busy || connecting}
                      onChange={event => quickSettings({ routing_mode: event.target.value as "rules" | "global" })}
                    >
                      <option value="rules">По правилам</option>
                      <option value="global">Всё через сервер</option>
                      {settings?.advanced?.routing_mode === "direct" && <option value="direct">Напрямую</option>}
                    </select>
                    {settings?.connection_mode === "proxy" && (
                      <small>HTTP и SOCKS5 на 127.0.0.1:{runtime.port ?? settings.proxy_port}</small>
                    )}
                  </div>
                )}
                {compact && (
                  <div className="android-connection-modes">
                    <ServerSelect
                      aria-label="Способ подключения"
                      disabled={busy || connecting || connectionMode(settings) === "manual" || connectionMode(library!.settings) === "manual"}
                      value={connectionMode(settings)}
                      onChange={event => quickSettings(connectionModeSettings(event.target.value === "vpn" ? "vpn" : "system"))}
                    >
                      <option value="vpn">VPN устройства</option>
                      <option value="system">Системный прокси</option>
                      {connectionMode(settings) === "manual" && <option value="manual">Локальный прокси</option>}
                    </ServerSelect>
                    <ServerSelect
                      aria-label="Режим маршрутизации"
                      value={settings?.advanced?.routing_mode || "rules"}
                      disabled={busy || connecting}
                      onChange={event => quickSettings({ routing_mode: event.target.value as "rules" | "global" })}
                    >
                      <option value="rules">По правилам</option>
                      <option value="global">Весь трафик</option>
                      {settings?.advanced?.routing_mode === "direct" && <option value="direct">Напрямую</option>}
                    </ServerSelect>
                    {connectionMode(settings) === "manual" && (
                      <small>HTTP и SOCKS5 на 127.0.0.1:{runtime.port ?? library!.settings.proxy_port}</small>
                    )}
                  </div>
                )}
              </div>
            </div>
          </section>
        )}
        {library && home && !sheet.moving && (
          <OverlayScrollbar viewport={homeViewport} controls="compact-home" label="Прокрутка состояния подключения" />
        )}
        {library && (!phoneLayout || page !== "profiles") && (
          <section
            className="connection-bar bottom-connection"
            aria-label="Состояние подключения"
          >
            {!phoneLayout && <div className="connection-icon" data-state={connecting ? "pending" : connected ? "online" : "offline"} aria-hidden="true">
              {connecting ? <LoaderCircle size={17} className="spin" /> : connected
                ? runtime.mode === "vpn" ? <ShieldCheck size={17} /> : <Network size={16} />
                : <ShieldOff size={16} />}
            </div>}
            <div className="connection-name" aria-description={connected && !connecting ? liveTitle : undefined}>
              <strong data-connected={phoneLayout && connected && !connecting ? "true" : undefined}>
                {connecting
                  ? switching ? "Переключение" : "Подключение"
                  : connected
                    ? phoneLayout
                      ? localSession ? "Без сервера" : (runtime.mode === "vpn" ? "VPN подключён" : "Прокси включён")
                      : profileCaption(active) || "Подключено"
                    : "Не подключено"}
              </strong>
              <span aria-description={connected && !connecting ? undefined : displayedProfile?.name}>
                {phoneLayout && connected && !connecting
                  ? localSession ? "Сайты видят ваш IP" : profileCaption(active)
                  : connected && !connecting
                  ? runtime.mode === "vpn"
                    ? "VPN устройства"
                    : "Прокси включён"
                  : profileCaption(displayedProfile) || (directory?.profiles.length ? "Выберите профиль" : "Нет профилей")}
              </span>
              {indicators}
            </div>
            {!phoneLayout && <div className="connection-picker">
              <span className="picker-caption">Сервер</span>
              <ServerSelect
                id="connection-server"
                aria-label="Сервер"
                value={selectedServer?.key || ""}
                disabled={busy || !allServers.length}
                onChange={(e) => {
                  const server = allServers.find(
                    (s) => s.key === e.target.value,
                  );
                  if (server)
                    selectProfile(displayedProtocol(server).id);
                }}
              >
                <option value="" disabled hidden>
                  Сервер
                </option>
                {allSections.map((section) => (
                  <optgroup key={section.key} label={section.label}>
                    {section.servers.map((server) => (
                      <option key={server.key} value={server.key}>
                        {server.label}
                      </option>
                    ))}
                  </optgroup>
                ))}
              </ServerSelect>
              <span className="picker-caption">Протокол</span>
              <ServerSelect
                id="connection-protocol"
                aria-label="Протокол"
                value={selected || ""}
                disabled={busy || !selectedServer}
                onChange={(e) => selectProfile(e.target.value)}
              >
                <option value="" disabled hidden>
                  Протокол
                </option>
                {selectedServer?.profiles.map((p) => (
                  <option key={p.id} value={p.id}>
                    {labels.get(p.id)}
                  </option>
                ))}
              </ServerSelect>
            </div>}
            {!phoneLayout && <div className="connection-controls">
              <SegmentedControl
                className="connection-modes"
                label="Способ подключения"
                value={connectionMode(settings)}
                disabled={busy || connectionMode(settings) === "manual" || connectionMode(library.settings) === "manual"}
                options={[
                  { value: "vpn", label: "VPN устройства", description: "Направлять трафик устройства через VPN-интерфейс SBP." },
                  { value: "system", label: "Системный прокси", description: "Для приложений, использующих настройки прокси Windows." },
                ]}
                onChange={value => quickSettings(connectionModeSettings(value as "vpn" | "system"))}
              />
              <div className="connection-routing">
                <SegmentedControl
                  label="Режим маршрутизации"
                  className="ui-segmented-subtle"
                  value={settings?.advanced?.routing_mode || "rules"}
                  disabled={busy}
                  options={[
                    { value: "rules", label: "По правилам", description: routingModes.rules.hint },
                    { value: "global", label: "Весь трафик", description: routingModes.global.hint },
                  ]}
                  onChange={value => quickSettings({ routing_mode: value as "rules" | "global" })}
                />
              </div>
              <small className="connection-endpoints" aria-description="HTTP и SOCKS5. LAN использует отдельный порт с логином и паролем.">
                {connectionMode(settings) === "manual" && <span>Локальный прокси</span>}
                {settings?.advanced?.routing_mode === "direct" && <span>Трафик напрямую</span>}
                <span>127.0.0.1:{runtime.port ?? library.settings.proxy_port}</span>
                <span>{runtime.lan_port ? `Порт LAN ${runtime.lan_port}` : "Только на этом ПК"}</span>
              </small>
            </div>}
            {(!phoneLayout || connected) && <div className="traffic">
              <span>
                <ArrowDown size={13} />
                {formatBytes(runtime.received)}
              </span>
              <span>
                <ArrowUp size={13} />
                {formatBytes(runtime.sent)}
              </span>
            </div>}
            <div className="connection-actions">
              {powerButton(false)}
              {switchReady && !connecting && stopCurrent}
            </div>
          </section>
        )}
      </main>
      {subscriptionDialog && (
        <SubscriptionAdd
          onPremium={addPremium}
          initialUrl={subscriptionDialog.url}
          replaceId={subscriptionDialog.replaceId}
          close={() => setSubscriptionDialog(null)}
          accept={(value) => {
            accept(value);
            setSelected(value.selected);
            setQuery("");
          }}
          task={task}
          busy={busy}
        />
      )}
      {editor && library && (
        <ProfileEditor
          initial={editor}
          library={library}
          onSaved={(value) => {
            accept(value);
            setSelected(value.selected);
            setPendingSwitch(runtime.session_active && runtime.profile_id !== value.selected
              ? value.selected
              : null);
          }}
          onClose={() => setEditor(null)}
        />
      )}
      {modal === "premium" && premiumAction && premium.status && (
        <PremiumActionDialog
          action={premiumAction}
          status={premium.status}
          setStatus={premium.update}
          close={() => { setPremiumAction(null); setModal(null); }}
          accept={accept}
        />
      )}
      {modal && modal !== "premium" && (
        <div
          className="modal-backdrop"
          style={subscriptionImport.trustDialog ? { display: "none" } : undefined}
          onClick={(e) => {
            if (e.target === e.currentTarget && !busy) setModal(null);
          }}
        >
          <section
            ref={dialogRef}
            className={modal === "delete" ? "modal delete-profiles" : "modal"}
            role="dialog"
            aria-modal="true"
            aria-labelledby="modal-title"
          >
            <header>
              <h2 id="modal-title">
                {modal === "import" ? <FileInput size={16} /> : <Trash2 size={16} />}
                {modal === "import" ? "Импорт профилей" : `Удалить ${profileCount(deleteTargets.size)}?`}
              </h2>
              <button
                className="icon-button"
                aria-label="Закрыть диалог"
                disabled={busy}
                onClick={() => setModal(null)}
              >
                <X size={18} />
              </button>
            </header>
            {modal === "import" ? (
              <form onSubmit={onImport}>
                {!importingSubscription && !amneziaKey && (
                  <>
                    <label>
                      Группа
                      <input
                        value={importGroup}
                        onChange={(e) => setImportGroupOverride(e.target.value)}
                        placeholder={suggestedGroup ? undefined : "Сохранить группы из файла"}
                        list="group-names"
                        maxLength={256}
                        required={!!suggestedGroup}
                      />
                    </label>
                  </>
                )}
                <label className="import-source">
                  Ссылки или конфигурация
                  <textarea
                    autoFocus
                    rows={9}
                    value={amneziaKey ? "Код скрыт" : importText}
                    readOnly={amneziaKey}
                    autoComplete="off"
                    onChange={(e) => {
                      setImportIssue("");
                      subscriptionImport.clearError();
                      setImportText(profilePreview(e.target.value));
                    }}
                    placeholder="Вставьте конфигурацию или ссылки по одной на строку"
                    aria-invalid={!!importIssue}
                    aria-describedby={importIssue ? "import-issue" : "import-help"}
                    required
                    spellCheck={false}
                  />
                </label>
                {amneziaKey && <button type="button" className="button" disabled={busy}
                  onClick={() => { setImportText(""); setImportIssue(""); }}>
                  <X size={14} />Очистить ключ
                </button>}
                {!importIssue && <small id="import-help" className="import-help" role="status">
                  {amneziaKey && addPremium
                    ? "После импорта профили и доступные серверы появятся в общем списке."
                    : importingSubscription
                    ? "Похоже на подписку. Профили будут обновляться по этой ссылке."
                    : "Поддерживаются ссылки, файлы .conf для AmneziaWG и WireGuard, JSON и Clash. Файл SBP можно открыть кнопкой «Из файла»."}
                </small>}
                {importIssue && <small id="import-issue" className="import-issue" role="status"><CircleAlert size={14} />{importIssue}</small>}
                {subscriptionImport.error && (
                  <small role="alert" style={{ color: "var(--danger)" }}>
                    {subscriptionImport.error}
                  </small>
                )}
                <input
                  hidden
                  type="file"
                  ref={fileInput}
                  accept=".sbp,.vpn,.txt,.conf,.json,.yaml,.yml"
                  disabled={busy}
                  aria-label="Файл профилей или подписки"
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    e.target.value = "";
                    if (!file || busy) return;
                    setImportIssue("");
                    subscriptionImport.clearError();
                    if (/\.sbp$/i.test(file.name)) {
                      subscriptionImport.importFile(file);
                      return;
                    }
                    void task(async () => {
                      if (file.size > 8 * 1024 * 1024) {
                        setImportIssue("Выберите файл меньше 8 МиБ.");
                        throw new Error("Файл больше 8 МиБ.");
                      }
                      setImportText(profilePreview(await file.text()));
                    });
                  }}
                />
                <div className="modal-actions">
                  <button
                    type="button"
                    className="button"
                    disabled={busy}
                    onClick={() => fileInput.current?.click()}
                  >
                    <FileUp size={16} />
                    Из файла
                  </button>
                  <button
                    className="button primary"
                    disabled={busy || !importText.trim()}
                  >
                    {busy ? (
                      <LoaderCircle className="spin" size={16} />
                    ) : (
                      <ClipboardPaste size={15} />
                    )}
                    {importingSubscription ? "Добавить подписку" : "Импортировать"}
                  </button>
                </div>
              </form>
            ) : (
              <>
                <div className="scroll-frame">
                  <ul ref={deletionViewport} id="deletion-list" className="deletion-list">
                    {library?.profiles
                      .filter((p) => deleteTargets.has(p.id))
                      .map((p) => (
                        <li key={p.id} data-protocol={labels.get(p.id)}>
                          <Server size={13} aria-hidden="true" /><span>{p.name}</span>
                        </li>
                      ))}
                  </ul>
                  <OverlayScrollbar viewport={deletionViewport} controls="deletion-list" label="Прокрутка списка удаления" />
                </div>
                <p>Для восстановления понадобится исходная конфигурация.</p>
                <div className="modal-actions">
                  <button className="button" disabled={busy} onClick={() => setModal(null)}>
                    Отмена
                  </button>
                  <button
                    className="button danger"
                    disabled={busy || !deleteTargets.size}
                    onClick={() =>
                      void task(async () => {
                        accept(
                          await call<Library>("remove_profiles", {
                            ids: [...deleteTargets],
                          }),
                        );
                        selection.clear();
                        setModal(null);
                      })
                    }
                  >
                    <Trash2 size={16} />
                    Удалить
                  </button>
                </div>
              </>
            )}
            <datalist id="group-names">
              {groups.map((name) => (
                <option key={name} value={name} />
              ))}
            </datalist>
          </section>
        </div>
      )}
      {subscriptionImport.trustDialog}
    </div>
    </ZapretProvider>
    </UpdateProvider>
  );
}
