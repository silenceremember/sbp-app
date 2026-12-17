import { ToggleSwitch } from "./ToggleSwitch";
import { happDefault, isAmneziaInput, isSubscriptionLink, subscriptionTarget, unwrapLink } from "./subscriptionLink";
import { useDialogFocus } from "./useDialogFocus";
import { ServerDisclosure } from "./ServerChevron";
import { ruleConditions, ruleKinds } from "./RoutingRules";
import { Fragment, useId, useRef, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { Plus, X, Check, RefreshCw, FileUp, Download, Link2, CircleAlert, Server, ShieldQuestion, ClipboardPaste } from "lucide-react";
import { call, errorText, isAndroid, type Library, type Subscription } from "./api";

type Task = (work: () => Promise<void>) => Promise<void>;
type PanelCertificate = { origin: string; pin: string };
const maxFileSize = 8 * 1024 * 1024;
const subscriptionActions: Record<string, string> = {
  direct: "Напрямую",
  block: "Блокировать",
  proxy: "Через сервер",
  profile: "Через профиль",
};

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

function HappMode({ value, onChange, disabled, pendingChange = false }: {
  value: boolean;
  onChange: (enabled: boolean) => void;
  disabled: boolean;
  pendingChange?: boolean;
}) {
  const title = useId();
  const help = useId();
  return (
    <div className="setting-row">
      <span>
        <span id={title}>Совместимость с Happ</span>
        <small id={help} className="muted">
          {pendingChange
            ? "При сохранении SBP загрузит подписку в выбранном формате."
            : "Запрашивать подписку в формате Happ. Подходит для PlusOne."}
        </small>
      </span>
      <ToggleSwitch
        aria-labelledby={title}
        aria-describedby={help}
        disabled={disabled}
        checked={value}
        onChange={(e) => onChange(e.target.checked)}
      />
    </div>
  );
}

export function useSubscriptionTrust(
  task: Task,
  input: string,
  onSuccess: (library: Library) => void,
  replaceId: string | null = null,
  previousHapp = false,
) {
  const files = useSubscriptionFiles(task, onSuccess, replaceId);
  const [challenge, setChallenge] = useState<{
    origin: string;
    url: string;
    pin: string | null;
    happ?: boolean;
  } | null>(null);
  const [happOverride, setHappOverride] = useState<boolean>();
  const suggested = happDefault(input, previousHapp);
  const happ = suggested === undefined ? undefined : happOverride ?? suggested;
  const [providerPin, setProviderPin] = useState("");
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState("");
  const running = useRef(false);
  const cancel = () => {
    if (!running.current) setChallenge(null);
  };
  const dialogRef = useDialogFocus(!!challenge, cancel);

  const submit = async (url: string, pin: string, happ?: boolean) => {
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
            library = await call<Library>("add_subscription", { url, pin, replaceId, happ });
          } catch (failure) {
            const code =
              failure instanceof Error ? failure.message : String(failure);
            if (pin || code !== "subscription_certificate_required")
              throw failure;
            const address = new URL(url);
            if (!address.pathname.endsWith("/manifest.json")) {
              // No network probe or panel trust for external subscriptions.
              setProviderPin("");
              setChallenge({ origin: address.origin, url, pin: null, happ });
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
        className="modal subscription-dialog trust-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={heading}
      >
        <h2><ShieldQuestion size={16} aria-hidden="true" />{heading}</h2>
        <strong dir="ltr">
          {challenge.origin}
        </strong>
        {external ? (
          <>
            <p className="editor-note">
              Не удалось проверить сертификат. Вставьте отпечаток, полученный от поставщика подписки.
            </p>
            <input
              aria-label="Отпечаток сертификата"
              placeholder="SHA-256"
              autoComplete="off"
              spellCheck={false}
              value={providerPin}
              readOnly={importing}
              onChange={(e) => setProviderPin(e.target.value)}
            />
          </>
        ) : (
          <p className="editor-note">
            Не удалось подтвердить владельца сервера. Продолжайте, только если узнаёте адрес панели и доверяете источнику ссылки.
          </p>
        )}
        <div className="modal-actions">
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
              void submit(challenge.url, challenge.pin ?? providerPin.trim(), challenge.happ)
            }
          >
            {importing && (
              <RefreshCw className="spin" size={14} aria-hidden="true" />
            )}
            {importing
              ? (replaceId ? "Обновляем" : "Добавляем")
              : external
                ? (replaceId ? "Проверить и заменить" : "Проверить и добавить")
                : (replaceId ? "Доверять и заменить" : "Доверять и добавить")}
          </button>
        </div>
      </section>
    </div>
  );

  return {
    addSubscription: () =>
      challenge ? Promise.resolve() : submit(input.trim(), "", happ),
    happToggle: happ !== undefined && (
      <HappMode
        value={happ}
        disabled={importing || !!challenge}
        onChange={(enabled) => {
          setHappOverride(enabled);
          setError("");
        }}
      />
    ),
    trustDialog,
    importing,
    importFile: (file: File) => {
      if (challenge || running.current) return;
      setError("");
      files.open(file);
    },
    error: files.error || error,
    clearError: () => {
      setHappOverride(undefined);
      setError("");
      files.clearError();
    },
  };
}

export function SubscriptionAdd({
  initialUrl,
  replaceId,
  previousHapp,
  onPremium,
  accept,
  task,
  busy,
  close,
}: {
  initialUrl?: string;
  previousHapp?: boolean;
  replaceId?: string;
  onPremium?: (key: string) => Promise<void>;
  close: () => void;
  accept: (l: Library) => void;
  task: Task;
  busy: boolean;
}) {
  const [url, setUrl] = useState(() => unwrapLink(initialUrl ?? ""));
  const input = useRef<HTMLInputElement>(null);
  const [pasteError, setPasteError] = useState("");
  const [addingKey, setAddingKey] = useState(false);
  const { addSubscription, importFile, trustDialog, happToggle, importing: addingLink, error, clearError } =
    useSubscriptionTrust(task, url, (library) => {
      accept(library);
      close();
    }, replaceId, previousHapp);
  const importing = addingKey || addingLink;
  const pending = busy || importing || !!trustDialog;
  const key = isAmneziaInput(url);
  const acceptsKey = !replaceId && !!onPremium;
  const [invalid, setInvalid] = useState(false);
  function changeUrl(text: string) {
    setUrl(unwrapLink(text));
    setInvalid(false);
    setPasteError("");
    clearError();
  }
  async function submit() {
    if (pending) return;
    if (!key) return addSubscription();
    if (replaceId || !onPremium) {
      setPasteError(replaceId
        ? "Добавьте ключ Amnezia как новую подписку."
        : errorText("premium_desktop_only"));
      return;
    }
    setAddingKey(true);
    setPasteError("");
    clearError();
    try {
      await task(async () => {
        try {
          await onPremium(url);
          close();
        } catch (failure) {
          // A provider error may contain the key. Show only local translations.
          const code = failure instanceof Error ? failure.message : String(failure);
          const message = errorText(code);
          setPasteError(message === code ? "Не удалось добавить подписку. Проверьте ключ и повторите попытку." : message);
        }
      });
    } finally {
      setAddingKey(false);
    }
  }
  async function editUrl() {
    input.current?.focus();
    if (url) return changeUrl("");
    try {
      const text = isTauri() ? await invoke<string>("read_clipboard") : await navigator.clipboard.readText();
      if (!input.current || input.current.value || input.current.readOnly) return;
      const link = unwrapLink(text);
      if (isAmneziaInput(link)) return changeUrl(link);
      if (!isSubscriptionLink(link)) {
        setPasteError("Скопируйте одну ссылку на подписку и повторите попытку.");
        return;
      }
      changeUrl(link);
    } catch {
      if (input.current && !input.current.value) setPasteError("Не удалось прочитать буфер обмена. Вставьте ссылку в поле вручную.");
    }
  }
  const issue = invalid ? "Вставьте полную ссылку, включая протокол." : pasteError || error;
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
            noValidate
            aria-label={title}
            onSubmit={(e) => {
              e.preventDefault();
              if (!e.currentTarget.checkValidity()) {
                setInvalid(true);
                e.currentTarget.querySelector("input")?.focus();
                return;
              }
              void submit();
            }}
          >
            <div className="subscription-add-heading">
              <h2>{title}</h2>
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
            <div className="subscription-link-field">
              <input
                ref={input}
                autoFocus
                type={key ? "text" : "url"}
                aria-label="Ссылка подписки"
                aria-invalid={invalid}
                aria-describedby={issue ? "subscription-issue" : happToggle ? undefined : "subscription-formats"}
                placeholder={replaceId ? "Вставьте новую ссылку на подписку" : acceptsKey ? "Вставьте ссылку или ключ Amnezia" : "Вставьте ссылку на подписку"}
                required
                autoComplete="off"
                spellCheck={false}
                value={key ? "Ключ Amnezia" : url}
                readOnly={pending || key}
                onKeyDown={(e) => {
                  if (key && !pending && (e.key === "Backspace" || e.key === "Delete")) {
                    e.preventDefault();
                    changeUrl("");
                  }
                }}
                onPaste={(e) => {
                  const text = e.clipboardData.getData("text/plain");
                  if (!pending && (key || isAmneziaInput(text))) {
                    e.preventDefault();
                    changeUrl(text);
                  }
                }}
                onChange={(e) => changeUrl(e.target.value)}
              />
              {(url || !isAndroid) && (
                <button
                  type="button"
                  className="icon-button"
                  aria-label={key ? "Очистить ключ" : url ? "Очистить ссылку" : "Вставить ссылку из буфера обмена"}
                  disabled={pending}
                  onClick={editUrl}
                >
                  {url ? <X size={15} /> : <ClipboardPaste size={15} />}
                </button>
              )}
            </div>
            {happToggle || (
              <small id="subscription-formats" className="muted">
                {key && acceptsKey ? "Доступные серверы появятся в списке профилей."
                  : replicas ? "Если основная панель недоступна, SBP проверит резервные адреса."
                  : "SBP, PlusOne, Happ, V2Ray, Base64, Clash, Clash Meta, Xray и sing-box JSON"}
              </small>
            )}
            {issue && (
              <small role="alert" id="subscription-issue" className="subscription-issue">
                <CircleAlert size={14} aria-hidden="true" />
                {issue}
              </small>
            )}
            <div className="subscription-add-actions">
              {!replaceId && (
                <SubscriptionFileButton
                  label="Открыть файл .sbp"
                  disabled={pending}
                  open={(file) => { setInvalid(false); setPasteError(""); importFile(file); }}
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
                {importing ? "Загружаем подписку" : title}
              </button>
            </div>
          </form>
        </section>
      </div>
      {trustDialog}
    </>
  );
}
function intervalCaption(seconds: number) {
  if (!seconds) return "По расписанию сервера";
  return [
    Math.floor(seconds / 3600) && `${Math.floor(seconds / 3600)} ч`,
    Math.floor(seconds % 3600 / 60) && `${Math.floor(seconds % 3600 / 60)} мин`,
    seconds % 60 && `${seconds % 60} с`,
  ].filter(Boolean).join(" ");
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
  const intervalId = useId();
  const proxyLabel = useId();
  const rulesLabel = useId();
  const [preferences, set] = useState(
    subscription.preferences ?? {
      name: "",
      refresh_seconds: 0,
      use_proxy: false,
    },
  );
  const intervalValid = Number.isInteger(preferences.refresh_seconds) &&
    preferences.refresh_seconds >= 0 && preferences.refresh_seconds <= 86400;
  const modified = preferences.name !== (subscription.preferences?.name ?? "") ||
    preferences.refresh_seconds !== (subscription.preferences?.refresh_seconds ?? 0) ||
    !!preferences.use_proxy !== !!subscription.preferences?.use_proxy ||
    !!preferences.happ !== !!subscription.preferences?.happ ||
    !!preferences.ignore_routing !== !!subscription.preferences?.ignore_routing;
  return (
    <details className="subscription-options" open={expanded || undefined}>
      <ServerDisclosure>Параметры подписки</ServerDisclosure>
      {!!subscription.mirror_count && subscription.refreshed_at !== 0 && (
        <div className="setting-row subscription-origin">
          <span><Server size={13} aria-hidden="true" />{subscription.using_mirror ? "Резервная панель" : "Основная панель"}</span>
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
          Интервал обновления, с
          <input
            type="number"
            inputMode="numeric"
            aria-describedby={intervalId}
            min={0}
            max={86400}
            aria-invalid={!intervalValid}
            value={Number.isNaN(preferences.refresh_seconds) ? "" : preferences.refresh_seconds}
            onChange={(e) =>
              set({ ...preferences, refresh_seconds: e.target.valueAsNumber })
            }
          />
        </label>
        <small id={intervalId} className="interval-caption" role={intervalValid ? undefined : "alert"}>
          {intervalValid ? intervalCaption(preferences.refresh_seconds) : "Целое число от 0 до 86 400"}
        </small>
      </div>
      <div className="setting-row">
        <span id={proxyLabel}>Автообновление через прокси</span>
        <ToggleSwitch
          aria-labelledby={proxyLabel}
          checked={preferences.use_proxy}
          onChange={(e) => set({ ...preferences, use_proxy: e.target.checked })}
        />
      </div>
      {subscription.kind === "external" && (
        <HappMode
          pendingChange={!!preferences.happ !== !!subscription.preferences?.happ}
          value={!!preferences.happ}
          disabled={busy}
          onChange={(happ) => set({ ...preferences, happ })}
        />
      )}
      {!!subscription.routing?.length && (
        <>
          <div className="setting-row">
            <span id={rulesLabel}>Правила подписки ({subscription.routing.length})</span>
            <ToggleSwitch
              aria-labelledby={rulesLabel}
              checked={!preferences.ignore_routing}
              onChange={(e) =>
                set({ ...preferences, ignore_routing: !e.target.checked })
              }
            />
          </div>
          <details>
            <ServerDisclosure>Просмотреть правила</ServerDisclosure>
            <div className="subscription-routing">
              {subscription.routing.map((rule, i) => (
                <div key={rule.id ?? i}>
                  {ruleConditions(rule).map((condition, index) => (
                    <Fragment key={index}>
                      <span className="subscription-condition">
                        {Object.hasOwn(ruleKinds, condition.kind) ? ruleKinds[condition.kind] : condition.kind}
                      </span>
                      <span className="subscription-value">
                        {condition.negate ? "кроме " : ""}{condition.values.join(", ")}
                      </span>
                    </Fragment>
                  ))}
                  <span className="subscription-action">
                    {Object.hasOwn(subscriptionActions, rule.action) ? subscriptionActions[rule.action] : rule.action}
                  </span>
                </div>
              ))}
            </div>
          </details>
        </>
      )}
      <div className="inline-actions">
        <button className="button primary" disabled={busy || !modified || !intervalValid} onClick={() => save(preferences)}>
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
        <small role="alert" className="subscription-issue"><CircleAlert size={14} />{files.error}</small>
      )}
    </details>
  );
}
