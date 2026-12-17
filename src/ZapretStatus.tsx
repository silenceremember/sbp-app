import { createContext, useContext, useEffect, useRef, useState } from "react";
import { call, errorText, type ZapretStatus } from "./api";
import { Zap } from "lucide-react";
import { useJournal } from "./journal";
import { useComponentStatus } from "./useComponentStatus";

type Status = ZapretStatus | null | undefined;
type Command = "start_zapret" | "stop_zapret" | "download_zapret" | "uninstall_zapret" |
  "check_zapret_update" | "repair_zapret_rules" | "set_zapret_auto_update" | "set_zapret_auto_vpn" | "open_zapret_folder";
type Preferences = Pick<ZapretStatus, "auto_update" | "auto_vpn">;
// Mirrors zapret_auto::Preferences::default. These two flags are persisted
// separately from the profile library, and must survive periodic status polls.
const defaults: Preferences = { auto_update: true, auto_vpn: false };

export function zapretEvents(previous: ZapretStatus | undefined, current: ZapretStatus) {
  const events: string[] = [];
  if (current.available && previous && (!previous.available || current.version !== previous.version))
    events.push("Zapret установлен, версия " + current.version);
  if (!current.available && previous?.available)
    events.push("Zapret удалён");
  const files = current.rules_changed?.slice().sort().join(", ");
  if (current.available && files && files !== previous?.rules_changed?.slice().sort().join(", "))
    events.push("Файлы Zapret отличаются от исходных. " + files);
  if (current.running && current.owned && current.rules_restart && !current.rules_error &&
      (!previous?.rules_restart || previous.rules_error))
    events.push("Правила изменились. Перезапустите Zapret, чтобы применить изменения.");
  if (current.running) {
    if (!current.owned) {
      if (!previous?.running || previous.owned)
        events.push("Zapret запущен вне SBP App. Параметры процесса неизвестны.");
    } else if (!previous?.running || !previous.owned ||
      previous.active_strategy !== current.active_strategy ||
      previous.active_discord !== current.active_discord || previous.active_youtube !== current.active_youtube) {
      const services = [current.active_discord && "Discord", current.active_youtube && "YouTube"]
        .filter(Boolean).join(" и ");
      events.push("Zapret запущен" + (current.active_strategy ? ", стратегия " + current.active_strategy : "") +
        (services ? ". Включено для " + services : ""));
    }
  } else if (previous?.running) events.push("Zapret остановлен");
  else if (!previous && current.available) events.push("Zapret выключен, версия " + current.version);
  if (previous && previous.auto_vpn !== current.auto_vpn)
    events.push(current.auto_vpn ? "Zapret включит VPN при сбое прямого доступа" : "Zapret больше не включает VPN при сбое");
  if (previous && previous.auto_update !== current.auto_update)
    events.push(current.auto_update ? "Автообновление Zapret включено" : "Автообновление Zapret выключено");
  return events;
}

export function useZapretController(enabled: boolean, viewing: boolean) {
  const journal = useJournal();
  const [pending, setPending] = useState<Command | null>(null);
  const [status, setStatus] = useComponentStatus<ZapretStatus>("zapret_status", enabled, viewing, !!pending);
  const last = useRef<ZapretStatus | undefined>(undefined);
  const [changes, setChanges] = useState<Partial<Preferences>>({});
  useEffect(() => {
    if (!status) return;
    journal.watch("zapret_auto_update", status.update_error ? errorText("zapret_update_failed") : null);
    journal.watch("zapret_rules", status.rules_error ? errorText(status.rules_error) : null);
    for (const event of zapretEvents(last.current, status)) journal.append(event);
    last.current = status;
  }, [journal, status]);
  const saved = status ?? last.current ?? defaults;
  const preferences: Preferences = {
    auto_update: changes.auto_update ?? saved.auto_update,
    auto_vpn: changes.auto_vpn ?? saved.auto_vpn,
  };
  const dirty = preferences.auto_update !== saved.auto_update || preferences.auto_vpn !== saved.auto_vpn;
  const changePreference = (key: keyof Preferences, value: boolean) => setChanges(old => ({
    ...old, [key]: saved[key] === value ? undefined : value,
  }));
  function cancelPreferences() { setChanges({}); }
  async function savePreferences() {
    if (!dirty) return;
    if (!status || pending) throw new Error("Состояние Zapret недоступно. Повторите сохранение.");
    let actual = status;
    try {
      for (const key of ["auto_update", "auto_vpn"] as const) {
        if (preferences[key] === actual[key]) continue;
        const command = key === "auto_update" ? "set_zapret_auto_update" : "set_zapret_auto_vpn";
        setPending(command);
        actual = await call<ZapretStatus>(command, { enabled: preferences[key] });
        setStatus(actual);
      }
      cancelPreferences();
    } finally { setPending(null); }
  }
  return {
    status, setStatus, pending, setPending, preferences, dirty, changePreference,
    savePreferences, cancelPreferences,
    preferencesChanged: preferences.auto_update !== defaults.auto_update || preferences.auto_vpn !== defaults.auto_vpn,
    resetPreferences: () => setChanges({ ...defaults }),
  };
}

const Context = createContext<ReturnType<typeof useZapretController> | null>(null);
export const ZapretProvider = Context.Provider;

export function useZapret() {
  const context = useContext(Context);
  if (!context) throw new Error("Missing ZapretProvider");
  return context;
}

export function zapretIndicator(status: Status) {
  if (status === undefined)
    return {
      state: "unknown",
      label: "Проверка",
      hint: "Проверяем состояние Zapret",
    };
  if (!status)
    return {
      state: "error",
      label: "Ошибка",
      hint: "Не удалось проверить состояние Zapret",
    };
  if (!status.running)
    return status.available
      ? { state: "off", label: "Выкл.", hint: "Zapret выключен" }
      : { state: "missing", label: "Не загружен", hint: "Zapret не загружен" };
  if (!status.owned)
    return {
      state: "on",
      label: "Внешний",
      hint: "Zapret запущен вне SBP App. Стратегия и параметры YouTube и Discord неизвестны.",
    };
  const state = (enabled?: boolean) =>
    enabled == null ? "неизвестно" : enabled ? "вкл." : "выкл.";
  const strategy = status.active_strategy;
  return {
    state: "on",
    label: strategy || "Вкл.",
    hint:
      (strategy ? "Zapret включён, стратегия " + strategy : "Zapret включён") +
      "\nYouTube " +
      state(status.active_youtube) +
      "   Discord " +
      state(status.active_discord) +
      "\nПараметры запущенного процесса. Фактический маршрут смотрите в журнале.",
  };
}

export function ZapretIndicator({ onOpen }: { onOpen: () => void }) {
  const { status } = useZapret();
  const { state, label, hint } = zapretIndicator(status);
  if (!status?.available) return null;
  return (
    <button
      type="button"
      className="zapret-indicator"
      data-state={state}
      aria-label={"Настройки Zapret. " + hint}
      onClick={onOpen}
    >
      <Zap size={11} strokeWidth={1.8} aria-hidden="true" />
      <span className="component-name">Zapret</span>
      <b>{label}</b>
    </button>
  );
}
