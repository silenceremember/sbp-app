import { OverlayScrollbar } from "./OverlayScrollbar";
import { formatBytes } from "./trafficSize";
import {
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";
import {
  Activity,
  AudioLines,
  Bot,
  Camera,
  CirclePlay,
  Gamepad2,
  Globe,
  Headphones,
  LoaderCircle,
  RefreshCw,
  Phone,
  Plus,
  ListFilter,
  Send,
  Trash2,
  Wifi,
  type LucideIcon,
} from "lucide-react";
import {
  call,
  defaultAdvanced,
  defaultServices,
  errorText,
  type AndroidApp,
  type Profile,
  type ServiceSettings,
  type ServiceRule,
  type ServiceRow,
  type ServiceStatus,
  type Settings,
} from "./api";
import { needsServiceProfile, serviceDomain, services, setServiceRule, supportsByeDpi } from "./serviceRules";
import { SettingHint } from "./SettingHint";
import { SettingsTabs } from "./SettingsTabs";
import { ToggleSwitch } from "./ToggleSwitch";

const icons: Record<(typeof services)[number][0], LucideIcon> = {
  telegram: Send,
  telegram_calls: Phone,
  discord: Gamepad2,
  discord_voice: AudioLines,
  youtube: CirclePlay,
  chatgpt: Bot,
  instagram: Camera,
  spotify: Headphones,
};
const routes = {
  direct: "Напрямую",
  byedpi: "ByeDPI",
  proxy: "Через сервер",
  block: "Заблокировано",
  profile: "Через профиль",
  pending: "Проверка",
  off: "",
};
const tabs = [
  ["routes", "Маршруты"],
  ["sites", "Сайты"],
  ["apps", "Приложения"],
];
type Change = (patch: Partial<ServiceSettings>) => void;

function safeError(reason: unknown, fallback: string) {
  const key = reason instanceof Error ? reason.message : String(reason);
  return /^(android_|service_)[a-z_]+$/.test(key) && errorText(key) !== key
    ? errorText(key)
    : errorText(fallback);
}

function useServiceStatus(visible: boolean, localSession: boolean) {
  const [status, setStatus] = useState<ServiceStatus>();
  const [error, setError] = useState("");
  const [probeError, setProbeError] = useState("");
  const [testing, setTesting] = useState(false);
  useEffect(() => {
    if (!visible || testing) return;
    let active = true;
    let reading = false;
    let timer: number;
    async function read() {
      if (!active || reading || document.hidden) return;
      window.clearTimeout(timer);
      reading = true;
      try {
        const next = await call<ServiceStatus>("service_status");
        if (active) {
          setStatus(next);
          setError("");
        }
      } catch (reason) {
        if (active) {
          setStatus(undefined);
          setError(safeError(reason, "service_unavailable"));
        }
      } finally {
        reading = false;
        if (active && !document.hidden) timer = window.setTimeout(read, 2500);
      }
    }
    void read();
    document.addEventListener("visibilitychange", read);
    return () => {
      active = false;
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", read);
    };
  }, [visible, testing, localSession]);
  async function probe() {
    if (testing || status?.checking) return;
    setTesting(true);
    setProbeError("");
    try {
      setStatus(await call<ServiceStatus>("service_probe"));
      setError("");
    } catch (reason) {
      setProbeError(safeError(reason, "service_unavailable"));
    } finally {
      setTesting(false);
    }
  }
  return {
    status,
    error: error || probeError,
    checking: testing || status?.checking,
    probe,
  };
}

function RouteChoice({
  value,
  onChange,
  profiles,
  name,
  inherit,
  allowByeDpi = true,
  atLimit = false,
  local,
}: {
  value: string;
  onChange: (choice: string) => void;
  profiles: Profile[];
  name: string;
  inherit: boolean;
  allowByeDpi?: boolean;
  atLimit?: boolean;
  local: boolean;
}) {
  const missing =
    value.startsWith("profile:") &&
    !profiles.some((p) => "profile:" + p.id === value);
  return (
    <select
      aria-label={"Маршрут для " + name}
      value={value}
      disabled={atLimit && value === "inherit"}
      onChange={(event) => onChange(event.target.value)}
      aria-invalid={missing || undefined}
    >
      {inherit && <option value="inherit">{local ? "Без правила" : "Как в профиле"}</option>}
      <option value="auto">Авто</option>
      <option value="direct">Напрямую</option>
      {allowByeDpi && <option value="byedpi">ByeDPI</option>}
      {!local && <option value="proxy">Через сервер</option>}
      {local && value === "proxy" && <option disabled value={value}>Нужен сервер</option>}
      <option value="block">Блокировать</option>
      {missing && (
        <option disabled value={value}>
          Нет профиля
        </option>
      )}
      {local && value.startsWith("profile:") && !missing && <option disabled value={value}>Нужен профиль</option>}
      {!local && !!profiles.length && (
        <optgroup label="Отдельный профиль">
          {profiles.map((p) => (
            <option key={p.id} value={"profile:" + p.id}>
              {p.name}
            </option>
          ))}
        </optgroup>
      )}
    </select>
  );
}

function RuleRow({
  id,
  local,
  atLimit = false,
  name,
  Icon,
  rule,
  state,
  profiles,
  change,
}: {
  id: string;
  local: boolean;
  atLimit?: boolean;
  name: string;
  Icon: LucideIcon;
  rule?: ServiceRule;
  state?: ServiceRow;
  profiles: Profile[];
  change: (value: string) => void;
}) {
  const custom = !!rule?.domain;
  const route = state && state.route !== rule?.mode ? routes[state.route] : "";
  const tested = state?.reachable != null;
  const value =
    rule?.mode === "profile"
      ? "profile:" + rule.target
      : (rule?.mode ?? "inherit");
  return (
    <div className="service-row">
      <Icon aria-hidden="true" size={17} strokeWidth={1.7} />
      <span className="service-name">{name}</span>
      <RouteChoice
        local={local}
        value={value}
        onChange={change}
        profiles={profiles}
        name={name}
        inherit={!custom}
        allowByeDpi={supportsByeDpi(id)}
        atLimit={atLimit}
      />
      {custom && (
        <button
          type="button"
          className="icon-button"
          aria-label={"Удалить " + name}
          onClick={() => change("inherit")}
        >
          <Trash2 size={16} />
        </button>
      )}
      {state && (route || tested || state.direct_bytes > 0) && (
        <div className="service-result" data-service={id}>
          {route && <span data-route={state.route}>{route}</span>}
          {tested && (
            <span className={!state.reachable ? "service-warning" : undefined}>
              {state.reachable
                ? state.latency_ms == null
                  ? "HTTPS доступен"
                  : "HTTPS " + state.latency_ms + " мс"
                : "HTTPS без ответа"}
            </span>
          )}
          {state.direct_bytes > 0 && (
            <span>
              {formatBytes(state.direct_bytes)}
              {route && (state.route === "direct" || state.route === "byedpi") ? "" : " напрямую"}
            </span>
          )}
        </div>
      )}
    </div>
  );
}

function AddSite({
  profiles,
  local,
  rules,
  add,
}: {
  profiles: Profile[];
  local: boolean;
  rules: ServiceRule[];
  add: (domain: string, value: string) => void;
}) {
  const [site, setSite] = useState("");
  const [choice, setChoice] = useState(local ? "auto" : "proxy");
  const [error, setError] = useState("");
  return (
    <form
      className="add-site"
      onSubmit={(event) => {
        event.preventDefault();
        const domain = serviceDomain(site);
        if (rules.length >= 40)
          return setError(
            "Сохранить можно до 40 правил для сервисов и сайтов.",
          );
        if (!domain)
          return setError(
            "Укажите домен без пути и порта, например example.org.",
          );
        if (rules.some((rule) => rule.domain === domain))
          return setError("Этот сайт уже в списке.");
        add(domain, choice);
        setSite("");
        setChoice(local ? "auto" : "proxy");
        setError("");
      }}
    >
      <input
        aria-label="Домен сайта"
        inputMode="url"
        autoCapitalize="none"
        spellCheck={false}
        maxLength={260}
        placeholder="example.org"
        value={site}
        onChange={(e) => {
          setError("");
          setSite(e.target.value);
        }}
      />
      <RouteChoice
        local={local}
        name="нового сайта"
        value={choice}
        onChange={setChoice}
        profiles={profiles}
        inherit={false}
      />
      <button
        className="button primary"
        disabled={!site.trim() || rules.length >= 40}
        aria-label="Добавить сайт"
      >
        <Plus size={18} />
      </button>
      {error && (
        <span role="status" className="service-warning">
          {error}
        </span>
      )}
    </form>
  );
}

function ApplicationRules({
  config,
  change,
  vpn,
}: {
  config: ServiceSettings;
  change: Change;
  vpn: boolean;
}) {
  const [apps, setApps] = useState<AndroidApp[]>();
  const [query, setQuery] = useState("");
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const selected = new Set(config.apps);
  const known = new Map(apps?.map((app) => [app.id, app.name]));
  const list = [
    ...config.apps
      .filter((id) => !known.has(id))
      .map((id) => ({ id, name: id })),
    ...(apps ?? []),
  ];
  const visible = list.filter((app) =>
    (app.name + " " + app.id)
      .toLowerCase()
      .includes(query.trim().toLowerCase()),
  );
  const loadApps = async () => {
    setPending(true);
    setError("");
    try {
      const result = await call<AndroidApp[]>("android_apps");
      setApps(
        result
          .filter((app) => app.id !== "app.sbp.client")
          .sort((a, b) => a.name.localeCompare(b.name, "ru")),
      );
    } catch (reason) {
      setError(safeError(reason, "android_apps_failed"));
    } finally {
      setPending(false);
    }
  };
  return (
    <div className="application-rules">
      <div className="service-toggle">
        <span>VPN устройства</span>
        <select
          aria-label="Приложения в VPN"
          value={config.app_mode}
          onChange={(e) =>
            change({ app_mode: e.target.value as ServiceSettings["app_mode"] })
          }
        >
          <option value="all">Все приложения</option>
          <option value="include">Только выбранные</option>
          <option value="exclude">Кроме выбранных</option>
        </select>
      </div>
      {!vpn && (
        <p className="service-warning">
          Для фильтра приложений выберите «VPN устройства» в профилях.
        </p>
      )}
      <p>
        {config.app_mode === "include"
          ? "Остальные приложения работают напрямую."
          : config.app_mode === "exclude"
            ? "Выбранные приложения работают напрямую."
            : "Измените режим, чтобы выбрать приложения или добавить исключения."}
      </p>
      {config.app_mode !== "all" && (
        <>
          <div className="app-tools">
            <button
              type="button"
              className="button"
              disabled={pending}
              onClick={loadApps}
            >
              {pending ? <LoaderCircle size={14} className="spin" /> : <RefreshCw size={14} />}
              {pending
                ? "Загрузка"
                : apps
                  ? "Обновить список"
                  : "Загрузить приложения"}
            </button>
            <span>Выбрано {selected.size}</span>
          </div>
          {error && (
            <p role="status" className="service-warning">
              {error}
            </p>
          )}
          {selected.size >= 512 && (
            <p className="service-warning">Можно выбрать до 512 приложений.</p>
          )}
          {!!list.length && (
            <label className="app-filter">
              <ListFilter size={16} aria-hidden="true" />
              <input
                type="search"
                aria-label="Поиск приложений"
                placeholder="Название или пакет"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </label>
          )}
          {!visible.length && apps && <p>Приложения не найдены.</p>}
          {visible.map((app) => (
            <div className="service-toggle" key={app.id}>
              <span>
                {app.name}
                {app.id !== app.name && <small>{app.id}</small>}
              </span>
              <ToggleSwitch
                aria-label={app.id === app.name ? app.name : app.name + " " + app.id}
                checked={selected.has(app.id)}
                disabled={selected.size >= 512 && !selected.has(app.id)}
                onChange={(e) =>
                  change({
                    apps: e.target.checked
                      ? [...config.apps, app.id]
                      : config.apps.filter((id) => id !== app.id),
                  })
                }
              />
            </div>
          ))}
        </>
      )}
    </div>
  );
}

function WifiRules({ value, change }: { value: boolean; change: Change }) {
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const alive = useRef(false);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const toggle = async (enable: boolean) => {
    setError("");
    if (!enable) return change({ remember_wifi: false });
    setPending(true);
    try {
      const allowed = await call<boolean>("android_wifi");
      if (alive.current) {
        if (allowed) change({ remember_wifi: true });
        else setError(errorText("android_wifi_permission"));
      }
    } catch (reason) {
      setError(safeError(reason, "android_wifi_unavailable"));
    } finally {
      setPending(false);
    }
  };
  return (
    <>
      <div className="service-toggle">
        <Wifi size={17} aria-hidden="true" />
        <span>
          Запоминать Wi-Fi
          <small>Применять сохранённые правила в знакомой сети</small>
        </span>
        <ToggleSwitch
          aria-label="Запоминать Wi-Fi"
          checked={value}
          disabled={pending}
          onChange={(event) => void toggle(event.target.checked)}
        />
      </div>
      {error && (
        <p role="status" className="service-warning">
          {error}
        </p>
      )}
    </>
  );
}

export function Services({
  tab,
  localSession,
  occupied,
  dirty,
  startLocal,
  setTab,
  draft,
  setDraft,
  profiles,
  busy,
}: {
  tab: string;
  localSession: boolean;
  occupied: boolean;
  dirty: boolean;
  startLocal: () => void;
  setTab: (tab: string) => void;
  draft: Settings;
  setDraft: Dispatch<SetStateAction<Settings | null>>;
  profiles: Profile[];
  busy: boolean;
}) {
  const config = draft.advanced?.services ?? defaultServices;
  const isRoutes = tab === "routes";
  const isSites = tab === "sites";
  const { status, error, checking, probe } = useServiceStatus(
    isRoutes || isSites,
    localSession,
  );
  const local = localSession;
  const localReason = occupied
    ? "Чтобы запустить локальный режим, сначала отключите профиль."
    : needsServiceProfile(config.rules)
      ? "Для работы без сервера измените правила с маршрутом через сервер или отдельный профиль."
      : dirty
        ? "Перед запуском сохраните изменения."
        : "";
  const scroll = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (scroll.current) scroll.current.scrollTop = 0;
  }, [tab]);
  function update(patch: Partial<ServiceSettings>, rulesMode = false) {
    setDraft(
      (current) =>
        current && {
          ...current,
          advanced: {
            ...defaultAdvanced,
            ...current.advanced,
            ...(rulesMode && { routing_mode: "rules" }),
            services: {
              ...defaultServices,
              ...current.advanced?.services,
              ...patch,
            },
          },
        },
    );
  }
  const routeDisabled = !local && (draft.advanced?.routing_mode || "rules") !== "rules";
  const rows = new Map(status?.rows.map((row) => [row.id, row]));
  const total =
    status?.rows.reduce((sum, row) => sum + row.direct_bytes, 0) ?? 0;
  return (
    <section className="services-page advanced-settings" aria-label="Сервисы">
      <SettingsTabs
        items={tabs}
        active={tab}
        onChange={setTab}
        label="Разделы сервисов"
      />
      <div id="service-content" className="service-content" ref={scroll}>
        {tab === "apps" && (
          <ApplicationRules
            config={config}
            change={update}
            vpn={local || draft.connection_mode === "vpn"}
          />
        )}
        {(isRoutes || isSites) && (
          <>
            <div className="service-head">
              <div>
                <strong>{status?.network || "Сеть"}</strong>
                {status?.active && (
                  <small>Напрямую за сеанс около {formatBytes(total)}</small>
                )}
              </div>
              <button
                type="button"
                className="button"
                disabled={busy || checking}
                onClick={probe}
              >
                {checking ? <LoaderCircle size={16} aria-hidden="true" className="spin" /> : <Activity size={16} aria-hidden="true" />}
                {checking ? "Проверка" : "Проверить"}
              </button>
            </div>
            {isRoutes && (
              <div className="local-service">
                {!local && (
                  <button type="button" className="button" disabled={busy || !!localReason}
                    onClick={startLocal} aria-describedby="local-service-description">
                    Без сервера
                  </button>
                )}
                <p id="local-service-description">
                  {local
                    ? "Действуют правила сервисов и фильтр приложений. Остальной трафик идёт напрямую."
                    : localReason || "Применить правила сервисов на этом устройстве."}
                </p>
              </div>
            )}
            <p className="service-privacy">
              При проверке, прямом подключении и с ByeDPI сайты видят ваш IP.
              <SettingHint>
                Проверка пропускает заблокированные сервисы и маршруты через сервер. Для проверки ByeDPI запустите подключение.
                ByeDPI обрабатывает TCP на устройстве и недоступен для звонков.
                {local ? " Резервного сервера нет." : " При сбое SBP использует активный профиль."}
              </SettingHint>
            </p>
            {error && (
              <p className="service-warning" role="status">
                {error}
              </p>
            )}
            {routeDisabled && (
              <div className="service-mode">
                <p>В этом режиме правила сервисов не действуют.</p>
                <button className="button" onClick={() => update({}, true)}>
                  Включить «По правилам»
                </button>
              </div>
            )}
            {isSites && (
              <>
                <p>Правило охватывает сайт и его поддомены.</p>
                <AddSite
                  key={String(local)}
                  local={local}
                  profiles={profiles}
                  rules={config.rules}
                  add={(domain, value) =>
                    update({
                      rules: setServiceRule(
                        config.rules,
                        "site_" +
                          crypto.getRandomValues(new Uint32Array(2)).join("_"),
                        value,
                        domain,
                      ),
                    })
                  }
                />
              </>
            )}
            {config.rules.length >= 40 && (
              <p className="service-warning">Задано 40 правил. Для нового правила удалите сайт или сбросьте маршрут сервиса.</p>
            )}
            <div className="service-rules">
              {isRoutes
                ? services.map(([id, name]) => (
                    <RuleRow
                      key={id}
                      local={local}
                      atLimit={config.rules.length >= 40}
                      id={id}
                      name={name}
                      Icon={icons[id]}
                      state={rows.get(id)}
                      profiles={profiles}
                      rule={config.rules.find((rule) => rule.id === id)}
                      change={(value) =>
                        update({
                          rules: setServiceRule(config.rules, id, value),
                        })
                      }
                    />
                  ))
                : config.rules
                    .filter((rule) => rule.domain)
                    .map((rule) => (
                      <RuleRow
                        key={rule.id}
                        local={local}
                        id={rule.id}
                        name={rule.domain}
                        Icon={Globe}
                        state={rows.get(rule.id)}
                        profiles={profiles}
                        rule={rule}
                        change={(value) =>
                          update({
                            rules: setServiceRule(
                              config.rules,
                              rule.id,
                              value,
                              rule.domain,
                            ),
                          })
                        }
                      />
                    ))}
            </div>
            <p>
              {local
                ? "«Авто» пробует прямой маршрут и ByeDPI для TCP. Резервного сервера нет. Чтобы выбрать профиль, отключите локальный режим."
                : "В режиме «Авто» SBP пробует прямой маршрут, затем ByeDPI и активный профиль. Личные правила действуют первыми."}
            </p>
            {isRoutes && (
              <>
                <WifiRules value={config.remember_wifi} change={update} />
                <p>
                  Проверка сайта не учитывает качество звонков.
                </p>
              </>
            )}
          </>
        )}
      </div>
      <OverlayScrollbar viewport={scroll} controls="service-content" label="Прокрутка сервисов" />
    </section>
  );
}
