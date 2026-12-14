import { ToggleSwitch } from "./ToggleSwitch";
import { useDialogFocus } from "./useDialogFocus";
import { SettingLabel } from "./SettingHint";
import { ServerDisclosure } from "./ServerChevron";
import { useRef, useState } from "react";
import { Plus, X, Check, RefreshCw } from "lucide-react";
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
  const [importing, setImporting] = useState(false);
  const [certificateError, setCertificateError] = useState("");
  const certificate = useRef<HTMLDetailsElement>(null);
  const pending = busy || importing;
  const dialogRef = useDialogFocus(true, () => { if (!pending) close(); });
  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !pending) close();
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
            if (pending || !url.trim()) return;
            void task(async () => {
              setImporting(true);
              setCertificateError("");
              try {
                accept(await call<Library>("add_subscription", { url, pin }));
                setUrl("");
                setPin("");
                close();
              } catch (error) {
                const code = error instanceof Error ? error.message : String(error);
                if (
                  code === "subscription_certificate_required" ||
                  code === "subscription_certificate_mismatch" ||
                  code === "invalid_certificate_pin"
                ) {
                  setCertificateError(
                    code === "subscription_certificate_mismatch"
                      ? "Отпечаток не совпадает. Сверьте SHA-256 с администратором."
                      : code === "invalid_certificate_pin"
                        ? "Для SHA-256 нужны 64 шестнадцатеричных символа."
                        : "Не удалось проверить сертификат. Укажите SHA-256, полученный у администратора.",
                  );
                  if (certificate.current) {
                    certificate.current.open = true;
                    certificate.current.querySelector("input")?.focus();
                  }
                }
                throw error;
              } finally {
                setImporting(false);
              }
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
              disabled={pending}
              style={importing ? { cursor: "progress" } : undefined}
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
            readOnly={importing}
            onChange={(e) => {
              setUrl(e.target.value);
              setCertificateError("");
            }}
          />
          {kind === "external" && (
            <small className="muted">
              V2Ray / Base64, Clash / Clash Meta, Xray и sing-box JSON.
            </small>
          )}
          <details ref={certificate}>
            <ServerDisclosure>Сертификат сервера</ServerDisclosure>
            <input
              aria-label="Отпечаток сертификата"
              aria-describedby="subscription-certificate-help"
              aria-invalid={!!certificateError}
              placeholder="SHA-256 для самоподписанного сертификата"
              value={pin}
              readOnly={importing}
              onChange={(e) => {
                setPin(e.target.value);
                setCertificateError("");
              }}
              autoComplete="off"
            />
            <small
              id="subscription-certificate-help"
              className="muted"
              role={certificateError ? "alert" : undefined}
              style={{ display: "block", marginTop: 6, color: certificateError ? "var(--danger)" : undefined }}
            >
              {certificateError ||
                "Если ссылка уже содержит #sha256= и 64 символа отпечатка, оставьте поле пустым."}
            </small>
          </details>
          <button
            className="button primary"
            disabled={pending || !url.trim()}
            aria-busy={importing}
            style={importing ? { cursor: "progress" } : undefined}
          >
            {importing ? (
              <RefreshCw className="spin" size={14} aria-hidden="true" />
            ) : (
              <Plus size={14} aria-hidden="true" />
            )}
            {importing ? "Загружаем подписку…" : "Добавить подписку"}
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
