import { ToggleSwitch } from "./ToggleSwitch";
import { useDialogFocus } from "./useDialogFocus";
import { SettingLabel } from "./SettingHint";
import { ServerDisclosure } from "./ServerChevron";
import { useState } from "react";
import { Plus, X, Check } from "lucide-react";
import { call, type Library, type Subscription } from "./api";
export function SubscriptionAdd({
  accept,
  task,
  busy,
  kind,
  close,
}: {
  kind: "sbp" | "external";
  close: () => void;
  accept: (l: Library) => void;
  task: (work: () => Promise<void>) => Promise<void>;
  busy: boolean;
}) {
  const [url, setUrl] = useState(""),
    [pin, setPin] = useState("");
  const dialogRef = useDialogFocus(true, () => { if (!busy) close(); });
  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) close();
      }}
    >
      <section
        ref={dialogRef}
        className="modal subscription-dialog ui-compact-form"
        role="dialog"
        aria-modal="true"
        aria-label={kind === "sbp" ? "Добавить SBP" : "Добавить подписку"}
      >
        <form
          className="subscription-add-form"
          aria-label="Добавить подписку SBP"
          onSubmit={(e) => {
            e.preventDefault();
            void task(async () => {
              accept(await call<Library>("add_subscription", { url, pin }));
              setUrl("");
              setPin("");
              close();
            });
          }}
        >
          <div className="subscription-add-heading">
            <strong>
              {kind === "sbp" ? "Добавить SBP" : "Добавить подписку"}
            </strong>
            <button
              type="button"
              className="icon-button"
              aria-label="Закрыть добавление SBP"
              disabled={busy}
              onClick={close}
            >
              <X size={15} />
            </button>
          </div>
          <input
            autoFocus
            type="url"
            aria-label="Ссылка подписки"
            placeholder={
              kind === "sbp"
                ? "https://server/s/…/manifest.json"
                : "https://server/subscription"
            }
            required
            autoComplete="off"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
          />
          {kind === "external" && (
            <small className="muted">
              V2Ray / Base64, Clash / Clash Meta, Xray и sing-box JSON.
            </small>
          )}
          <details>
            <ServerDisclosure>Сертификат сервера</ServerDisclosure>
            <input
              aria-label="Отпечаток сертификата"
              placeholder="SHA-256 для самоподписанного сертификата"
              value={pin}
              onChange={(e) => setPin(e.target.value)}
              autoComplete="off"
            />
          </details>
          <button className="button primary" disabled={busy || !url.trim()}>
            <Plus size={14} />
            Добавить подписку
          </button>
        </form>
      </section>
    </div>
  );
}
export function SubscriptionOptions({
  subscription,
  busy,
  save,
  expanded = false,
}: {
  subscription: Subscription;
  expanded?: boolean;
  busy: boolean;
  save: (v: NonNullable<Subscription["preferences"]>) => void;
}) {
  const [preferences, set] = useState(
    subscription.preferences ?? {
      name: "",
      refresh_seconds: 0,
      use_proxy: false,
    },
  );
  return (
    <details className="subscription-options" open={expanded || undefined}>
      <ServerDisclosure>Параметры подписки</ServerDisclosure>
      <div className="editor-grid">
        <label>
          Название
          <input
            maxLength={256}
            placeholder={subscription.name}
            value={preferences.name}
            onChange={(e) => set({ ...preferences, name: e.target.value })}
          />
        </label>
        <label>
          <SettingLabel hint="Если указать 0, используется интервал с сервера.">Интервал обновления, с</SettingLabel>
          <input
            type="number"
            min={0}
            max={86400}
            value={preferences.refresh_seconds}
            onChange={(e) =>
              set({ ...preferences, refresh_seconds: Number(e.target.value) })
            }
          />
        </label>
      </div>
      <label className="setting-row">
        <span>Автообновление через подключённый прокси</span>
        <ToggleSwitch
          checked={preferences.use_proxy}
          onChange={(e) => set({ ...preferences, use_proxy: e.target.checked })}
        />
      </label>
      {!!subscription.routing?.length && (
        <>
          <label className="setting-row">
            <span>Правила подписки ({subscription.routing.length})</span>
            <ToggleSwitch
              checked={!preferences.ignore_routing}
              onChange={(e) =>
                set({ ...preferences, ignore_routing: !e.target.checked })
              }
            />
          </label>
          <details>
            <ServerDisclosure>Просмотреть правила</ServerDisclosure>
            <div className="subscription-routing">
              {subscription.routing.map((r, i) => (
                <div key={i}>
                  {r.kind}: {r.value} → {r.action}
                </div>
              ))}
            </div>
          </details>
        </>
      )}
      <button
        className="button"
        disabled={busy}
        onClick={() => save(preferences)}
      >
        <Check size={14} />
        Сохранить
      </button>
    </details>
  );
}
