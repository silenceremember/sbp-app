import { ToggleSwitch } from "./ToggleSwitch";
import { subscriptionTarget, unwrapLink } from "./subscriptionLink";
import { useDialogFocus } from "./useDialogFocus";
import { SettingLabel } from "./SettingHint";
import { ServerDisclosure } from "./ServerChevron";
import { useRef, useState } from "react";
import { Plus, X, Check, RefreshCw, FileUp, Download, Link2 } from "lucide-react";
import { call, errorText, type Library, type Subscription } from "./api";

type Task = (work: () => Promise<void>) => Promise<void>;
type PanelCertificate = { origin: string; pin: string };
const maxFileSize = 8 * 1024 * 1024;

function useSubscriptionFiles(
  task: Task,
  accept: (library: Library) => void,
  replaceId: string | null = null,
) {
  const [error, setError] = useState("");
  const running = useRef(false);
  const run = async (action: () => Promise<void>, fallback: string) => {
    if (running.current) return;
    running.current = true;
    setError("");
    try {
      await task(async () => {
        try {
          await action();
        } catch (failure) {
          // Never send file contents or unrecognised native errors to the journal.
          const code = failure instanceof Error ? failure.message : String(failure);
          const message = errorText(code);
          setError(message === code ? fallback : message);
        }
      });
    } finally {
      running.current = false;
    }
  };
  const open = (file: File) => {
    if (!/\.sbp$/i.test(file.name)) return setError("Выберите файл .sbp.");
    if (!file.size) return setError("Файл подписки пуст.");
    if (file.size > maxFileSize) return setError("Размер файла не должен превышать 8 МиБ.");
    void run(async () => {
      const text = await file.text();
      accept(await call<Library>("import_subscription_file", { text, replaceId }));
    }, "Не удалось открыть подписку. Проверьте файл .sbp.");
  };
  const download = () => {
    if (!replaceId || !window.confirm(
      "Файл содержит ключи доступа к подписке. Любой, у кого есть файл, сможет пользоваться вашими подключениями. Сохранить его на этом устройстве?",
    )) return;
    void run(async () => {
      const text = await call<string>("export_subscription_file", { id: replaceId });
      const file = new Blob([text], { type: "application/octet-stream" });
      if (!file.size || file.size > maxFileSize) {
        setError("Размер файла подписки должен быть от 1 байта до 8 МиБ.");
        return;
      }
      const link = document.createElement("a");
      link.href = URL.createObjectURL(file);
      link.download = "SBP.sbp";
      try {
        document.body.append(link);
        link.click();
      } finally {
        link.remove();
        window.setTimeout(() => URL.revokeObjectURL(link.href), 30_000);
      }
    }, "Не удалось сохранить файл подписки.");
  };
  return { open, download, error, clearError: () => setError("") };
}

function SubscriptionFileButton({
  label, disabled, open,
}: {
  label: string;
  disabled: boolean;
  open: (file: File) => void;
}) {
  const picker = useRef<HTMLInputElement>(null);
  return (
    <>
      <input
        ref={picker}
        type="file"
        accept=".sbp"
        hidden
        disabled={disabled}
        aria-label="Файл подписки .sbp"
        onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (file && !disabled) open(file);
        }}
      />
      <button
        type="button"
        className="button"
        disabled={disabled}
        onClick={() => picker.current?.click()}
      >
        <FileUp size={14} aria-hidden="true" />
        {label}
      </button>
    </>
  );
}

export function useSubscriptionTrust(
  task: Task,
  onSuccess: (library: Library) => void,
  replaceId: string | null = null,
) {
  const files = useSubscriptionFiles(task, onSuccess, replaceId);
  const [challenge, setChallenge] = useState<{
    origin: string;
    url: string;
    pin: string | null;
  } | null>(null);
  const [providerPin, setProviderPin] = useState("");
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState("");
  const running = useRef(false);
  const cancel = () => {
    if (!running.current) setChallenge(null);
  };
  const dialogRef = useDialogFocus(!!challenge, cancel);

  const submit = async (url: string, pin: string) => {
    if (!url || running.current) return;
    files.clearError();
    try {
      url = subscriptionTarget(url);
    } catch (failure) {
      setError(errorText(failure));
      return;
    }
    running.current = true;
    setImporting(true);
    setError("");
    try {
      await task(async () => {
        try {
          let library: Library;
          try {
            library = await call<Library>("add_subscription", { url, pin, replaceId });
          } catch (failure) {
            const code =
              failure instanceof Error ? failure.message : String(failure);
            if (pin || code !== "subscription_certificate_required")
              throw failure;
            const address = new URL(url);
            if (!address.pathname.endsWith("/manifest.json")) {
              // No network probe or panel trust for external subscriptions.
              setProviderPin("");
              setChallenge({ origin: address.origin, url, pin: null });
              return;
            }
            if (url.includes("#")) throw failure;
            // Keep the exact URL paired with the certificate, even if an import
            // field is changed while the request is in flight.
            const panel = await call<PanelCertificate>(
              "probe_subscription_certificate",
              { url },
            );
            setChallenge({ ...panel, url });
            return;
          }
          setChallenge(null);
          onSuccess(library);
        } catch (failure) {
          setChallenge(null);
          setError(errorText(failure));
          throw failure;
        }
      });
    } finally {
      running.current = false;
      setImporting(false);
    }
  };

  const external = challenge?.pin === null;
  const heading = external ? "Сертификат подписки" : "Доверять этой панели?";
  const trustDialog = challenge && (
    <div className="modal-backdrop">
      <section
        ref={dialogRef}
        className="modal subscription-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={heading}
      >
        <h2>{heading}</h2>
        <strong dir="ltr" style={{ overflowWrap: "anywhere" }}>
          {challenge.origin}
        </strong>
        {external ? (
          <>
            <p className="editor-note" style={{ marginTop: 8 }}>
              Не удалось проверить сертификат. Если поставщик подписки передал
              вам его отпечаток, вставьте его сюда.
            </p>
            <input
              aria-label="Отпечаток сертификата"
              placeholder="SHA-256"
              autoComplete="off"
              spellCheck={false}
              value={providerPin}
              readOnly={importing}
              onChange={(e) => setProviderPin(e.target.value)}
              style={{ width: "100%" }}
            />
          </>
        ) : (
          <p className="editor-note" style={{ marginTop: 8 }}>
            Не удалось подтвердить, кому принадлежит сервер. Продолжайте, только
            если вы получили ссылку из надёжного источника и узнаёте адрес
            панели.
          </p>
        )}
        <div className="modal-actions" style={{ marginTop: 0 }}>
          <button
            type="button"
            className="button"
            autoFocus
            disabled={importing}
            onClick={cancel}
          >
            Отмена
          </button>
          <button
            type="button"
            className="button primary"
            disabled={importing || (external && !providerPin.trim())}
            aria-busy={importing}
            onClick={() =>
              void submit(challenge.url, challenge.pin ?? providerPin.trim())
            }
          >
            {importing && (
              <RefreshCw className="spin" size={14} aria-hidden="true" />
            )}
            {importing
              ? (replaceId ? "Обновляем…" : "Добавляем…")
              : external
                ? (replaceId ? "Проверить и заменить" : "Проверить и добавить")
                : (replaceId ? "Доверять и заменить" : "Доверять и добавить")}
          </button>
        </div>
      </section>
    </div>
  );

  return {
    addSubscription: (url: string) =>
      challenge ? Promise.resolve() : submit(url.trim(), ""),
    trustDialog,
    importing,
    importFile: (file: File) => {
      if (challenge || running.current) return;
      setError("");
      files.open(file);
    },
    error: files.error || error,
    clearError: () => {
      setError("");
      files.clearError();
    },
  };
}

export function SubscriptionAdd({
  initialUrl,
  replaceId,
  accept,
  task,
  busy,
  close,
}: {
  initialUrl?: string;
  replaceId?: string;
  close: () => void;
  accept: (l: Library) => void;
  task: Task;
  busy: boolean;
}) {
  const [url, setUrl] = useState(initialUrl ?? "");
  const { addSubscription, importFile, trustDialog, importing, error, clearError } =
    useSubscriptionTrust(task, (library) => {
      accept(library);
      close();
    }, replaceId);
  const pending = busy || importing || !!trustDialog;
  const dialogRef = useDialogFocus(!trustDialog, () => {
    if (!pending) close();
  });
  const title = replaceId ? "Заменить ссылку" : "Добавить подписку";
  const replicas = url.includes("/manifest.json#sha256=") ? (url.match(/&mirror=/g) ?? []).length : 0;
  return (
    <>
      <div
        className="modal-backdrop"
        style={trustDialog ? { display: "none" } : undefined}
        onMouseDown={(e) => {
          if (e.target === e.currentTarget && !pending) close();
        }}
      >
        <section
          ref={dialogRef}
          className="modal subscription-dialog ui-compact-form"
          role="dialog"
          aria-modal="true"
          aria-label={title}
        >
          <form
            className="subscription-add-form"
            aria-label={title}
            onSubmit={(e) => {
              e.preventDefault();
              if (!pending) void addSubscription(url);
            }}
          >
            <div className="subscription-add-heading">
              <strong>{title}</strong>
              <button
                type="button"
                className="icon-button"
                aria-label={replaceId ? "Закрыть замену ссылки" : "Закрыть добавление подписки"}
                disabled={pending}
                onClick={close}
              >
                <X size={15} />
              </button>
            </div>
            <input
              autoFocus
              type="url"
              aria-label="Ссылка подписки"
              placeholder={replaceId ? "Вставьте новую ссылку на подписку" : "Вставьте ссылку на подписку"}
              required
              autoComplete="off"
              spellCheck={false}
              value={url}
              readOnly={pending}
              onChange={(e) => {
                setUrl(unwrapLink(e.target.value));
                clearError();
              }}
            />
            <small className="muted">
              {replicas ? "Если основная панель недоступна, SBP проверит резервные адреса."
                : "SBP, V2Ray / Base64, Clash / Clash Meta, Xray и sing-box JSON."}
            </small>
            {error && (
              <small role="alert" style={{ color: "var(--danger)" }}>
                {error}
              </small>
            )}
            <div className="subscription-add-actions">
              {!replaceId && (
                <SubscriptionFileButton
                  label="Открыть файл .sbp"
                  disabled={pending}
                  open={importFile}
                />
              )}
              <button
                type="submit"
                className="button primary"
                disabled={pending || !url.trim()}
                aria-busy={importing}
                style={importing ? { cursor: "progress" } : undefined}
              >
                {importing ? (
                  <RefreshCw className="spin" size={14} aria-hidden="true" />
                ) : replaceId ? (
                  <Link2 size={14} aria-hidden="true" />
                ) : (
                  <Plus size={14} aria-hidden="true" />
                )}
                {importing ? "Загружаем подписку…" : title}
              </button>
            </div>
          </form>
        </section>
      </div>
      {trustDialog}
    </>
  );
}
export function SubscriptionOptions({
  subscription,
  busy,
  task,
  accept,
  replaceLink,
  save,
  expanded = false,
}: {
  subscription: Subscription;
  expanded?: boolean;
  busy: boolean;
  task: Task;
  accept: (library: Library) => void;
  replaceLink: () => void;
  save: (v: NonNullable<Subscription["preferences"]>) => void;
}) {
  const files = useSubscriptionFiles(task, accept, subscription.id);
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
      {!!subscription.mirror_count && subscription.refreshed_at !== 0 && (
        <div className="setting-row">
          <span>{subscription.using_mirror ? "Резервная панель" : "Основная панель"}</span>
          <span>{subscription.last_authority || subscription.server}</span>
        </div>
      )}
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
          <SettingLabel hint="Если указать 0, используется интервал с сервера.">
            Интервал обновления, с
          </SettingLabel>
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
      <div className="inline-actions">
        <button className="button" disabled={busy} onClick={() => save(preferences)}>
          <Check size={14} />
          Сохранить
        </button>
        <button className="button" disabled={busy} onClick={replaceLink}>
          <Link2 size={14} aria-hidden="true" />
          Заменить ссылку
        </button>
        {subscription.kind === "sbp" && (
          <>
            <SubscriptionFileButton
              label="Обновить из файла"
              disabled={busy}
              open={files.open}
            />
            <button className="button" disabled={busy} onClick={files.download}>
              <Download size={14} aria-hidden="true" />
              Сохранить .sbp
            </button>
          </>
        )}
      </div>
      {files.error && (
        <small role="alert" style={{ color: "var(--danger)" }}>{files.error}</small>
      )}
    </details>
  );
}
