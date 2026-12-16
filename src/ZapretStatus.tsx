import {
  createContext,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from "react";
import { errorText, type ZapretStatus } from "./api";
import { Zap } from "lucide-react";
import { useJournal } from "./journal";
import { useComponentStatus } from "./useComponentStatus";

type Status = ZapretStatus | null | undefined;
type Command =
  | "start_zapret"
  | "stop_zapret"
  | "download_zapret"
  | "check_zapret_update"
  | "set_zapret_auto_update"
  | "set_zapret_auto_vpn"
  | "open_zapret_folder";

const Context = createContext<{
  status: Status;
  pending: Command | null;
  setStatus: (value: ZapretStatus) => void;
  setPending: (command: Command | null) => void;
} | null>(null);

export function useZapret() {
  const context = useContext(Context);
  if (!context) throw new Error("Missing ZapretProvider");
  return context;
}

export function ZapretProvider({
  children,
  enabled,
  viewing,
}: {
  children: ReactNode;
  enabled: boolean;
  viewing: boolean;
}) {
  const journal = useJournal();
  const [pending, setPending] = useState<Command | null>(null);
  const [status, setStatus] = useComponentStatus<ZapretStatus>(
    "zapret_status",
    enabled,
    viewing,
    !!pending,
  );
  useEffect(() => {
    if (status)
      journal.watch(
        "zapret_auto_update",
        status.update_error ? errorText("zapret_update_failed") : null,
      );
  }, [journal, status?.update_error]);
  return (
    <Context.Provider value={{ status, setStatus, pending, setPending }}>
      {children}
    </Context.Provider>
  );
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
  if (state === "missing" || state === "unknown") return null;
  return (
    <button
      type="button"
      className="zapret-indicator"
      data-state={state}
      title={hint + "\nОткрыть настройки Zapret"}
      aria-label={"Настройки Zapret. " + hint}
      onClick={onOpen}
    >
      <Zap size={11} strokeWidth={1.8} aria-hidden="true" />
      <span className="component-name">Zapret</span>
      <b>{label}</b>
    </button>
  );
}
