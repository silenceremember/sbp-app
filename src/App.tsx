import { ConnectionJournal, JournalContext, useJournal } from "./journal";
import { SegmentedControl } from "./SegmentedControl";
import { SettingHint } from "./SettingHint";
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
import { useProfileSelection } from "./useProfileSelection";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { ProfileActions, type ContextTarget } from "./ProfileActions";
import { type TestKind, type TestResults } from "./api";
import { SubscriptionAdd, useSubscriptionTrust } from "./Subscriptions";
import { useSubscriptionLink } from "./useSubscriptionLink";
import { subscriptionTarget, unwrapLink } from "./subscriptionLink";
import { UpdateAction, UpdateProvider } from "./Updates";
import { WindowBar, ConnectionLog, useDemoTaskbar } from "./WindowChrome";
import { ConnectionRows, ServerProtocols } from "./ConnectionRows";
import { connectionSections, matchingProtocol, profileGroup, protocolLabels } from "./connections";
import { SettingsPanel } from "./SettingsPanel";
import { ProfileEditor } from "./ProfileEditor";
import { ConfigurationMenu } from "./ConfigurationMenu";
import { newDraft, type ProfileDraft } from "./api";
import {
  Check,
  Undo2,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  FileUp,
  List,
  LoaderCircle,
  Pencil,
  Play,
  Plus,
  Search,
  Settings2,
  Square,
  Trash2,
  X,
} from "lucide-react";
import {
  call,
  errorText,
  type Library,
  type Profile,
  type Runtime,
  type Settings,
} from "./api";

type Page = "profiles" | "settings";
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
const formatBytes = (value: number) =>
  value < 1024
    ? `${value} Б`
    : value < 1048576
      ? `${(value / 1024).toFixed(1)} КБ`
      : `${(value / 1048576).toFixed(1)} МБ`;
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
  const [library, setLibrary] = useState<Library | null>(null);
  const [subscriptionDialog, setSubscriptionDialog] = useState<{
    url: string;
    replaceId?: string;
  } | null>(null);
  const [page, setPage] = useState<Page>("profiles");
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
  const [testResults, setTestResults] = useState<TestResults>({});
  const [modal, setModal] = useState<"import" | "delete" | null>(null);
  const [importText, setImportText] = useState("");
  const importingSubscription = /^(?:https?|sbp):\/\/[^\s]+$/i.test(unwrapLink(importText));
  const [importGroup, setImportGroup] = useState("Без группы");
  const [editor, setEditor] = useState<ProfileDraft | null>(null);
  const [settings, setSettings] = useState<Settings | null>(null);
  const savedSettings = useRef<Settings | null>(null);
  const settingsWriteEpoch = useRef(0);
  const settingsWritePending = useRef(false);
  const previewApplied = useRef<Settings | null>(null);
  const runtimeEpoch = useRef(0);
  const savedAutomaticMode = useRef<"vpn" | "system">("system");
  const draftAutomaticMode = useRef<"vpn" | "system">("system");
  const [runtime, setRuntime] = useState<Runtime>(offline);
  const [busy, setBusy] = useState(false);
  const [startupFailed, setStartupFailed] = useState(false);
  const subscriptionImport = useSubscriptionTrust(task, (value) => {
    accept(value);
    setSelected(value.selected);
    setImportText("");
    setModal(null);
  });
  const dialogRef = useDialogFocus(!!modal && !subscriptionImport.trustDialog, () => {
    if (!busy) setModal(null);
  });
  const fileInput = useRef<HTMLInputElement>(null);
  useSubscriptionLink(!!library, busy || !!subscriptionDialog || !!editor || !!modal || !!subscriptionImport.trustDialog,
    (url) => {
      setPage("profiles");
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
    setChecked(
      (old) =>
        new Set(
          [...old].filter((id) => value.profiles.some((p) => p.id === id)),
        ),
    );
    setHighlighted((old) =>
      value.profiles.some((p) => p.id === old) ? old : null,
    );
    const previous = savedSettings.current;
    savedSettings.current = value.settings;
    setSettings((current) =>
      current && previous
        ? mergeSettingsDraft(current, previous, value.settings)
        : value.settings,
    );
    setSelected((old) =>
      value.profiles.some((p) => p.id === old) ? old : value.selected,
    );
  };
  async function task(action: () => Promise<void>) {
    setBusy(true);
    try {
      await action();
    } catch (e) {
      journal.error(e);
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
  useEffect(() => {
    if (!library) return;
    let cancelled = false;
    const refresh = async () => {
      const epoch = runtimeEpoch.current;
      try {
        const next = await call<Runtime>("runtime_status");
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
      }
    };
    void refresh();
    const timer = setInterval(refresh, 1000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [!!library]);
  useEffect(() => {
    document.documentElement.dataset.theme = settings?.theme ?? "dark";
  }, [settings?.theme]);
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
      if (editor || modal || subscriptionDialog) return;
      if (
        (event.ctrlKey || event.metaKey) &&
        event.key.toLowerCase() === "i" &&
        library
      ) {
        event.preventDefault();
        setModal("import");
      }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "f") {
        event.preventDefault();
        document.getElementById("profile-search")?.focus();
      }
    };
    window.addEventListener("keydown", listener);
    return () => window.removeEventListener("keydown", listener);
  }, [!!library, editor, modal, subscriptionDialog]);

  const groups = useMemo(
    () => [...new Set(library?.profiles.map(profileGroup) ?? [])].sort(),
    [library],
  );
  const profiles = useMemo(
    () =>
      (library?.profiles ?? [])
        .filter((p) =>
          `${p.name} ${p.server_label || ""} ${p.server} ${p.port} ${p.transport || ""} ${p.tls || ""} ${p.protocol} ${profileGroup(p)}`
            .toLowerCase()
            .includes(query.toLowerCase()),
        )
        .sort((a, b) => {
          if (sort === "manual") return 0;
          if (sort === "tcp" || sort === "delay" || sort === "speed") {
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
        }),
    [library, query, sort, reverse, testResults],
  );
  const sections = useMemo(
    () =>
      (library ? connectionSections(library, profiles) : []).sort((a, b) => {
        const rank = (key: string) => {
          const i = sectionOrder.indexOf(key);
          return i < 0 ? sectionOrder.length : i;
        };
        return rank(a.key) - rank(b.key);
      }),
    [library, profiles, sectionOrder],
  );
  const allSections = useMemo(
    () => (library ? connectionSections(library, library.profiles) : []),
    [library],
  );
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
  const visibleProfiles = sections.flatMap((section) =>
    query || !collapsed.has(section.key)
      ? section.servers.flatMap((server) => server.profiles)
      : [],
  );
  const active = library?.profiles.find((p) => p.id === runtime.profile_id);
  const selectedProfile = library?.profiles.find((p) => p.id === selected);
  const connected = runtime.state === "connected";
  // An automatic fallback changes the active profile without asking the
  // user to switch back. Only an explicit picker choice queues a switch.
  const switchReady = runtime.session_active && !!selectedProfile &&
    selected === pendingSwitch && selected !== runtime.profile_id;
  const connectionLabel = (profile?: Profile) => profile?.server_label
    ? `${profile.server_label} / ${labels.get(profile.id)}`
    : profile?.name;
  useDemoTaskbar(runtime);
  const connecting =
    !!requestingProfile || runtime.state === "connecting" || runtime.state === "switching";
  const displayedProfile = requestingProfile ?? (connecting && active ? active : selectedProfile);
  const selectProfile = (id: string) => {
    setHighlighted(id);
    setSelected(id);
    setPendingSwitch(runtime.session_active && runtime.profile_id !== id ? id : null);
    setChecked(new Set([id]));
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
    void call("select_profile", { id }).catch(journal.error);
  };
  const dirtySettings = !!(
    settings &&
    library &&
    settingsChanged(settings, library.settings)
  );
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
    const profile = library?.profiles.find((item) => item.id === id);
    journal.beginConnection(id, connectionLabel(profile) || "Профиль");
    setRequestingProfile(profile ?? null);
    try {
      await call("connect_profile", { id, preview });
      previewApplied.current = preview;
      runtimeEpoch.current++;
      setRuntime(await call<Runtime>("runtime_status"));
    } finally {
      setRequestingProfile(null);
    }
  }
  const disconnect = () => task(async () => {
    await call("disconnect");
    runtimeEpoch.current++;
    previewApplied.current = null;
    setPendingSwitch(null);
    setRuntime(offline);
  });
  async function reconnectCurrent(preview: Settings | null) {
    const current = await call<Runtime>("runtime_status");
    if (!current.session_active || !current.profile_id) {
      previewApplied.current = null;
      return;
    }
    await startConnection(current.profile_id, preview);
    // Reapplying settings must not replace a pending picker choice with the
    // active server (including an automatic fallback).
    if (selected && current.profile_id !== selected)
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
  const connect = (profile?: Profile) =>
    task(async () => {
      const id = profile?.id ?? selected;
      if (!id) return;
      await startConnection(id, dirtySettings ? settings : null);
      setPendingSwitch(null);
    });
  const saveSettings = () =>
    void task(async () => {
      if (!settings || !dirtySettings) return;
      const form = document.getElementById(
        "settings-form",
      ) as HTMLFormElement | null;
      if (form && !form.reportValidity()) return;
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
    });
  const cancelSettings = () =>
    void task(async () => {
      if (!library) return;
      // Restore the running connection too if the draft has been tried.
      if (previewApplied.current) await reconnectCurrent(null);
      draftAutomaticMode.current = savedAutomaticMode.current;
      setSettings(library.settings);
    });
  const activateProtocol = (id: string) => {
    if (busy || connecting) return;
    selectProfile(id);
    if (runtime.session_active && runtime.profile_id !== id) {
      const profile = library?.profiles.find((p) => p.id === id);
      if (profile) void connect(profile);
    }
  };
  const edit = (profile: Profile) =>
    void task(async () => {
      setHighlighted(profile.id);
      setEditor(await call<ProfileDraft>("get_profile", { id: profile.id }));
    });
  const reviewImport = (text: string) => {
    if (/^(?:https?|sbp):\/\/[^\s]+$/i.test(unwrapLink(text))) {
      try {
        setSubscriptionDialog({ url: subscriptionTarget(text) });
      } catch (error) {
        journal.error(error);
      }
      return;
    }
    subscriptionImport.clearError();
    setImportText(text);
    setImportGroup("Без группы");
    setModal("import");
  };
  const onImport = (event: FormEvent) => {
    event.preventDefault();
    if (importingSubscription) {
      void subscriptionImport.addSubscription(importText);
      return;
    }
    void task(async () => {
      const value = await call<Library>("import_profiles", {
        text: importText,
        group: importGroup,
      });
      accept(value);
      setSelected(value.selected);
      setImportText("");
      setModal(null);
    });
  };

  return (
    <UpdateProvider dirty={dirtySettings}>
    <div className="app">
      <WindowBar
        navigation={
          <nav aria-label="Основная навигация">
            <button
              aria-label="Профили"
              className={page === "profiles" ? "nav active" : "nav"}
              onClick={() => {
                setPage("profiles");
              }}
            >
              <List size={18} />
              <span>Профили</span>
              <b>{library?.profiles.length ?? 0}</b>
            </button>
            <button
              aria-label="Настройки"
              className={page === "settings" ? "nav active" : "nav"}
              onClick={() => setPage("settings")}
            >
              <Settings2 size={18} />
              <span>Настройки</span>
            </button>
            <UpdateAction compact busy={busy || !library || connecting} task={task} />
          </nav>
        }
        onError={journal.error}
      />
      <div
          className="settings-floating-actions"
          role="toolbar"
          aria-label="Несохранённые настройки"
        >
          <button
            className="button primary"
            aria-label="Сохранить настройки"
            disabled={busy || !dirtySettings}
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
        </div>
      <main>
        {!library ? (
          <div className="startup-status" role="status">
            <div className="empty-state">
              {startupFailed && !busy ? (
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
              ) : (
                <LoaderCircle className="spin" size={24} />
              )}
              <p>
                {startupFailed && !busy
                  ? "Не удалось загрузить настройки."
                  : "Загрузка подключений…"}
              </p>
            </div>
          </div>
        ) : (
          <>
            {page === "profiles" && (
              <section className="profiles-page">
                <div className="toolbar">
                  <div className="search">
                    <Search size={16} />
                    <input
                      id="profile-search"
                      type="search"
                      aria-label="Поиск профилей"
                      placeholder="Найти профиль, сервер, протокол…"
                      value={query}
                      onChange={(e) => setQuery(e.target.value)}
                    />
                  </div>
                  <ConfigurationMenu
                    onSubscription={() => setSubscriptionDialog({ url: "" })}
                    disabled={
                      busy || !!modal || !!editor || !!subscriptionDialog
                    }
                    onCreate={(protocol) =>
                      setEditor(newDraft(protocol, "Без группы"))
                    }
                    onImport={reviewImport}
                    onError={journal.error}
                  />
                  <ProfileActions
                    library={library}
                    visible={visibleProfiles}
                    selected={highlighted || selected}
                    addSubscription={() => setSubscriptionDialog({ url: "" })}
                    importProfiles={reviewImport}
                    checked={checked}
                    setChecked={setChecked}
                    context={context}
                    setContext={setContext}
                    select={selectProfile}
                    edit={edit}
                    create={setEditor}
                    accept={accept}
                    remove={(ids) => {
                      setChecked(new Set(ids));
                      setModal("delete");
                    }}
                    sort={(key) => {
                      setSort(key);
                      setReverse(false);
                    }}
                    result={(id, result) =>
                      setTestResults((old) => ({
                        ...old,
                        [id]: { ...old[id], [result.kind]: result },
                      }))
                    }
                    task={task}
                    busy={busy}
                    enabled={
                      page === "profiles" &&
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
                  onPointerDown={selection.begin}
                  onClickCapture={selection.clickCapture}
                  onContextMenu={(e) => {
                    if ((e.target as HTMLElement).closest(".server-entry"))
                      return;
                    e.preventDefault();
                    setContext({ x: e.clientX, y: e.clientY, ids: [] });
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
                    <thead>
                      <tr>
                        {(["name"] as const).map((key) => (
                          <th
                            key={key}
                            aria-sort={
                              sort === key
                                ? reverse
                                  ? "descending"
                                  : "ascending"
                                : "none"
                            }
                          >
                            <button onClick={() => cycleSort(key)}>
                              Сервер
                              {sort === key ? (
                                reverse ? (
                                  <ArrowDown size={12} />
                                ) : (
                                  <ArrowUp size={12} />
                                )
                              ) : (
                                <ArrowUpDown size={12} />
                              )}
                            </button>
                          </th>
                        ))}
                        <th className="protocols-column">Протоколы</th>
                        {(
                          [
                            ["port", "Порт"],
                            ["transport", "Транспорт"],
                            ["tls", "TLS"],
                          ] as const
                        ).map(([key, label]) => (
                          <th
                            key={key}
                            aria-sort={
                              sort === key
                                ? reverse
                                  ? "descending"
                                  : "ascending"
                                : "none"
                            }
                            className={`metadata-column ${key}-column`}
                          >
                            <button onClick={() => cycleSort(key)}>
                              {label}
                              {sort === key &&
                                (reverse ? (
                                  <ArrowDown size={12} />
                                ) : (
                                  <ArrowUp size={12} />
                                ))}
                            </button>
                          </th>
                        ))}
                        {(
                          [
                            ["tcp", "TCP"],
                            ["delay", "HTTPS"],
                            ["speed", "Мбит/с"],
                          ] as const
                        ).map(([key, label]) => (
                          <th
                            className="latency-column"
                            key={key}
                            aria-sort={
                              sort === key
                                ? (key === "speed" ? !reverse : reverse)
                                  ? "descending"
                                  : "ascending"
                                : "none"
                            }
                          >
                            <button onClick={() => cycleSort(key)}>
                              {label}
                              {sort === key ? (
                                (key === "speed" ? !reverse : reverse) ? (
                                  <ArrowDown size={12} />
                                ) : (
                                  <ArrowUp size={12} />
                                )
                              ) : (
                                <ArrowUpDown size={12} />
                              )}
                            </button>
                          </th>
                        ))}
                        <th className="actions-cell" />
                      </tr>
                    </thead>
                    <tbody>
                      {!library.profiles.length && !library.subscriptions.length && !query ? (
                        <tr>
                          <td colSpan={9}>
                            <div className="start-profiles">
                              <button className="button primary" disabled={busy}
                                onClick={() => setSubscriptionDialog({ url: "" })}>
                                <Plus size={14} /> Добавить подписку
                              </button>
                              <button className="button" disabled={busy}
                                onClick={() => reviewImport("")}>
                                <FileUp size={14} /> Импортировать профиль
                              </button>
                            </div>
                          </td>
                        </tr>
                      ) : <ConnectionRows
                        sections={sections}
                        replaceLink={(replaceId) => setSubscriptionDialog({ url: "", replaceId })}
                        collapsed={collapsed}
                        toggle={toggleSection}
                        search={!!query}
                        accept={accept}
                        task={task}
                        busy={busy}
                        active={connected ? runtime.profile_id : null}
                        selected={highlighted || selected}
                        select={(id, e) =>
                          e ? selection.pick(id, e) : setHighlighted(id)
                        }
                        moveSection={moveSection}
                        render={(profile, server, choose) => (
                          <tr
                            data-profile-id={profile.id}
                            key={profile.id}
                            className={`server-entry ${checked.has(profile.id) ? "selected" : ""} ${active?.id === profile.id && connected ? "connected" : ""}`}
                            onContextMenu={(e) => {
                              e.preventDefault();
                              const ids = checked.has(profile.id)
                                ? [...checked]
                                : [profile.id];
                              if (!checked.has(profile.id))
                                setChecked(new Set());
                              setHighlighted(profile.id);
                              setContext({ x: e.clientX, y: e.clientY, ids });
                            }}
                            onClick={(e) => selection.pick(profile.id, e)}
                            onDoubleClick={(e) => {
                              if (busy || (e.target as HTMLElement).closest("button,input,select,a")) return;
                              e.preventDefault();
                              edit(profile);
                            }}
                            tabIndex={0}
                            aria-selected={checked.has(profile.id)}
                            onKeyDown={(e) => {
                              if (
                                e.target === e.currentTarget &&
                                (e.key === "Enter" || e.key === " ")
                              ) {
                                e.preventDefault();
                                e.stopPropagation();
                                if (e.key === "Enter")
                                  selectProfile(profile.id);
                                else selection.pick(profile.id, e);
                              }
                            }}
                          >
                            <ServerProtocols
                              labels={labels}
                              activate={activateProtocol}
                              context={(e, p) => {
                                e.preventDefault();
                                const ids = checked.has(p.id)
                                  ? [...checked]
                                  : [p.id];
                                if (!checked.has(p.id)) setChecked(new Set());
                                choose(p.id);
                                setContext({
                                  x: e.clientX,
                                  y: e.clientY,
                                  ids,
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
                                const result = testResults[profile.id]?.[kind];
                                return (
                                  <td
                                    key={kind}
                                    className="latency-column"
                                    title={
                                      result
                                        ? `${new Date(result.tested_at * 1000).toLocaleTimeString("ru")}: ${result.error ? errorText(result.error) : kind === "speed" ? formatBytes(result.bytes) : "Успешно"}`
                                        : undefined
                                    }
                                  >
                                    {result ? (
                                      result.ok ? (
                                        <span className="latency">
                                          {kind === "speed"
                                            ? result.mbps?.toFixed(1)
                                            : `${result.latency_ms} мс`}
                                        </span>
                                      ) : (
                                        <span className="test-failed">
                                          {result.error ===
                                          "tcp_test_not_applicable"
                                            ? "н/д"
                                            : "Ошибка"}
                                        </span>
                                      )
                                    ) : kind === "delay" &&
                                      active?.id === profile.id &&
                                      runtime.latency_ms !== null ? (
                                      <span className="latency">
                                        {runtime.latency_ms} мс
                                      </span>
                                    ) : (
                                      <span className="muted" aria-label="Не проверено" />
                                    )}
                                  </td>
                                );
                              },
                            )}
                            <td className="actions-cell">
                              <button
                                className="icon-button"
                                aria-label={`Изменить ${profile.name}`}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  edit(profile);
                                }}
                              >
                                <Pencil size={14} />
                              </button>
                            </td>
                          </tr>
                        )}
                      />}
                    </tbody>
                  </table>
                  {profiles.length === 0 && !!query && (
                    <div className="empty">
                      <h2>Профили не найдены</h2>
                      <button className="button" onClick={() => {
                        setQuery("");
                        document.getElementById("profile-search")?.focus();
                      }}>Сбросить поиск</button>
                    </div>
                  )}
                  <div
                    className="table-blank"
                    aria-label="Свободная область списка"
                    onClick={(e) => {
                      if (e.ctrlKey || e.metaKey || e.shiftKey) return;
                      setHighlighted(null);
                      setChecked(new Set());
                    }}
                  />
                </div>
                <OverlayScrollbar
                  viewport={selection.container}
                  controls="server-list-scroll"
                  label="Прокрутка серверов"
                />
              </section>
            )}
            {page === "settings" && settings && (
              <SettingsPanel
                library={library}
                draft={settings}
                setDraft={setSettings}
                onSave={saveSettings}
                onManualProxyChange={manualProxyChange}
                accept={accept}
                task={task}
                busy={busy}
              />
            )}
          </>
        )}
        <ConnectionLog
          labels={labels}
          library={library}
          onSaved={accept}
          runtime={runtime}
          profiles={library?.profiles || []}
        />
        {library && (
          <section
            className="connection-bar bottom-connection"
            aria-label="Состояние подключения"
          >
            <div
              className={`status-dot ${connecting ? "pending" : connected ? "online" : ""}`}
            />
            <div className="connection-name">
              <strong>
                {connecting
                  ? "Подключение…"
                  : connected
                    ? connectionLabel(active) || "Подключено"
                    : "Не подключено"}
              </strong>
              <span title={connected && !connecting ? undefined : displayedProfile?.name}>
                {connected && !connecting
                  ? runtime.mode === "vpn"
                    ? "VPN устройства"
                    : `Прокси 127.0.0.1:${runtime.port}`
                  : connectionLabel(displayedProfile) || "Выберите профиль"}
              </span>
            </div>
            <div className="connection-picker">
              <label htmlFor="connection-server">Сервер</label>
              <ServerSelect
                id="connection-server"
                value={selectedServer?.key || ""}
                disabled={busy || !allServers.length}
                onChange={(e) => {
                  const server = allServers.find(
                    (s) => s.key === e.target.value,
                  );
                  if (server)
                    selectProfile(matchingProtocol(server, selectedProfile).id);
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
              <label htmlFor="connection-protocol">Протокол</label>
              <ServerSelect
                id="connection-protocol"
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
            </div>
            <div className="connection-controls">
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
                <SettingHint>
                  {routingModes[settings?.advanced?.routing_mode || "rules"].hint}
                </SettingHint>
              </div>
              <small className="connection-endpoints" title="HTTP и SOCKS5. LAN использует отдельный порт с логином и паролем.">
                {connectionMode(settings) === "manual" && <span>Локальный прокси</span>}
                {settings?.advanced?.routing_mode === "direct" && <span>Трафик напрямую</span>}
                <span>127.0.0.1:{runtime.port ?? library.settings.proxy_port}</span>
                <span>{runtime.lan_port ? `LAN :${runtime.lan_port}` : "LAN выкл."}</span>
              </small>
            </div>
            <div className="traffic">
              <span>
                <ArrowDown size={13} />
                {formatBytes(runtime.received)}
              </span>
              <span>
                <ArrowUp size={13} />
                {formatBytes(runtime.sent)}
              </span>
            </div>
            <div className="connection-actions">
              <button
                className={`button ${!runtime.session_active || switchReady ? "primary" : ""}`}
                disabled={busy || (!runtime.session_active && !selectedProfile)}
                onClick={() =>
                  runtime.session_active && !switchReady
                    ? void disconnect()
                    : void connect()
                }
              >
                {connecting ? (
                  <LoaderCircle className="spin" size={15} />
                ) : runtime.session_active && !switchReady ? (
                  <Square size={13} />
                ) : (
                  <Play size={14} />
                )}{" "}
                {runtime.session_active
                  ? switchReady
                    ? "Переключить"
                    : "Отключить"
                  : "Подключить"}
              </button>
              {switchReady && (
                <button
                  className="button"
                  aria-label="Отключить текущее подключение"
                  title="Отключить текущее подключение"
                  disabled={busy}
                  onClick={() => void disconnect()}
                >
                  <Square size={13} />
                </button>
              )}
            </div>
          </section>
        )}
      </main>
      {subscriptionDialog && (
        <SubscriptionAdd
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
      {modal && (
        <div
          className="modal-backdrop"
          style={subscriptionImport.trustDialog ? { display: "none" } : undefined}
          onClick={(e) => {
            if (e.target === e.currentTarget && !busy) setModal(null);
          }}
        >
          <section
            ref={dialogRef}
            className="modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="modal-title"
          >
            <header>
              <h2 id="modal-title">
                {modal === "import" ? "Импорт профилей" : "Удалить профили?"}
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
                {!importingSubscription && (
                  <>
                    <label>
                      Группа
                      <input
                        value={importGroup}
                        onChange={(e) => setImportGroup(e.target.value)}
                        list="group-names"
                        maxLength={256}
                        required
                      />
                    </label>
                  </>
                )}
                <label>
                  Ссылки или конфигурация
                  <textarea
                    autoFocus
                    rows={9}
                    value={importText}
                    onChange={(e) => {
                      subscriptionImport.clearError();
                      setImportText(e.target.value);
                    }}
                    placeholder="vless://…&#10;vmess://…&#10;&#10;или конфигурация [Interface] / JSON / Clash YAML"
                    required
                    spellCheck={false}
                  />
                </label>
                {subscriptionImport.error && (
                  <small role="alert" style={{ color: "var(--danger)" }}>
                    {subscriptionImport.error}
                  </small>
                )}
                <input
                  hidden
                  type="file"
                  ref={fileInput}
                  accept=".sbp,.txt,.conf,.json,.yaml,.yml"
                  disabled={busy}
                  aria-label="Файл профилей или подписки"
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    e.target.value = "";
                    if (!file || busy) return;
                    subscriptionImport.clearError();
                    if (/\.sbp$/i.test(file.name)) {
                      subscriptionImport.importFile(file);
                      return;
                    }
                    void task(async () => {
                      if (file.size > 8 * 1024 * 1024)
                        throw new Error("Файл больше 8 МиБ.");
                      setImportText(await file.text());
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
                      <Plus size={16} />
                    )}
                    {importingSubscription ? "Добавить подписку" : "Импортировать"}
                  </button>
                </div>
              </form>
            ) : (
              <>
                <p>
                  Будет удалено профилей: {checked.size}. Их можно снова
                  импортировать из исходных конфигураций.
                </p>
                <ul className="deletion-list">
                  {library?.profiles
                    .filter((p) => checked.has(p.id))
                    .map((p) => (
                      <li key={p.id}>{p.name}</li>
                    ))}
                </ul>
                <div className="modal-actions">
                  <button className="button" onClick={() => setModal(null)}>
                    Отмена
                  </button>
                  <button
                    className="button danger"
                    disabled={busy}
                    onClick={() =>
                      void task(async () => {
                        accept(
                          await call<Library>("remove_profiles", {
                            ids: [...checked],
                          }),
                        );
                        setChecked(new Set());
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
    </UpdateProvider>
  );
}
