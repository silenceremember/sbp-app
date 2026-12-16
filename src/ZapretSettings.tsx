import { Download, FolderOpen, LoaderCircle, Play, RefreshCw, Square } from "lucide-react";
import { call, defaultZapret, type Settings, type ZapretStatus } from "./api";
import { useZapret } from "./ZapretStatus";
import { ServerSelect } from "./ServerSelect";
import { SettingHint, SettingLabel } from "./SettingHint";
import { ToggleSwitch } from "./ToggleSwitch";

type Options = typeof defaultZapret;
type Props = {
  draft: Settings;
  saved: Settings;
  onChange: (value: Options) => void;
  task: (action: () => Promise<void>) => Promise<void>;
  busy: boolean;
};

export function zapretAction(
  status: ZapretStatus | null | undefined,
  options: Options,
) {
  if (!status) return null;
  if (status.running)
    return status.owned
      ? ({ command: "stop_zapret", disabled: false } as const)
      : null;
  if (!status.available) return null;
  return {
    command: "start_zapret",
    disabled:
      !(options.discord || options.youtube) ||
      !status.strategies.includes(options.strategy),
  } as const;
}

export function zapretUpdate(status: ZapretStatus | null | undefined) {
  if (!status?.available || !status.latest) return null;
  const normalized = (v: string) => v.trim().replace(/^v/i, "");
  return normalized(status.latest).localeCompare(
    normalized(status.version),
    "en",
    { numeric: true },
  ) > 0
    ? status.latest
    : null;
}

function statusText(status: ZapretStatus | null | undefined) {
  if (status === undefined) return "Проверяем";
  if (!status) return "Статус недоступен";
  if (!status.running) return status.available ? "Остановлен" : "Не загружен";
  if (!status.owned) return "Запущен вне SBP App";
  return status.active_strategy
    ? "Запущен с " + status.active_strategy
    : "Запущен";
}

export function zapretHint(draft: Settings, saved: Settings) {
  const {
    routing_mode = "rules",
    default_route,
    network,
    zapret = defaultZapret,
  } = draft.advanced ?? {};
  const previous = saved.advanced?.zapret ?? defaultZapret;
  const changed =
    zapret.discord !== previous.discord || zapret.youtube !== previous.youtube;
  if (!zapret.discord && !zapret.youtube)
    return changed
      ? "Сохраните настройки для отключения"
      : "Выберите сервис для запуска";
  if (routing_mode !== "rules")
    return "Для автоисключений при активном VPN выберите «По правилам»";
  if (default_route === "direct")
    return "Для автоисключений выберите маршрут по умолчанию «Выбранный профиль»";
  if (draft.connection_mode === "vpn" && network?.sniff === false)
    return "Для автоисключений в TUN включите «Определять домены из трафика»";
  if (
    changed ||
    (zapret.strategy ?? defaultZapret.strategy) !==
      (previous.strategy ?? defaultZapret.strategy) ||
    saved.advanced?.default_route === "direct" ||
    (saved.advanced?.routing_mode ?? "rules") !== "rules" ||
    (saved.connection_mode === "vpn" &&
      saved.advanced?.network?.sniff === false)
  )
    return "Сохраните изменения";
  return "";
}

export function zapretNeedsRestart(
  status: ZapretStatus | null | undefined,
  options: Options,
) {
  return !!(
    status?.running &&
    status.owned &&
    ((status.active_strategy && status.active_strategy !== options.strategy) ||
      (typeof status.active_discord === "boolean" &&
        status.active_discord !== options.discord) ||
      (typeof status.active_youtube === "boolean" &&
        status.active_youtube !== options.youtube))
  );
}

export function ZapretSettings({ draft, saved, onChange, task, busy }: Props) {
  const { status, setStatus, pending, setPending } = useZapret();
  const options = { ...defaultZapret, ...draft.advanced?.zapret };
  const hint = status?.running && !options.discord && !options.youtube
    ? "Чтобы пропускать сервисы напрямую, выберите их в списке"
    : zapretHint(draft, saved);
  const action = zapretAction(status, options);
  const update = zapretUpdate(status);
  const locked = busy || !!pending;
  const strategies = status?.strategies ?? [];
  const missing = !strategies.includes(options.strategy);
  const needsRestart = zapretNeedsRestart(status, options);

  function run(command: NonNullable<typeof pending>, enabled?: boolean) {
    if (!status || locked) return;
    if (
      (command === "start_zapret" || command === "stop_zapret") &&
      (command !== action?.command || action.disabled)
    )
      return;
    if (command === "download_zapret" && status.running) return;
    void task(async () => {
      setPending(command);
      try {
        if (command === "open_zapret_folder") {
          await call<void>(command);
        } else {
          setStatus(
            await call<ZapretStatus>(
              command,
              command === "start_zapret"
                ? options
                : enabled === undefined
                  ? undefined
                  : { enabled },
            ),
          );
        }
      } finally {
        setPending(null);
      }
    });
  }

  return (
    <div className="settings-section zapret-settings">
      <div className="setting-row">
        <SettingLabel hint="Zapret работает и без VPN. Чтобы запустить его отдельно, выберите сервисы и стратегию.">
          Состояние
        </SettingLabel>
        <div className="zapret-options">
          <span role="status" className="zapret-status" data-running={status?.running}>
            {status === undefined && <LoaderCircle size={14} className="spin" />}
            {statusText(status)}
          </span>
          {status && action && (
            <span className="settings-action">
              <button
                type="button"
                className="button"
                disabled={action.disabled || locked}
                onClick={() => run(action.command)}
              >
                {pending === action.command ? <LoaderCircle size={14} className="spin" /> :
                  status.running ? <Square size={14} /> : <Play size={14} />}
                {status.running
                  ? pending === "stop_zapret"
                    ? "Останавливаем"
                    : "Остановить Zapret"
                  : pending === "start_zapret"
                    ? "Запускаем"
                    : "Запустить Zapret"}
              </button>
              <SettingHint>
                {status.running
                  ? "При выходе из SBP App Zapret остановится автоматически. После добавления сервиса может понадобиться перезапуск Zapret."
                  : "Выберите стратегию и хотя бы один сервис. При запуске Windows запросит права администратора."}
              </SettingHint>
            </span>
          )}
          {needsRestart && !missing && (
            <span className="zapret-hint">
              Чтобы применить изменения, перезапустите Zapret
            </span>
          )}
        </div>
      </div>
      <div className="setting-row">
        <SettingLabel hint="Чтобы установить новую версию вручную, сначала остановите Zapret.">
          Версия
        </SettingLabel>
        <div className="zapret-options">
          {status?.available && <span>{status.version}</span>}
          {status && (!status.running || update) && (
            <button
              type="button"
              className="button"
              disabled={locked || status.running}
              onClick={() => run("download_zapret")}
            >
              {pending === "download_zapret" ? <LoaderCircle size={14} className="spin" /> : <Download size={14} />}
              {pending === "download_zapret"
                ? "Загружаем"
                : update
                  ? "Обновить до " + update
                  : status.available
                    ? "Восстановить"
                    : "Загрузить"}
            </button>
          )}
          <button
            type="button"
            className="button"
            disabled={locked || !status}
            onClick={() => run("check_zapret_update")}
          >
            <RefreshCw className={pending === "check_zapret_update" ? "spin" : ""} size={14} />
            {pending === "check_zapret_update"
              ? "Проверяем"
              : "Проверить обновления"}
          </button>
          {status?.latest && !update && (
            <span role="status">
              {status.available
                ? "Обновлений нет"
                : "Доступна " + status.latest}
            </span>
          )}
          {status?.running && update && (
            <span className="zapret-hint">
              {status.auto_update
                ? "Обновление применится при перезапуске Zapret"
                : "Для обновления остановите Zapret"}
            </span>
          )}
        </div>
      </div>
      <label className="setting-row">
        <SettingLabel hint="SBP App загружает совместимую версию с GitHub. Если Zapret уже запущен, обновление применится после его перезапуска.">
          Автообновление Zapret
        </SettingLabel>
        <div className="zapret-options">
          <ToggleSwitch
            aria-label="Автообновление Zapret"
            checked={!!status?.auto_update}
            disabled={locked || !status}
            onChange={(e) => run("set_zapret_auto_update", e.target.checked)}
          />
          {status?.update_error && (
            <span className="component-error">Не удалось обновить Zapret</span>
          )}
        </div>
      </label>
      <div className="setting-row" role="group" aria-label="Сервисы">
        <SettingLabel hint="Сервисы могут работать напрямую без VPN. В режиме «По правилам» SBP проверяет сайт и CDN и переключает новые соединения на активный профиль при сбое. Личные правила имеют приоритет. При прямом подключении сервис видит ваш IP. Голос Discord без домена идёт обычным маршрутом.">
          Сервисы
        </SettingLabel>
        <div className="zapret-options">
          <label>
            <ToggleSwitch
              checked={options.discord}
              disabled={locked}
              onChange={(e) =>
                onChange({ ...options, discord: e.target.checked })
              }
            />
            Discord
          </label>
          <label>
            <ToggleSwitch
              checked={options.youtube}
              disabled={locked}
              onChange={(e) =>
                onChange({ ...options, youtube: e.target.checked })
              }
            />
            YouTube
          </label>
          {hint && <span className="zapret-hint">{hint}</span>}
        </div>
      </div>
      <label className="setting-row">
        <SettingLabel hint="После двух неудачных проверок SBP подключит выбранный профиль в режиме VPN устройства или системного прокси. При другом системном прокси запуск пропускается. Windows может запросить права администратора. После ручного отключения перезапустите Zapret в SBP App.">
          Включать VPN при сбое
        </SettingLabel>
        <div className="zapret-options">
          <ToggleSwitch
            aria-label="Включать VPN при сбое"
            checked={!!status?.auto_vpn}
            disabled={locked || !status || (status.running && !status.owned)}
            onChange={(e) => run("set_zapret_auto_vpn", e.target.checked)}
          />
          <span className="zapret-hint">
            {status?.running && !status.owned
              ? "Запустите Zapret из SBP App"
              : saved.connection_mode === "proxy" && !saved.system_proxy
                ? "Недоступно в режиме локального прокси"
                : saved.advanced?.routing_mode === "direct" ||
                    (saved.advanced?.routing_mode !== "global" && saved.advanced?.default_route === "direct")
                  ? "Выбран прямой маршрут"
                  : "Для всех приложений"}
          </span>
        </div>
      </label>
      <label className="setting-row">
        <SettingLabel hint="Выбранная стратегия применяется при следующем запуске Zapret. Чтобы сменить её, остановите Zapret и запустите снова.">
          Стратегия
        </SettingLabel>
        <ServerSelect
          aria-label="Стратегия"
          value={options.strategy}
          disabled={locked || !status?.available || !strategies.length}
          onChange={(e) => onChange({ ...options, strategy: e.target.value })}
        >
          {missing && (
            <option disabled value={options.strategy}>
              {status?.available ? "Выберите стратегию" : options.strategy}
            </option>
          )}
          {strategies.map((strategy) => (
            <option key={strategy} value={strategy}>
              {strategy}
            </option>
          ))}
        </ServerSelect>
        {status?.available && missing && (
          <span className="zapret-hint">
            Стратегия {options.strategy} недоступна
          </span>
        )}
      </label>
      <div className="setting-row">
        <SettingLabel hint="В папке хранятся текстовые копии стратегий и списков доменов для справки. Изменения файлов не влияют на работу Zapret.">
          Правила
        </SettingLabel>
        <div className="zapret-options">
          <button
            type="button"
            className="button"
            disabled={locked || !status?.available}
            onClick={() => run("open_zapret_folder")}
          >
            <FolderOpen size={14} />
            Открыть папку правил
          </button>
        </div>
      </div>
    </div>
  );
}
