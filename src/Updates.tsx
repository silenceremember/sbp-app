import { useJournal } from "./journal";
import { ToggleSwitch } from "./ToggleSwitch";
import { SettingLabel } from "./SettingHint";
import { useEffect, useState } from "react";
import { Download, RefreshCw, CheckCircle2 } from "lucide-react";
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
  checking: "Проверяем обновления…",
  available: "Доступна новая версия",
  downloading: "Загружаем обновление…",
  ready: "Обновление готово к установке",
  up_to_date: "Установлена актуальная версия",
  error: "Не удалось обновить приложение",
};
export function Updates({
  library,
  accept,
  task,
  busy,
  embedded = false,
  onPreferencesChange,
}: {
  onPreferencesChange?: (preferences: Library["settings"]["updates"]) => void;
  library: Library;
  accept: (v: Library) => void;
  task: (action: () => Promise<void>) => Promise<void>;
  busy: boolean;
  embedded?: boolean;
}) {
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
    const timer = setInterval(() => void refresh(), 1000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, []);
  useEffect(() => {
    if (view) journal.watch("updates", view.error ? "Обновление: " + errorText(view.error) : null);
  }, [journal, view]);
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
  return (
    <section className={embedded ? "embedded-updates" : "settings-page"}>
      {!embedded && <h1>Обновления SBP App</h1>}
      <div className="settings-section update-status-section">
        <div className="update-status-row">
          <span>
            <strong>
              {view?.state === "up_to_date" ? <CheckCircle2 size={16} /> : null}{" "}
              {labels[view?.state ?? "idle"]}
            </strong>
            <small>
              SBP App {installedVersion}
              {view?.version && ["available", "downloading", "ready"].includes(view.state)
                ? " → " + view.version
                : ""}
            </small>
            {!!view?.last_checked && (
              <small className="update-checked">
                Последняя проверка:{" "}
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
            {view?.state === "available" && (
              <button
                className="button primary"
                disabled={working}
                onClick={() =>
                  void task(async () =>
                    setView(await call<UpdateView>("download_update")),
                  )
                }
              >
                <Download size={14} />
                Загрузить
              </button>
            )}
            {view?.state === "ready" && (
              <button
                className="button primary"
                disabled={working}
                onClick={() =>
                  void task(async () => {
                    await call("install_update");
                  })
                }
              >
                Установить обновление
              </button>
            )}
          </div>
        </div>
        {view?.state === "downloading" && (
          <>
            <progress
              aria-label="Загрузка обновления"
              max={view.total || 1}
              value={view.downloaded}
            />
            <small>
              {(view.downloaded / 1048576).toFixed(1)} /{" "}
              {(view.total / 1048576).toFixed(1)} МБ
            </small>
          </>
        )}
        {view?.notes && ["available", "downloading", "ready"].includes(view.state) && (
          <p className="update-notes">{view.notes}</p>
        )}
      </div>
      <div className="settings-section update-preferences">
        <label className="setting-row">
          <SettingLabel hint={android ? "Проверка обновлений на сервере подписки каждые 6 часов." : "Проверка на GitHub каждые 6 часов. Подписка не нужна."}>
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
      </div>
    </section>
  );
}
