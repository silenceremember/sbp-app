import { useJournal } from "./journal";
import { ToggleSwitch } from "./ToggleSwitch";
import { SettingLabel } from "./SettingHint";
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { Download, RefreshCw, CheckCircle2, CircleAlert, ArrowRight, PackageCheck, Clock3 } from "lucide-react";
import { call, errorText, type Library } from "./api";

import { version as installedVersion } from "../package.json";

const android = /Android/i.test(navigator.userAgent);
type UpdateView = {
  state: string;
  version: string | null;
  notes: string;
  downloaded: number;
  total: number;
  last_checked: number;
  error: string | null;
};
const labels: Record<string, string> = {
  idle: "Проверка ещё не выполнялась",
  checking: "Проверяем обновления",
  available: "Доступна новая версия",
  downloading: "Загружаем обновление",
  ready: "Обновление готово к установке",
  up_to_date: "Установлена актуальная версия",
  error: "Не удалось обновить приложение",
};
const UpdateStatus = createContext<{
  view: UpdateView | null;
  setView: (view: UpdateView) => void;
  dirty: boolean;
} | null>(null);

// Both the title bar and Settings read one local status. Only Rust contacts GitHub.
export function UpdateProvider({ children, dirty }: { children: ReactNode; dirty: boolean }) {
  const journal = useJournal();
  const [view, setView] = useState<UpdateView | null>(null);
  useEffect(() => {
    let active = true;
    const refresh = () =>
      call<UpdateView>("update_status")
        .then((v) => {
          if (!active) return;
          setView(v);
          journal.watch("update_status", null);
        })
        .catch((e) => {
          if (active) journal.watch("update_status", "Статус обновлений: " + errorText(e));
        });
    void refresh();
    const timer = setInterval(() => void refresh(), view?.state === "downloading" ? 1000 : 5000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [journal, view?.state === "downloading"]);
  useEffect(() => {
    if (view) journal.watch("updates", view.error ? "Обновление: " + errorText(view.error) : null);
  }, [journal, view]);
  return <UpdateStatus.Provider value={{ view, setView, dirty }}>{children}</UpdateStatus.Provider>;
}

type ActionProps = {
  task: (action: () => Promise<void>) => Promise<void>;
  busy: boolean;
};
export function UpdateAction({ task, busy, compact = false }: ActionProps & { compact?: boolean }) {
  const { view, setView, dirty } = useContext(UpdateStatus)!;
  if (!view || !["available", "downloading", "ready"].includes(view.state)) return null;
  if (compact && android) return null;
  const ready = view.state === "ready";
  const downloading = view.state === "downloading";
  if (downloading && !compact) return null;
  const action = downloading ? "Загрузка обновления" : ready
    ? (compact ? "Обновить и перезапустить" : "Установить обновление")
    : (compact ? "Скачать обновление" : "Загрузить");
  const title = ready && dirty ? "Сначала сохраните или отмените изменения настроек"
    : action + (view.version ? " " + view.version : "");
  const Icon = downloading || ready ? RefreshCw : Download;
  return (
    <button type="button" className={compact ? "title-update" : "button primary"}
      aria-label={action} title={title} disabled={busy || downloading || (ready && dirty)}
      onClick={() => void task(async () => {
        if (ready) {
          await call("install_update");
          setView(await call<UpdateView>("update_status"));
        } else {
          setView(await call<UpdateView>("download_update"));
        }
      })}>
      <Icon aria-hidden="true" size={compact ? 13 : 14} className={downloading ? "spin" : ""} />
      <span>{action}{downloading && view.total > 0 ? " " + Math.floor(100 * view.downloaded / view.total) + "%" : ""}</span>
    </button>
  );
}

export function Updates({
  library, accept, task, busy, embedded = false, onPreferencesChange,
}: ActionProps & {
  onPreferencesChange?: (preferences: Library["settings"]["updates"]) => void;
  library: Library;
  accept: (v: Library) => void;
  embedded?: boolean;
}) {
  const { view, setView, dirty } = useContext(UpdateStatus)!;
  const preferences = library.settings.updates ?? {
    automatic: true,
    download_automatically: true,
  };
  const save = (key: keyof typeof preferences, value: boolean) => {
    if (onPreferencesChange) {
      onPreferencesChange({ ...preferences, [key]: value });
      return;
    }
    void task(async () =>
      accept(
        await call<Library>("save_settings", {
          settings: {
            ...library.settings,
            updates: { ...preferences, [key]: value },
          },
        }),
      ),
    );
  };
  const working =
    busy || view?.state === "checking" || view?.state === "downloading";
  const state = view?.state ?? "idle";
  const StatusIcon = ({up_to_date: CheckCircle2, ready: PackageCheck, error: CircleAlert,
    checking: RefreshCw, downloading: Download, available: Download} as Record<string, typeof Clock3>)[state] ?? Clock3;
  return (
    <section className={embedded ? "embedded-updates" : "settings-page"}>
      {!embedded && <h1>Обновления SBP App</h1>}
      <div className="settings-section update-status-section">
        <div className="update-status-row" data-state={state}>
          <span>
            <strong role="status">
              <StatusIcon size={16} aria-hidden="true" className={state === "checking" ? "spin" : ""} />
              {labels[state]}
            </strong>
            <small className="updates-versions">
              SBP App {installedVersion}
              {view?.version && ["available", "downloading", "ready"].includes(state) &&
                <><ArrowRight size={14} aria-hidden="true" /><span aria-label="Новая версия">{view.version}</span></>}
            </small>
            {!!view?.last_checked && (
              <small className="update-checked">
                Последняя проверка{" "}
                {new Date(view.last_checked * 1000).toLocaleString("ru")}
              </small>
            )}
          </span>
          <div className="update-actions">
            <button
              className="button secondary"
              disabled={working}
              onClick={() =>
                void task(async () =>
                  setView(await call<UpdateView>("check_update")),
                )
              }
            >
              <RefreshCw
                size={16}
                className={view?.state === "checking" ? "spin" : undefined}
              />
              Проверить
            </button>
            <UpdateAction busy={busy} task={task} />
          </div>
        </div>
        {state === "error" && (
          <p className="component-error" role="status">
            {view?.error && errorText(view.error) !== view.error ? errorText(view.error)
              : "Проверьте доступ к GitHub и повторите проверку."}
          </p>
        )}
        {view?.state === "ready" && dirty && (
          <small>Перед установкой сохраните или отмените изменения настроек.</small>
        )}
        {view?.state === "downloading" && (
          <>
            <progress
              aria-label="Загрузка обновления"
              max={view.total || undefined}
              value={view.total ? view.downloaded : undefined}
            />
            <small>
              {(view.downloaded / 1048576).toLocaleString("ru", {maximumFractionDigits: 1})}
              {view.total > 0 && " из " + (view.total / 1048576).toLocaleString("ru", {maximumFractionDigits: 1})} МиБ
            </small>
          </>
        )}
        {view?.notes && ["available", "downloading", "ready"].includes(view.state) && (
          <p className="update-notes">{view.notes}</p>
        )}
      </div>
      <div className="settings-section update-preferences">
        <label className="setting-row">
          <SettingLabel hint="Проверка на GitHub каждые 6 часов. Подписка не нужна.">
            Проверять автоматически
          </SettingLabel>
          <ToggleSwitch
            aria-label="Проверять автоматически"
            checked={preferences.automatic}
            disabled={busy}
            onChange={(e) => save("automatic", e.target.checked)}
          />
        </label>
        <label className="setting-row">
          <SettingLabel hint={android ? "Загрузка в сети без ограничений трафика. Установку нужно подтвердить." : "Загрузка и проверка идут в фоне. Вы выбираете, когда установить обновление."}>
            Загружать автоматически
          </SettingLabel>
          <ToggleSwitch
            aria-label="Загружать автоматически"
            checked={preferences.download_automatically}
            disabled={busy}
            onChange={(e) => save("download_automatically", e.target.checked)}
          />
        </label>
        {!android && (
          <label className="setting-row">
            <SettingLabel hint="При закрытии SBP App установит уже загруженную и проверенную версию. Приложение останется закрытым.">
              Устанавливать при выходе
            </SettingLabel>
            <ToggleSwitch
              aria-label="Устанавливать при выходе"
              checked={preferences.install_on_exit ?? false}
              disabled={busy}
              onChange={(e) => save("install_on_exit", e.target.checked)}
            />
          </label>
        )}
      </div>
    </section>
  );
}
