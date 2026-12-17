import { useEffect, useRef, useState } from "react";
import { Download, FolderOpen, LoaderCircle, Play, RefreshCw, Square, Trash2, Wrench } from "lucide-react";
import { call, defaultZapret, errorText, type Settings, type ZapretStatus } from "./api";
import { useJournal } from "./journal";
import { useZapret } from "./ZapretStatus";
import { ServerSelect } from "./ServerSelect";
import { SettingLabel } from "./SettingHint";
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
    (status.rules_restart ||
      (status.active_strategy && status.active_strategy !== options.strategy) ||
      (typeof status.active_discord === "boolean" &&
        status.active_discord !== options.discord) ||
      (typeof status.active_youtube === "boolean" &&
        status.active_youtube !== options.youtube))
  );
}

export function ZapretSettings({ draft, saved, onChange, task, busy }: Props) {
  const { status, setStatus, pending, setPending, preferences, changePreference } = useZapret();
  const journal = useJournal();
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
  const files = status?.rules_changed ?? [];
  const modified = !!status?.available && files.length > 0;
  const [confirm, setConfirm] = useState<"download_zapret" | "repair_zapret_rules" | "uninstall_zapret" | null>(null);
  const [removeError, setRemoveError] = useState("");
  const removeButton = useRef<HTMLButtonElement>(null);
  const external = status?.running && !status.owned;
  // A new scan can invalidate a pending confirmation even with the same version.
  const scan = JSON.stringify([status?.available, status?.version, status?.running, status?.owned, update, files]);
  useEffect(() => setConfirm(null), [scan]);

  function cancelConfirmation() {
    if (confirm === "uninstall_zapret") removeButton.current?.focus();
    setConfirm(null);
  }

  async function uninstall(confirmed: ZapretStatus) {
    // A background process can change between the last poll and confirmation.
    // Never stop a process the user did not agree to stop.
    let current = await call<ZapretStatus>("zapret_status");
    setStatus(current);
    if (!current.available) return;
    if (current.version !== confirmed.version) throw new Error("zapret_busy");
    if (current.running) {
      if (!current.owned || !confirmed.running || !confirmed.owned)
        throw new Error("zapret_stop_required");
      current = await call<ZapretStatus>("stop_zapret");
      setStatus(current);
      if (current.running) throw new Error("zapret_stop_required");
      if (!current.available) return;
      if (current.version !== confirmed.version) throw new Error("zapret_busy");
    }
    const result = await call<ZapretStatus>("uninstall_zapret");
    setStatus(result);
    if (result.available) throw new Error("zapret_remove_failed");
  }

  function run(command: NonNullable<typeof pending>) {
    if (!status || locked) return;
    if (command === "uninstall_zapret" && (confirm !== command || !status.available || external)) return;
    setRemoveError("");
    if (
      (command === "start_zapret" || command === "stop_zapret") &&
      (command !== action?.command || action.disabled)
    )
      return;
    if (command === "repair_zapret_rules" && !modified) return;
    if (command === "download_zapret" || command === "repair_zapret_rules") {
      if (status.running) return;
      if (modified && confirm !== command) {
        setConfirm(command);
        return;
      }
    }
    setConfirm(null);
    void task(async () => {
      setPending(command);
      try {
        if (command === "uninstall_zapret") {
          try {
            await uninstall(status);
          } catch (error) {
            const code = error instanceof Error ? error.message : String(error);
            const message = errorText(code);
            const reason = message === code ? errorText("zapret_remove_failed") : message;
            setRemoveError(reason);
            throw new Error(reason);
          }
        } else if (command === "open_zapret_folder") {
          await call<void>(command);
        } else {
          const next = await call<ZapretStatus>(command, command === "start_zapret" ? options : undefined);
          setStatus(next);
          if (command === "check_zapret_update" && !next.update_error && next.latest) {
            if (!next.available || zapretUpdate(next))
              journal.append("Доступна версия Zapret " + next.latest);
            else if (!next.rules_changed?.length && !next.rules_error)
              journal.append("Версия и правила Zapret актуальны");
          }
          if (command === "repair_zapret_rules" && !next.rules_changed?.length && !next.rules_error)
            journal.append("Исходные правила Zapret восстановлены. Прежние файлы сохранены в резервной копии.");
        }
      } finally {
        setPending(null);
      }
    });
  }

  function confirmation(command: NonNullable<typeof confirm>) {
    const repair = command === "repair_zapret_rules";
    const remove = command === "uninstall_zapret";
    return (
      <div key={command} className="zapret-confirm" role="group" aria-label={remove ? "Удаление Zapret" : "Замена правил Zapret"}
        onKeyDown={event => {
          if (event.key === "Escape") {
            event.stopPropagation();
            cancelConfirmation();
          }
        }}>
        <span>{remove
          ? (status?.running ? "Остановить и удалить Zapret? " : "Удалить Zapret? ") +
            "Настройки сохранятся. Изменённые правила останутся в резервной копии."
          : repair
          ? "Вернуть правила версии " + status?.version + "? Копия правок сохранится рядом в папке rules-backup с датой."
          : "Установить правила версии " + update + "? Ваши правки останутся в папке прежней версии."}</span>
        <button type="button" className={remove ? "button danger" : "button"}
          disabled={locked || (remove ? external : status?.running)} onClick={() => run(command)}>
          {remove ? (status?.running ? "Остановить и удалить" : "Удалить")
            : repair ? "Вернуть оригиналы" : "Установить обновление"}
        </button>
        <button type="button" className="button" autoFocus={remove} onClick={cancelConfirmation}>Отмена</button>
      </div>
    );
  }

  return (
    <div className="settings-section zapret-settings">
      <div className="setting-row">
        <SettingLabel hint={status?.running
          ? (status.owned ? "Работает и без VPN. При полном выходе из SBP App процесс остановится." : "Процесс запущен отдельно. Управляйте им в программе, которая его запустила.")
          : status?.available ? "Выберите стратегию и сервисы. При запуске Windows запросит права администратора." : "Сначала загрузите Zapret. Его можно запускать отдельно от VPN."}>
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

            </span>
          )}
          {needsRestart && !missing && !status?.rules_error && (
            <span className="zapret-hint">
              Чтобы применить изменения, перезапустите Zapret
            </span>
          )}
        </div>
      </div>
      <div className="setting-row">
        <SettingLabel hint="Обновляется отдельно от SBP App. Перед обновлением остановите Zapret. После удаления загрузить его снова можно только вручную.">
          Версия
        </SettingLabel>
        <div className="zapret-options">
          {status?.available && <span>{status.version}</span>}
          {status && (!status.available || update) && confirm !== "download_zapret" && (
            <button
              type="button"
              className="button"
              disabled={locked || status.running}
              onClick={() => run("download_zapret")}
            >
              {pending === "download_zapret" ? <LoaderCircle size={14} className="spin" /> : <Download size={14} />}
              {pending === "download_zapret"
                ? "Загружаем"
                : update ? "Обновить до " + update : "Загрузить"}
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
          {status?.available && (
            <button type="button" ref={removeButton} className="button"
              disabled={locked || external} aria-expanded={confirm === "uninstall_zapret"}
              onClick={() => {
                setRemoveError("");
                setConfirm(confirm === "uninstall_zapret" ? null : "uninstall_zapret");
              }}>
              {pending === "uninstall_zapret" ? <LoaderCircle size={14} className="spin" /> : <Trash2 size={14} />}
              {pending === "uninstall_zapret" ? "Удаляем Zapret" : "Удалить Zapret"}
            </button>
          )}
          {removeError && status?.available
            ? <span role="alert" className="component-error">{removeError}</span>
            : external && status?.available && <span className="zapret-hint">Для удаления остановите Zapret в программе, которая его запустила</span>}
          {status?.update_error && (
            <span className="component-error">Не удалось проверить обновления Zapret</span>
          )}
          {status?.latest && !update && !status.update_error && (
            <span role="status">
              {status.available
                ? modified || status.rules_error ? "Версия актуальна" : "Обновлений нет"
                : "Доступна " + status.latest}
            </span>
          )}
          {status?.running && update && (
            <span className="zapret-hint">
              {status.auto_update && !modified && !status.rules_error
                ? "Обновление применится при перезапуске Zapret"
                : "Для обновления остановите Zapret"}
            </span>
          )}
        </div>
        {modified && confirm === "download_zapret" && confirmation(confirm)}
        {status?.available && confirm === "uninstall_zapret" && confirmation(confirm)}
      </div>
      <div className="setting-row">
        <SettingLabel hint="Проверяет версии на GitHub. Автоматическая установка приостанавливается, если вы изменили файлы правил. Новую версию можно установить вручную.">
          Автообновление Zapret
        </SettingLabel>
        <div className="zapret-options">
          <ToggleSwitch
            aria-label="Автообновление Zapret"
            checked={preferences.auto_update}
            disabled={locked || !status}
            onChange={(e) => changePreference("auto_update", e.target.checked)}
          />
          {preferences.auto_update && modified && (
            <span className="zapret-hint">Установка приостановлена из-за правок в правилах</span>
          )}
        </div>
      </div>
      <div className="setting-row" role="group" aria-label="Сервисы">
        <SettingLabel hint="В режиме «По правилам» доступные сервисы идут напрямую и видят ваш IP. При сбое новые соединения используют активный профиль. Личные правила важнее.">
          Сервисы
        </SettingLabel>
        <div className="zapret-options">
          <div className="zapret-service">
            <ToggleSwitch
              aria-label="Discord"
              checked={options.discord}
              disabled={locked}
              onChange={(e) =>
                onChange({ ...options, discord: e.target.checked })
              }
            />
            Discord
          </div>
          <div className="zapret-service">
            <ToggleSwitch
              aria-label="YouTube"
              checked={options.youtube}
              disabled={locked}
              onChange={(e) =>
                onChange({ ...options, youtube: e.target.checked })
              }
            />
            YouTube
          </div>
          {hint && <span className="zapret-hint">{hint}</span>}
        </div>
      </div>
      <div className="setting-row">
        <SettingLabel hint="После двух неудачных проверок подключает выбранный профиль. Если вы отключили VPN вручную, для возобновления автозапуска перезапустите Zapret.">
          Включать VPN при сбое
        </SettingLabel>
        <div className="zapret-options">
          <ToggleSwitch
            aria-label="Включать VPN при сбое"
            checked={preferences.auto_vpn}
            disabled={locked || !status || (status.running && !status.owned)}
            onChange={(e) => changePreference("auto_vpn", e.target.checked)}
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
      </div>
      <div className="setting-row">
        <SettingLabel hint="Определяет способ обработки трафика. Изменения вступят в силу после перезапуска Zapret.">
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
      </div>
      <div className="setting-row">
        <SettingLabel hint="При запуске Zapret читает выбранную стратегию и списки доменов из этой папки. Если изменили списки, переподключите VPN или прокси, чтобы обновить маршруты. Проверка обновлений покажет отличия от исходных файлов и предложит вернуть оригиналы.">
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
          {modified && confirm !== "repair_zapret_rules" && (
            <button
              type="button"
              className="button"
              disabled={locked || status.running}
              onClick={() => run("repair_zapret_rules")}
            >
              {pending === "repair_zapret_rules"
                ? <LoaderCircle size={14} className="spin" /> : <Wrench size={14} />}
              {pending === "repair_zapret_rules" ? "Восстанавливаем" : "Починить"}
            </button>
          )}
          {modified && status.running && <span className="zapret-hint">Перед починкой остановите Zapret</span>}
          {status?.rules_error && <span className="component-error">{errorText(status.rules_error)}</span>}
        </div>
        {modified && (
          <div className="zapret-files">
            <span>Изменены или отсутствуют</span>
            <ul aria-label="Изменённые и отсутствующие файлы">
              {files.map(file => <li key={file}>{file}</li>)}
            </ul>
          </div>
        )}
        {modified && confirm === "repair_zapret_rules" && confirmation(confirm)}
      </div>
    </div>
  );
}
