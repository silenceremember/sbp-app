import { ToggleSwitch } from "./ToggleSwitch";
import { connectionMode } from "./connectionModes";
import { SettingHint, SettingLabel } from "./SettingHint";
import { RoutingRules } from "./RoutingRules";
import { NetworkControls } from "./NetworkControls";
import { ServerSelect } from "./ServerSelect";
import { Updates } from "./Updates";
import { SettingsTabs } from "./SettingsTabs";
import {
  useLayoutEffect,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";
import { Archive, FolderOpen, RotateCcw, ShieldCheck } from "lucide-react";
import {
  call,
  defaultAdvanced,
  defaultNetwork,
  type Settings,
  type Library,
  type AdvancedSettings,
  type RouteRule,
} from "./api";
type Props = {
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
  const [tab, setTab] = useState(() => {
      try {
        return sessionStorage.getItem("sbp.settings-tab") || "general";
      } catch {
        return "general";
      }
    }),
    [notice, setNotice] = useState(""),
    [backup, setBackup] = useState(""),
    [backupName, setBackupName] = useState(""),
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
  const advanced = { ...defaultAdvanced, ...draft.advanced };
  const network = { ...defaultNetwork, ...advanced.network };
  const change = (patch: Partial<AdvancedSettings>) =>
    set({ ...draft, advanced: { ...advanced, ...patch } });
  const tabs = [
    ["general", "Основные"],
    ["proxy", "Прокси"],
    ["tun", "TUN"],
    ["engine", "Движки"],
    ["routing", "Маршрутизация"],
    ["dns", "DNS"],
    ["templates", "Шаблоны"],
    ["hotkeys", "Клавиши"],
    ["backup", "Резервные копии"],
    ["system", "Windows"],
    ["updates", "Обновления"],
  ];
  useLayoutEffect(() => {
    if (!tabs.some(([id]) => id === tab)) {
      setTab("general");
      return;
    }
    try {
      sessionStorage.setItem("sbp.settings-tab", tab);
    } catch {}
    const scroll = panel.current?.querySelector<HTMLElement>(
      "#settings-form, .embedded-updates",
    );
    if (scroll) scroll.scrollTop = 0;
  }, [tab]);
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
    change({ rules });
  };
  return (
    <section
      ref={panel}
      className="settings-page advanced-settings ui-compact-form"
    >
      <SettingsTabs
        items={tabs}
        active={tab}
        onChange={(id) => {
          setTab(id);
          setNotice("");
        }}
      />
      {notice && (
        <p role="status" className="settings-notice">
          {notice}
        </p>
      )}
      {tab === "updates" ? (
        <Updates
          embedded
          library={{ ...library, settings: draft }}
          onPreferencesChange={(updates) => set({ ...draft, updates })}
          accept={accept}
          task={task}
          busy={busy}
        />
      ) : (
        <form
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
              <label className="setting-row">
                <SettingLabel hint="Укажите адрес локального HTTP/SOCKS5-прокси в нужных приложениях самостоятельно. VPN устройства и системный прокси будут недоступны. Изменение применяется после сохранения.">
                  Локальный прокси вручную
                </SettingLabel>
                <ToggleSwitch
                  aria-label="Локальный прокси вручную"
                  checked={connectionMode(draft) === "manual"}
                  disabled={busy}
                  onChange={event => onManualProxyChange(event.target.checked)}
                />
              </label>
              <label className="setting-row">
                <SettingLabel hint="Локальный HTTP и SOCKS5-прокси слушает адрес 127.0.0.1.">
                  Порт SOCKS5 / HTTP
                </SettingLabel>
                <input
                  aria-label="Порт локального прокси"
                  type="number"
                  min={1024}
                  max={65535}
                  required
                  value={draft.proxy_port}
                  onChange={(e) =>
                    set({ ...draft, proxy_port: Number(e.target.value) })
                  }
                />
              </label>
              <label className="setting-row">
                <SettingLabel>Тема</SettingLabel>
                <ServerSelect
                  value={draft.theme}
                  onChange={(e) => set({ ...draft, theme: e.target.value })}
                >
                  <option value="dark">Тёмная</option>
                  <option value="light">Светлая</option>
                  <option value="system">Системная</option>
                </ServerSelect>
              </label>
              <label className="setting-row">
                <SettingLabel>Адрес проверки подключения</SettingLabel>
                <input
                  type="url"
                  required
                  value={draft.test_url}
                  onChange={(e) => set({ ...draft, test_url: e.target.value })}
                />
              </label>
              <label className="setting-row">
                <SettingLabel
                  hint={`До ${network.speed_test_mib} МиБ на профиль.`}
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
          {tab === "routing" && (
            <div className="settings-section">
              <label className="setting-row">
                <SettingLabel>Локальная сеть напрямую</SettingLabel>
                <ToggleSwitch
                  checked={!!advanced.bypass_lan}
                  onChange={(e) => change({ bypass_lan: e.target.checked })}
                />
              </label>
              <label className="setting-row">
                <SettingLabel hint="Используется список GeoSite category-ads-all.">
                  Блокировать рекламу
                </SettingLabel>
                <ToggleSwitch
                  checked={!!advanced.block_ads}
                  onChange={(e) => change({ block_ads: e.target.checked })}
                />
              </label>
              <label className="setting-row">
                <SettingLabel>Если ни одно правило не совпало</SettingLabel>
                <ServerSelect
                  aria-label="Маршрут по умолчанию"
                  value={advanced.default_route || "proxy"}
                  onChange={(e) =>
                    change({
                      default_route: e.target.value as "proxy" | "direct",
                    })
                  }
                >
                  <option value="proxy">Через VPN / прокси</option>
                  <option value="direct">
                    Напрямую, VPN только по правилам
                  </option>
                </ServerSelect>
              </label>
              <RoutingRules
                rules={advanced.rules}
                profiles={library.profiles}
                onChange={(rules) => change({ rules })}
                heading={
                  <SettingLabel hint="Первое совпадение определяет маршрут. Правила приложений действуют в режиме VPN устройства. Личные исключения применяются раньше правил подписки и готовых настроек. GeoSite/GeoIP загружаются с MetaCubeX и обновляются раз в сутки во время работы движка.">
                    Личные исключения
                  </SettingLabel>
                }
                presets={
                  <ServerSelect
                    aria-label="Региональный шаблон"
                    defaultValue=""
                    onChange={(e) => {
                      preset(e.target.value);
                      e.target.value = "";
                    }}
                  >
                    <option disabled hidden value="">
                      Применить шаблон…
                    </option>
                    <option value="all">Всё через VPN</option>
                    <option value="lan">Локальные сети напрямую</option>
                    <option value="ru">
                      Локальные сети + домены РФ напрямую
                    </option>
                    <option value="cn">
                      Локальные сети + домены КНР напрямую
                    </option>
                  </ServerSelect>
                }
              />
            </div>
          )}
          {tab === "dns" && (
            <div className="settings-section">
              <label className="setting-row">
                <SettingLabel>Разрешение имён</SettingLabel>
                <ServerSelect
                  value={advanced.dns_mode}
                  onChange={(e) => change({ dns_mode: e.target.value })}
                >
                  <option value="engine">Настройки движка</option>
                  <option value="proxy">
                    Выбранный DNS через VPN / прокси
                  </option>
                  <option value="direct">Выбранный DNS напрямую</option>
                </ServerSelect>
              </label>
              <label className="setting-row">
                <SettingLabel hint="IP-адреса через запятую. В режиме выбранного DNS используется первый адрес; Xray получает весь список.">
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
              <label className="setting-row">
                <SettingLabel>IP-версия</SettingLabel>
                <ServerSelect
                  value={advanced.dns_strategy}
                  onChange={(e) => change({ dns_strategy: e.target.value })}
                >
                  <option value="prefer_ipv4">Предпочитать IPv4</option>
                  <option value="prefer_ipv6">Предпочитать IPv6</option>
                  <option value="ipv4_only">Только IPv4</option>
                  <option value="ipv6_only">Только IPv6</option>
                </ServerSelect>
              </label>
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
                <SettingLabel hint="Шаблон дополняет обычные профили выбранного движка. Входящие порты принадлежат приложению; исходящие подключения из шаблона добавляются к профилю. Теги proxy, local и sbp-upstream зарезервированы. Custom config использует собственный JSON.">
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
                <SettingLabel hint="Шаблон дополняет обычные профили выбранного движка. Входящие порты принадлежат приложению; исходящие подключения из шаблона добавляются к профилю. Теги proxy, local и sbp-upstream зарезервированы. Custom config использует собственный JSON.">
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
                <SettingLabel hint="Сочетание работает для выбранного профиля, в том числе вне окна приложения. Пустое поле отключает сочетание.">
                  Подключить / отключить
                </SettingLabel>
                <input
                  aria-label="Клавиши подключения"
                  placeholder="Control+Alt+S"
                  value={advanced.hotkey_toggle}
                  onChange={(e) => change({ hotkey_toggle: e.target.value })}
                />
              </label>
              <label className="setting-row">
                <SettingLabel hint="Работают и вне окна SBP App. Пустое поле отключает сочетание. Ctrl+V: импорт из буфера; Ctrl+S: QR с экрана; Ctrl+I: импорт; Ctrl+F: поиск внутри приложения.">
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
                <span className="settings-action">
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
                  <SettingHint>
                    Копия содержит профили, ключи доступа, подписки и настройки.
                    Сохраните файл в защищённом месте.
                  </SettingHint>
                </span>
                <button
                  type="button"
                  className="button secondary"
                  disabled={busy}
                  onClick={() => input.current?.click()}
                >
                  <FolderOpen size={14} />
                  Выбрать копию для восстановления
                </button>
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
                  <p className="backup-filename">{backupName}</p>
                  <p>
                    Профили: {preview.profiles}, подписки:{" "}
                    {preview.subscriptions}. Текущие данные будут заменены.
                  </p>
                  <button
                    type="button"
                    className="button danger"
                    disabled={busy}
                    onClick={() =>
                      void task(async () => {
                        if (
                          !window.confirm(
                            "Заменить текущие профили и настройки выбранной копией?",
                          )
                        )
                          return;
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
                    Восстановить
                  </button>
                </div>
              )}
            </div>
          )}
          {tab === "system" && (
            <div className="settings-section">
              <div className="toolbar settings-actions">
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
              </div>
              <h2>
                <SettingLabel hint="Доступ приложений Microsoft Store к локальному прокси. Изменение требует подтверждения Windows.">
                  UWP Loopback
                </SettingLabel>
              </h2>

              <div className="toolbar uwp-tools">
                <input
                  type="search"
                  aria-label="Поиск приложений UWP"
                  placeholder="Найти приложение…"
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
                  <RotateCcw size={14} />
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
                    <label className="setting-row" key={a.family}>
                      <SettingLabel>{a.name}</SettingLabel>
                      <ToggleSwitch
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
                    </label>
                  ))}
              </div>
            </div>
          )}
        </form>
      )}
    </section>
  );
}
