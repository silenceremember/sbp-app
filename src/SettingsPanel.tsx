import "./ux-settings.css";
import { focusSearchField } from "./focusSearchField";
import { ProxyPortField } from "./ProxyPortField";
import { ToggleSwitch } from "./ToggleSwitch";
import { connectionMode } from "./connectionModes";
import { SettingLabel, useSettingsHelp } from "./SettingHint";
import { RoutingRules } from "./RoutingRules";
import { ZapretSettings } from "./ZapretSettings";
import { NetworkControls } from "./NetworkControls";
import { ServerSelect } from "./ServerSelect";
import { Updates } from "./Updates";
import { SettingsTabs } from "./SettingsTabs";
import { OverlayScrollbar } from "./OverlayScrollbar";
import { resetSettingsSection } from "./settingsReset";
import { settingsChanged } from "./settingsChanges";
import { useZapret } from "./ZapretStatus";
import {
  useEffect,
  useMemo,
  useLayoutEffect,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";
import { ListFilter, X, SlidersHorizontal, Network, Globe, Archive, Boxes, CircleCheck, FolderOpen, Gauge, RotateCcw, ShieldCheck, RefreshCw, FileJson, Undo2, TriangleAlert } from "lucide-react";
import {
  call,
  defaultAdvanced,
  isAndroid,
  defaultNetwork,
  type Settings,
  type Library,
  type AdvancedSettings,
  type RouteRule,
} from "./api";
type Props = {
  compact?: boolean;
  automaticMode?: "system" | "vpn";
  servicesOnly?: boolean;
  tab: string;
  setTab: (id: string) => void;
  library: Library;
  draft: Settings;
  setDraft: Dispatch<SetStateAction<Settings | null>>;
  onSave: () => void;
  onManualProxyChange: (enabled: boolean) => void;
  accept: (l: Library) => void;
  task: (action: () => Promise<void>) => Promise<void>;
  busy: boolean;
};
export function SettingsPanel({
  compact = false,
  automaticMode = "system",
  servicesOnly = false,
  tab,
  setTab,
  draft,
  setDraft,
  onSave,
  onManualProxyChange,
  accept,
  task,
  busy,
  library,
}: Props) {
  const set = (value: Settings) => setDraft(value);
  const [notice, setNotice] = useState(""),
    [backup, setBackup] = useState(""),
    [backupName, setBackupName] = useState(""),
    [confirmRestore, setConfirmRestore] = useState(false),
    [preview, setPreview] = useState<{
      profiles: number;
      subscriptions: number;
    } | null>(null),
    [apps, setApps] = useState<
      { name: string; family: string; enabled: boolean }[]
    >([]),
    [appsLoaded, setAppsLoaded] = useState(false),
    [appQuery, setAppQuery] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const panel = useRef<HTMLElement>(null);
  const formViewport = useRef<HTMLFormElement>(null);
  const helpViewport = useRef<HTMLElement>(null);
  const updatesViewport = useRef<HTMLElement>(null);
  const { help, activate } = useSettingsHelp(panel, tab);
  const trigger = useRef<HTMLButtonElement>(null);
  const [finding, setFinding] = useState(false);
  const [selected, setSelected] = useState<SearchHit | null>(null);
  const advanced = { ...defaultAdvanced, ...draft.advanced };
  const network = { ...defaultNetwork, ...advanced.network };
  const change = (patch: Partial<AdvancedSettings>) =>
    set({ ...draft, advanced: { ...advanced, ...patch } });
  const windows = /Windows/i.test(navigator.userAgent);
  const [factory, setFactory] = useState<Settings | null>(null);
  const { resetPreferences, preferencesChanged } = useZapret();
  useEffect(() => {
    let mounted = true;
    call<Settings>("settings_defaults").then(
      value => { if (mounted) setFactory(value); },
      () => { if (mounted) setNotice("Не удалось получить заводские настройки."); },
    );
    return () => { mounted = false; };
  }, []);
  const resetDraft = useMemo(
    () => factory && resetSettingsSection(draft, tab, factory, isAndroid ? null : automaticMode),
    [factory, draft, tab, automaticMode],
  );
  const changed = useMemo(() => resetDraft && settingsChanged(draft, resetDraft),
    [resetDraft, draft]) || (tab === "zapret" && preferencesChanged);
  const reset = resetDraft && (
    <button
      type="button"
      className="settings-reset"
      aria-label="Сбросить раздел"
      disabled={busy || !changed}
      onClick={() => {
        if (tab === "zapret") resetPreferences();
        set(resetDraft);
      }}
    >
      <RotateCcw size={14} aria-hidden="true" />
      Сбросить раздел
    </button>
  );
  const narrow = isAndroid || compact;
  const splitSections = compact && windows && !isAndroid;
  const services = splitSections && servicesOnly;
  const sections = isAndroid ? [
    ["general", "Основные"],
    ["routing", "Маршруты"],
    ["dns", "DNS"],
    ["engine", "Движки"],
    ["templates", "Шаблоны"],
    ["backup", "Копии"],
    ["updates", "Обновления"],
  ] : [
    ["general", "Основные"],
    ["proxy", "Прокси"],
    ["tun", "TUN"],
    ["engine", "Движки"],
    ["routing", compact ? "Маршруты" : "Маршрутизация"],
    ...(windows ? [["zapret", "Zapret"]] : []),
    ["dns", "DNS"],
    ["templates", "Шаблоны"],
    ["hotkeys", "Клавиши"],
    ["backup", compact ? "Копии" : "Резервные копии"],
    ["system", "Windows"],
    ["updates", "Обновления"],
  ];
  const tabs = splitSections
    ? sections.filter(([id]) => (id === "zapret") === services)
    : sections;
  useLayoutEffect(() => {
    setNotice("");
    setConfirmRestore(false);
    if (!tabs.some(([id]) => id === tab)) {
      setTab(services ? "zapret" : "general");
      return;
    }
    if (!services) {
      try {
        sessionStorage.setItem("sbp.settings-tab", tab);
      } catch {}
    }
    const scroll = panel.current?.querySelector<HTMLElement>(
      "#settings-form, .embedded-updates",
    );
    if (scroll) scroll.scrollTop = 0;
  }, [tab, splitSections, services]);
  useLayoutEffect(() => {
    if (!selected || selected.tab !== tab) return;
    const page = panel.current?.querySelector<HTMLElement>("#settings-form, .embedded-updates");
    if (page) focusSetting(page, selected);
    setSelected(null);
  }, [selected, tab]);
  useLayoutEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.code !== "KeyF" ||
          document.querySelector('[role="dialog"], .modal')) return;
      event.preventDefault();
      event.stopPropagation();
      setFinding(true);
      panel.current?.querySelector<HTMLInputElement>(".settings-find input")?.select();
    };
    window.addEventListener("keydown", shortcut, true);
    return () => window.removeEventListener("keydown", shortcut, true);
  }, []);
  const preset = (name: string) => {
    const rules: RouteRule[] =
      name === "all"
        ? []
        : [
            "10.0.0.0/8",
            "172.16.0.0/12",
            "192.168.0.0/16",
            "127.0.0.0/8",
            "fc00::/7",
          ].map((value) => ({ kind: "ip_cidr", value, action: "direct" }));
    if (name === "ru")
      for (const value of ["ru", "xn--p1ai", "su"])
        rules.push({ kind: "domain_suffix", value, action: "direct" });
    if (name === "cn")
      for (const value of ["cn", "xn--fiqs8s", "xn--fiqz9s"])
        rules.push({ kind: "domain_suffix", value, action: "direct" });
    return rules;
  };
  return (
    <section
      ref={panel}
      className="settings-page advanced-settings ui-compact-form"
      onFocusCapture={activate}
      onClickCapture={activate}
    >
      <SettingsTabs
        grid={narrow}
        reset={reset}
        finder={
          <button
            ref={trigger}
            type="button"
            className="settings-find-trigger"
            aria-label="Найти настройку"
            aria-expanded={finding}
            aria-keyshortcuts="Control+F"
            onClick={() => setFinding(!finding)}
          >
            <ListFilter size={14} aria-hidden="true" />
            <span>Найти</span>
          </button>
        }
        items={tabs}
        active={tab}
        onChange={setTab}
        label={services ? "Разделы сервисов" : undefined}
      />
      {finding && (
        <SettingsSearch
          tabs={tabs}
          lan={network.lan_enabled}
          windows={windows}
          close={(restore) => {
            setFinding(false);
            if (restore) trigger.current?.focus({ preventScroll: true });
          }}
          choose={(hit) => {
            setFinding(false);
            setSelected(hit);
            setTab(hit.tab);
          }}
        />
      )}
      {notice && (
        <p role="status" className="settings-notice">
          <CircleCheck size={14} aria-hidden="true" /> {notice}
        </p>
      )}
      {tab === "updates" ? (
        <Updates
          embedded
          viewport={updatesViewport}
          reset={narrow && reset}
          library={{ ...library, settings: draft }}
          onPreferencesChange={(updates) => set({ ...draft, updates })}
          accept={accept}
          task={task}
          busy={busy}
        />
      ) : (
        <form
          ref={formViewport}
          id="settings-form"
          data-section={tab}
          onSubmit={(e) => {
            e.preventDefault();
            onSave();
          }}
        >
          {["proxy", "tun", "engine"].includes(tab) && (
            <NetworkControls
              section={tab}
              value={network}
              change={(patch) => change({ network: { ...network, ...patch } })}
            />
          )}
          {tab === "general" && (
            <div className="settings-section settings-general">
              <h2 className="settings-title"><SlidersHorizontal size={14} /> Приложение</h2>
              {!isAndroid && <div className="setting-row">
                <SettingLabel hint="Задайте прокси в каждом приложении. VPN и системный прокси будут недоступны.">
                  Локальный прокси вручную
                </SettingLabel>
                <ToggleSwitch
                  aria-label="Локальный прокси вручную"
                  checked={connectionMode(draft) === "manual"}
                  disabled={busy}
                  onChange={event => onManualProxyChange(event.target.checked)}
                />
              </div>}
              <ProxyPortField
                value={draft.proxy_port}
                mode={connectionMode(draft)}
                onChange={(proxy_port) => set({ ...draft, proxy_port })}
              />
              <div className="setting-row">
                <SettingLabel>Тема</SettingLabel>
                <ServerSelect
                  aria-label="Тема"
                  value={draft.theme}
                  onChange={(e) => set({ ...draft, theme: e.target.value })}
                >
                  <option value="dark">Тёмная</option>
                  <option value="light">Светлая</option>
                  <option value="system">Системная</option>
                </ServerSelect>
              </div>
              <h2 className="settings-title"><Gauge size={14} /> Проверка соединения</h2>
              <label className="setting-row">
                <SettingLabel hint="SBP проверит, отвечает ли этот адрес по HTTPS через выбранный профиль.">Адрес проверки подключения</SettingLabel>
                <input
                  type="url"
                  aria-label="Адрес проверки подключения"
                  required
                  value={draft.test_url}
                  onChange={(e) => set({ ...draft, test_url: e.target.value })}
                />
              </label>
              <div className="setting-row">
                <SettingLabel hint={isAndroid
                  ? "SBP проверяет HTTPS через два независимых профиля одновременно. Если сеть сменилась или обнаружен другой VPN, прежний результат сохранится."
                  : "После сохранения SBP будет проверять HTTPS с выбранным интервалом. На Windows до четырёх независимых профилей проверяются одновременно. Текущее подключение не изменится."}>
                  Автопроверка профилей
                </SettingLabel>
                <ServerSelect
                  aria-label="Автопроверка профилей"
                  value={String(network.auto_check_minutes)}
                  onChange={(e) => change({ network: { ...network, auto_check_minutes: Number(e.target.value) } })}
                >
                  <option value="0">Выключена</option>
                  <option value="5">Каждые 5 минут</option>
                  <option value="15">Каждые 15 минут</option>
                  <option value="30">Каждые 30 минут</option>
                  <option value="60">Каждый час</option>
                </ServerSelect>
              </div>
              <label className="setting-row">
                <SettingLabel
                  hint={`С этого адреса SBP скачает до ${network.speed_test_mib} МиБ для каждого профиля.`}
                >
                  Адрес теста скорости
                </SettingLabel>
                <input
                  aria-label="URL проверки скорости"
                  type="url"
                  value={
                    draft.speed_test_url ||
                    "https://speed.cloudflare.com/__down?bytes=10000000"
                  }
                  onChange={(e) =>
                    set({ ...draft, speed_test_url: e.target.value })
                  }
                />
              </label>
            </div>
          )}
          {tab === "general" && (
            <NetworkControls
              section="tests"
              value={network}
              change={(patch) => change({ network: { ...network, ...patch } })}
            />
          )}
          {windows && tab === "zapret" && (
            <ZapretSettings
              draft={draft}
              saved={library.settings}
              onChange={(zapret) => change({ zapret })}
              task={task}
              busy={busy}
            />
          )}
          {tab === "routing" && (
            <div className="settings-section">
              <div className="setting-row">
                <SettingLabel hint="Подключаться к устройствам домашней сети без VPN, например к принтеру или роутеру.">Локальная сеть напрямую</SettingLabel>
                <ToggleSwitch
                  aria-label="Локальная сеть напрямую"
                  checked={!!advanced.bypass_lan}
                  onChange={(e) => change({ bypass_lan: e.target.checked })}
                />
              </div>
              <div className="setting-row">
                <SettingLabel hint="Блокировать соединения с рекламными доменами из списка GeoSite category-ads-all.">
                  Блокировать рекламу
                </SettingLabel>
                <ToggleSwitch
                  aria-label="Блокировать рекламу"
                  checked={!!advanced.block_ads}
                  onChange={(e) => change({ block_ads: e.target.checked })}
                />
              </div>
              <div className="setting-row">
                <SettingLabel hint="Используется, если не подошло ни одно правило.">Маршрут по умолчанию</SettingLabel>
                <ServerSelect
                  aria-label="Маршрут по умолчанию"
                  value={advanced.default_route || "proxy"}
                  onChange={(e) =>
                    change({
                      default_route: e.target.value as "proxy" | "direct",
                    })
                  }
                >
                  <option value="proxy">Выбранный профиль</option>
                  <option value="direct">
                    Напрямую, VPN только по правилам
                  </option>
                </ServerSelect>
              </div>
              <RoutingRules
                rules={advanced.rules}
                profiles={library.profiles}
                onChange={(rules) => change({ rules })}
                heading={
                  <SettingLabel hint={isAndroid
                    ? "Первое совпадение определяет маршрут. Личные правила действуют раньше правил подписки. Выбрать приложения для VPN можно на вкладке «Приложения» в разделе «Сервисы»."
                    : "Срабатывает первое подходящее правило. Личные правила важнее правил подписки. Для выбора приложений включите «VPN устройства»."}>
                    Личные правила
                  </SettingLabel>
                }
                presets={(apply) =>
                  <ServerSelect
                    aria-label="Региональный шаблон"
                    defaultValue=""
                    onChange={(e) => {
                      apply(preset(e.target.value));
                      e.target.value = "";
                    }}
                  >
                    <option disabled hidden value="">
                      Выбрать шаблон
                    </option>
                    <option value="lan">Локальные сети напрямую</option>
                    <option value="ru">
                      Локальная сеть и домены РФ напрямую
                    </option>
                    <option value="cn">
                      Локальная сеть и домены КНР напрямую
                    </option>
                    {advanced.rules.length > 0 && (
                      <option value="all">Очистить личные правила</option>
                    )}
                  </ServerSelect>
                }
              />
            </div>
          )}
          {tab === "dns" && (
            <div className="settings-section">
              <h2 className="settings-title"><Globe size={14} /> Обработка запросов</h2>
              <div className="setting-row">
                <SettingLabel>Разрешение имён</SettingLabel>
                <ServerSelect
                  aria-label="Разрешение имён"
                  value={advanced.dns_mode}
                  onChange={(e) => change({ dns_mode: e.target.value })}
                >
                  <option value="engine">Настройки движка</option>
                  <option value="proxy">
                    DNS через профиль
                  </option>
                  <option value="direct">DNS напрямую</option>
                </ServerSelect>
              </div>
              <label className="setting-row">
                <SettingLabel hint="Введите IP-адреса через запятую. Xray берёт весь список, остальные движки только первый адрес.">
                  DNS-серверы
                </SettingLabel>
                <input
                  aria-label="DNS-серверы"
                  required
                  value={draft.dns.join(", ")}
                  onChange={(e) =>
                    set({
                      ...draft,
                      dns: e.target.value.split(",").map((v) => v.trim()),
                    })
                  }
                />
              </label>
              <div className="setting-row">
                <SettingLabel hint="«Предпочитать» разрешает вторую версию IP, если адрес нужного типа недоступен.">Версия IP</SettingLabel>
                <ServerSelect
                  aria-label="Версия IP"
                  value={advanced.dns_strategy}
                  onChange={(e) => change({ dns_strategy: e.target.value })}
                >
                  <option value="prefer_ipv4">Предпочитать IPv4</option>
                  <option value="prefer_ipv6">Предпочитать IPv6</option>
                  <option value="ipv4_only">Только IPv4</option>
                  <option value="ipv6_only">Только IPv6</option>
                </ServerSelect>
              </div>
              <h2 className="settings-title"><Network size={14} /> Серверы и исключения</h2>
            </div>
          )}
          {tab === "dns" && (
            <NetworkControls
              section="dns"
              value={network}
              change={(patch) => change({ network: { ...network, ...patch } })}
            />
          )}
          {tab === "templates" && (
            <div className="settings-section">
              <label>
                <SettingLabel hint="Дополняет обычные профили Xray. Вставьте JSON с исходящими подключениями. Входящие порты задаёт SBP. Теги proxy, local и sbp-upstream зарезервированы.">
                  Шаблон Xray
                </SettingLabel>
                <textarea
                  aria-label="Шаблон Xray"
                  spellCheck={false}
                  rows={10}
                  placeholder="{}"
                  value={advanced.xray_template}
                  onChange={(e) => change({ xray_template: e.target.value })}
                />
              </label>
              <label>
                <SettingLabel hint="Добавляет исходящие подключения и конечные точки к профилям sing-box. Вставьте JSON без зарезервированных тегов proxy, local и sbp-upstream.">
                  Шаблон sing-box
                </SettingLabel>
                <textarea
                  aria-label="Шаблон sing-box"
                  spellCheck={false}
                  rows={10}
                  placeholder="{}"
                  value={advanced.singbox_template}
                  onChange={(e) => change({ singbox_template: e.target.value })}
                />
              </label>
            </div>
          )}
          {tab === "hotkeys" && (
            <div className="settings-section">
              <label className="setting-row">
                <SettingLabel hint="Переключает подключение из любого приложения. Пустое поле отключает сочетание.">
                  Подключение
                </SettingLabel>
                <input
                  aria-label="Клавиши подключения"
                  placeholder="Control+Alt+S"
                  value={advanced.hotkey_toggle}
                  onChange={(e) => change({ hotkey_toggle: e.target.value })}
                />
              </label>
              <label className="setting-row">
                <SettingLabel hint="Показывает окно SBP App, даже если оно свёрнуто в трей.">
                  Показать SBP App
                </SettingLabel>
                <input
                  aria-label="Клавиши окна"
                  placeholder="Control+Alt+H"
                  value={advanced.hotkey_show}
                  onChange={(e) => change({ hotkey_show: e.target.value })}
                />
              </label>
            </div>
          )}
          {tab === "backup" && (
            <div className="settings-section">
              <div className="toolbar settings-actions">
                <div className="settings-action">
                  <SettingLabel hint="В файл попадут профили, ключи доступа, подписки и настройки. Храните его в защищённом месте.">
                    <button
                      type="button"
                      className="button secondary"
                      disabled={busy}
                      onClick={() =>
                        void task(async () => {
                          if (await call<boolean>("export_backup"))
                            setNotice("Резервная копия сохранена.");
                        })
                      }
                    >
                      <Archive size={14} />
                      Создать резервную копию
                    </button>
                  </SettingLabel>
                </div>
                <div className="settings-action">
                  <SettingLabel hint="Сначала проверьте число профилей и подписок. Данные на устройстве изменятся только после вашего подтверждения.">
                    <button
                      type="button"
                      className="button secondary"
                      disabled={busy}
                      onClick={() => input.current?.click()}
                    >
                      <FolderOpen size={14} />
                      Выбрать копию для восстановления
                    </button>
                  </SettingLabel>
                </div>
              </div>
              <input
                hidden
                type="file"
                accept=".json"
                ref={input}
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = "";
                  if (file) {
                    setConfirmRestore(false);
                    setBackup("");
                    setBackupName("");
                    setPreview(null);
                    setNotice("");
                    void task(async () => {
                      if (file.size > 64 * 1024 * 1024)
                        throw new Error("Файл больше 64 МБ.");
                      const text = await file.text();
                      const counts = await call<{
                        profiles: number;
                        subscriptions: number;
                      }>("inspect_backup", { text });
                      setBackup(text);
                      setBackupName(file.name);
                      setPreview(counts);
                    });
                  }
                }}
              />
              {preview && (
                <div className="backup-preview">
                  <p className="backup-filename"><FileJson size={15} />{backupName}</p>
                  <p>
                    Профили: {preview.profiles}, подписки:{" "}
                    {preview.subscriptions}
                  </p>
                  {confirmRestore && (
                    <p className="backup-warning" role="alert">
                      <TriangleAlert size={14} /> Копия заменит профили, подписки и настройки на этом устройстве.
                    </p>
                  )}
                  <button
                    type="button"
                    className="button secondary"
                    disabled={busy}
                    onClick={() => {
                      setPreview(null);
                      setConfirmRestore(false);
                      setBackup("");
                      setBackupName("");
                    }}
                  >
                    Отмена
                  </button>
                  {!confirmRestore ? (
                    <button className="button secondary" type="button"
                      disabled={busy} onClick={() => setConfirmRestore(true)}>
                      <Undo2 size={14} /> Восстановить
                    </button>
                  ) : (
                  <button
                    type="button"
                    className="button danger"
                    disabled={busy}
                    onClick={() =>
                      void task(async () => {
                        const result = await call<Library>("restore_backup", {
                          text: backup,
                        });
                        accept(result);
                        set(result.settings);
                        setPreview(null);
                        setBackup("");
                        setBackupName("");
                        setNotice("Резервная копия восстановлена.");
                      })
                    }
                  >
                    Заменить данные
                  </button>
                  )}
                </div>
              )}
            </div>
          )}
          {tab === "system" && (
            <div className="settings-section">
              <div className="toolbar settings-actions">
                <div className="settings-action">
                  <SettingLabel hint="Обнуляет счётчики текущего подключения на этом устройстве. Лимит подписки на сервере не изменится.">
                    <button
                      type="button"
                      className="button secondary"
                      disabled={busy}
                      onClick={() =>
                        void task(async () => {
                          await call("clear_statistics");
                          setNotice("Счётчики текущего подключения обнулены.");
                        })
                      }
                    >
                      <RotateCcw size={14} />
                      Сбросить статистику
                    </button>
                  </SettingLabel>
                </div>
                <div className="settings-action">
                  <SettingLabel hint="Открывает в Проводнике каталог, где SBP App хранит данные приложения.">
                    <button
                      type="button"
                      className="button secondary"
                      disabled={busy}
                      onClick={() =>
                        void task(async () => {
                          await call("open_storage");
                        })
                      }
                    >
                      <FolderOpen size={14} />
                      Папка данных
                    </button>
                  </SettingLabel>
                </div>
                <div className="settings-action">
                  <SettingLabel hint="Windows запросит подтверждение. Текущее подключение прервётся при перезапуске приложения.">
                    <button
                      type="button"
                      className="button secondary"
                      disabled={busy}
                      onClick={() =>
                        void task(async () => {
                          await call("restart_as_admin");
                        })
                      }
                    >
                      <ShieldCheck size={14} />
                      Перезапустить от администратора
                    </button>
                  </SettingLabel>
                </div>
              </div>
              <div className="settings-action uwp-heading">
                <Boxes size={14} />
                <SettingLabel hint="Разрешите выбранным приложениям использовать локальный прокси. Windows запросит подтверждение.">
                  Приложения Microsoft Store
                </SettingLabel>
              </div>

              <div className="toolbar uwp-tools">
                <input
                  type="search"
                  aria-label="Поиск приложений UWP"
                  placeholder="Найти приложение"
                  value={appQuery}
                  onChange={(e) => setAppQuery(e.target.value)}
                />
                <button
                  type="button"
                  className="button secondary"
                  aria-label="Получить список приложений"
                  disabled={busy}
                  onClick={() =>
                    void task(async () => {
                      setApps(await call("uwp_apps"));
                      setAppsLoaded(true);
                    })
                  }
                >
                  <RefreshCw size={14} />
                  {appsLoaded ? "Обновить список" : "Получить список"}
                </button>
              </div>
              <div className="uwp-list">
                {appsLoaded &&
                  !apps.some((a) =>
                    a.name.toLowerCase().includes(appQuery.toLowerCase()),
                  ) && (
                    <p className="settings-empty" role="status">
                      {appQuery
                        ? "Приложения не найдены"
                        : "Нет доступных приложений Microsoft Store"}
                    </p>
                  )}
                {apps
                  .filter((a) =>
                    a.name.toLowerCase().includes(appQuery.toLowerCase()),
                  )
                  .map((a) => (
                    <div className="setting-row" key={a.family}>
                      <SettingLabel>{a.name}</SettingLabel>
                      <ToggleSwitch
                        aria-label={a.name}
                        checked={a.enabled}
                        disabled={busy}
                        onChange={(e) => {
                          const enabled = e.target.checked;
                          void task(async () => {
                            await call("set_uwp_loopback", {
                              family: a.family,
                              enabled,
                            });
                            setApps(await call("uwp_apps"));
                          });
                        }}
                      />
                    </div>
                  ))}
              </div>
            </div>
          )}
          {narrow && reset}
        </form>
      )}
      <OverlayScrollbar
        key={tab === "updates" ? "updates" : "form"}
        viewport={tab === "updates" ? updatesViewport : formViewport}
        controls={tab === "updates" ? "settings-updates" : "settings-form"}
        label="Прокрутка настроек"
      />
      {help && !narrow && (
        <>
          <aside ref={helpViewport} id="setting-description" className="settings-help-panel" aria-label="Описание настройки" aria-live="polite">
            <h2>{help.name}</h2>
            <p>{help.text}</p>
          </aside>
          <OverlayScrollbar viewport={helpViewport} controls="setting-description" label="Прокрутка описания" />
        </>
      )}
    </section>
  );
}

type SearchHit = { tab: string; section: string; label: string; keywords: string; selector?: string };

// Only expose controls available on this platform and in the current draft.
function searchIndex(tabs: string[][], lan: boolean, windows: boolean): SearchHit[] {
  type Item = [string, string?, string?] | false;
  const fields: Record<string, Item[]> = {
    general: [
      !isAndroid && ["Локальный прокси вручную", "ручной proxy локальный"],
      ["Порт SOCKS5 и HTTP", "порт локального прокси 10808 localhost port proxy"],
      ["Тема", "оформление светлая темная системная цвет"],
      ["Адрес проверки подключения", "url тест ping пинг задержка соединение"],
      ["Автопроверка профилей", "автоматическая проверка всех подключений серверов интервал расписание задержка пинг ping https"],
      ["Адрес теста скорости", "url speedtest проверка скорости"],
      ["Таймаут теста скорости, с", "timeout время ожидания"],
      ["Объём теста скорости, МиБ", "лимит размер трафик"],
    ],
    proxy: [
      ["Прокси для локальной сети", "lan"],
      lan && ["Порт LAN-прокси", "port"],
      lan && ["Логин LAN-прокси", "имя пользователя"],
      lan && ["Пароль LAN-прокси", "password"],
      ["Исключения системного прокси", "напрямую домены bypass"],
      windows && ["Добавить из Windows", "импорт исключений", ".proxy-import button"],
      ["Локальные имена напрямую", "local localhost"],
    ],
    tun: [
      ["MTU", "размер пакета"],
      ["Сетевой стек", "stack gvisor mixed system"],
      ["Автоматические маршруты", "auto route"],
      ["Строгая маршрутизация", "strict route"],
      ["IPv6 в TUN"],
    ],
    engine: [
      ["Определять домены из трафика", "sniffing сайты"],
      ["Уровень журнала", "логи логирование debug отладка log"],
      ["Отпечаток TLS", "fingerprint браузер"],
    ],
    routing: [
      ["Локальная сеть напрямую", "lan устройства"],
      ["Блокировать рекламу", "реклама блокировка ads"],
      ["Маршрут по умолчанию", "напрямую профиль"],
      ["Личные правила", "маршрутизация приложения исключения домены geosite geoip", ".routing-tools input"],
      ["Региональный шаблон", "правила регион", ".routing-tools .ui-select-trigger"],
    ],
    dns: [
      ["Разрешение имён", "режим профиль напрямую"],
      ["DNS-серверы", "список адреса"],
      ["Версия IP", "ipv4 ipv6 приоритет"],
      ["DNS для VPN и прокси", "remote doh dot https"],
      ["DNS для прямых подключений", "direct"],
      ["Начальный DNS", "bootstrap"],
      ["Отключить DNS-кэш", "кеш cache"],
      ["Блокировать HTTPS и SVCB в DNS", "ech"],
      ["Локальные имена DNS", "hosts домены"],
    ],
    templates: [["Шаблон Xray", "json"], ["Шаблон sing-box", "singbox json"]],
    hotkeys: [["Подключение", "горячие клавиши vpn отключить"], ["Показать SBP App", "горячие клавиши окно"]],
    backup: [["Создать резервную копию", "backup экспорт сохранить"], ["Выбрать копию для восстановления", "импорт восстановить backup"]],
    system: [
      ["Сбросить статистику", "счетчики трафик"],
      ["Папка данных", "файлы"],
      ["Перезапустить от администратора", "права admin"],
      ["Приложения Microsoft Store", "uwp loopback", ".uwp-tools input"],
    ],
    updates: [
      ["Проверить обновления", "версия github", ".update-actions button"],
      ["Проверять автоматически", "автообновление"],
      ["Загружать автоматически", "автообновление скачать"],
      !isAndroid && ["Устанавливать при выходе", "автообновление"],
    ],
    zapret: [
      ["Состояние", "запрет запустить остановить"],
      ["Версия", "запрет обновление скачать загрузить удалить удаление"],
      ["Автообновление Zapret", "запрет"],
      ["Сервисы", "discord дискорд youtube ютуб"],
      ["Включать VPN при сбое", "резерв"],
      ["Стратегия", "запрет"],
      ["Правила", "запрет папка файлы домены починить восстановить"],
    ],
  };
  return tabs.flatMap(([tab, section]) =>
    fields[tab].flatMap(item => {
      if (!item) return [];
      const [label, keywords = "", selector] = item;
      return [{ tab, section, label, keywords, selector }];
    }),
  );
}

function focusSetting(page: HTMLElement, hit: SearchHit) {
  const label = Array.from(page.querySelectorAll<HTMLElement>(".setting-label, button.button"))
    .find(el => el.textContent?.trim() === hit.label);
  const row = label?.closest<HTMLElement>(".setting-row, label") || label;
  const control = hit.selector ? page.querySelector<HTMLElement>(hit.selector)
    : row?.matches("button") ? row
    : row?.querySelector<HTMLElement>("input, textarea, .ui-select-trigger, button.button");
  const target = control && !control.matches(":disabled") ? control
    : row || control?.closest<HTMLElement>(".setting-row, .toolbar");
  if (!target) return;
  const highlight = target.closest<HTMLElement>(".setting-row, label") || target;
  const temporaryFocus = target.tabIndex < 0 && !target.hasAttribute("tabindex");
  if (temporaryFocus) target.tabIndex = -1;
  highlight.classList.add("found-setting");
  target.addEventListener("blur", () => {
    highlight.classList.remove("found-setting");
    if (temporaryFocus) target.removeAttribute("tabindex");
  }, { once: true });
  target.focus({ preventScroll: true });
  highlight.scrollIntoView({ block: "center", behavior: "instant" });
}

function terms(source: string) {
  return source.toLowerCase().replace(/ё/g, "е").split(/[^а-яa-z0-9]+/).filter(Boolean);
}

function SettingsSearch({ tabs, lan, windows, choose, close }: {
  tabs: string[][];
  lan: boolean;
  windows: boolean;
  choose: (hit: SearchHit) => void;
  close: (restore: boolean) => void;
}) {
  const resultsViewport = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const words = terms(query);
  const results = searchIndex(tabs, lan, windows).flatMap(hit => {
    const title = terms(hit.label);
    const tokens = [...title, ...terms(hit.keywords), ...terms(hit.section), hit.tab];
    if ((!words.length && query.trim()) ||
        !words.every(word => tokens.some(token => token.startsWith(word)))) return [];
    const score = words.reduce((sum, word) => sum +
      (title.includes(word) ? 2 : title.some(token => token.startsWith(word)) ? 1 : 0), 0);
    return [{ hit, score }];
  }).sort((a, b) => b.score - a.score);
  const active = Math.min(index, results.length - 1);
  useLayoutEffect(() => {
    const outside = (event: PointerEvent) => {
      if (!(event.target instanceof Element) || event.target.closest(".settings-find-trigger") ||
          box.current?.contains(event.target)) return;
      close(false);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [close]);
  useLayoutEffect(() => {
    box.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [active, query]);
  return (
    <div className="settings-find" ref={box}
      onBlur={event => {
        if (!event.currentTarget.contains(event.relatedTarget) &&
            !(event.relatedTarget as Element | null)?.closest(".settings-find-trigger")) close(false);
      }}
      onKeyDown={event => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          close(true);
        }
      }}
    >
      <div className="settings-find-bar" onMouseDown={focusSearchField}>
        <ListFilter size={15} aria-hidden="true" />
        <input
          autoFocus
          role="combobox"
          aria-label="Поиск по настройкам"
          aria-controls="settings-results"
          aria-autocomplete="list"
          aria-expanded="true"
          aria-activedescendant={active >= 0 ? "setting-" + active : undefined}
          placeholder="Найти параметр"
          value={query}
          onChange={e => { setQuery(e.target.value); setIndex(0); }}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === "Enter" && active >= 0) {
              event.preventDefault();
              choose(results[active].hit);
            }
            if ((event.key === "ArrowDown" || event.key === "ArrowUp") && results.length) {
              event.preventDefault();
              setIndex((active + (event.key === "ArrowDown" ? 1 : -1) + results.length) % results.length);
            }
          }}
        />
        <button type="button" aria-label="Закрыть поиск" className="icon-button" onClick={() => close(true)}>
          <X size={15} />
        </button>
      </div>
      <div ref={resultsViewport} id="settings-results" role="listbox" aria-label="Результаты поиска" onMouseDown={event => event.preventDefault()}>
        {results.map(({ hit }, i) => (
          <div role="option" id={"setting-" + i} key={hit.tab + hit.label}
            aria-selected={active === i} onClick={() => choose(hit)}>
            <span>{hit.label}</span>
            <small>{hit.section}</small>
          </div>
        ))}
      </div>
      <OverlayScrollbar viewport={resultsViewport} controls="settings-results" label="Прокрутка результатов" focusable={false} />
      {!results.length && <p role="status">Ничего не найдено</p>}
    </div>
  );
}
