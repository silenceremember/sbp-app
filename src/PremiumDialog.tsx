import { Channel } from "@tauri-apps/api/core";
import {
  ChevronLeft, ChevronRight, CircleAlert, CircleCheck, Copy, Download, ExternalLink, EyeOff,
  FileKey, KeyRound, Laptop, LoaderCircle, MonitorSmartphone, QrCode, RefreshCw, Share2,
  ShieldAlert, Smartphone, Unplug, X,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { call, errorText, isAndroid, type Library } from "./api";
import { premiumDeviceCount } from "./premiumCatalog";
import { useDialogFocus } from "./useDialogFocus";
import "./premium.css";

type Preview = { id: string; server: string; port: number };
type DownloadResult = { Ok: Preview } | { Err: string };
export type PremiumProtocol = "awg" | "vless";
export type PremiumCountry = { code: string; name: string; protocols: string[] };
type Device = { id: string; name: string; location: string; last_seen: string; current: boolean; file: boolean };
export type PremiumStatus = {
  cache_id?: string;
  saved: boolean;
  native: boolean;
  countries: PremiumCountry[];
  devices: Device[];
  active?: number;
  limit?: number;
  expires?: string;
  issue?: string;
  profile_id?: string;
  country?: string;
  protocol?: PremiumProtocol;
};
export type PremiumAction = "devices" | "forget" | "dashboard" | "share";
type Confirmation = "forget" | "discard" | { device: Device };
type ShareFormat = "copy" | "qr" | "file";
type ShareResult = { done: boolean; frames: string[] };
const qrLifetimeSeconds = 90;

// Only local translations are safe to display, including for errors on the download channel.
function problem(error: unknown) {
  const code = error instanceof Error ? error.message : String(error);
  const text = errorText(code);
  return text === code ? "Не удалось выполнить действие. Повторите попытку." : text;
}

function dateLabel(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}/.test(value)) return value;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleDateString("ru-RU", {
    day: "numeric", month: "long", year: "numeric",
    ...(value.includes("T") ? { hour: "2-digit", minute: "2-digit" } : { timeZone: "UTC" }),
  });
}

const currentDevice = isAndroid ? "Это устройство" : "Этот ПК";
const CurrentDeviceIcon = isAndroid ? Smartphone : Laptop;

function deviceName(device: Device, index: number, devices: Device[]) {
  if (device.file) return "Файл AmneziaWG";
  const name = device.name.trim();
  if (!name || name === "Устройство" || name === device.id || /[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}/i.test(name)) {
    return device.current ? currentDevice : `Устройство ${index + 1}`;
  }
  if (devices.some(other => other !== device && other.name.trim() === name)) return `${name} №${index + 1}`;
  return name;
}

function Devices({ status, count, busy, confirm }: {
  status: PremiumStatus;
  count: number;
  busy: boolean;
  confirm: (action: Confirmation) => void;
}) {
  return <>
    <div className="premium-summary">
      <span>Занято мест <strong>{count}{status.limit != null && ` из ${status.limit}`}</strong></span>
      {status.expires && <span>До {dateLabel(status.expires)}</span>}
    </div>
    {status.devices.length > 0 ? (
      <ul className="premium-devices" aria-label="Активные устройства">
        {status.devices.map((device, index) => {
          const name = deviceName(device, index, status.devices);
          const Icon = device.file ? FileKey : device.current ? CurrentDeviceIcon : MonitorSmartphone;
          return (
            <li key={device.id}>
              <Icon size={15} aria-hidden="true" />
              <div>
                <strong>{name}</strong>
                {device.current && name !== currentDevice && <span className="premium-current">{currentDevice}</span>}
                {device.location && <p>{device.location}</p>}
                {device.last_seen && <p>Последняя загрузка {dateLabel(device.last_seen)}</p>}
              </div>
              <button type="button" className="button" disabled={busy}
                aria-label={device.file ? `Отозвать файл ${device.location}` : `Отключить ${name}`}
                onClick={() => confirm({ device: { ...device, name } })}>
                <Unplug size={14} />{device.file ? "Отозвать" : "Отключить"}
              </button>
            </li>
          );
        })}
      </ul>
    ) : count === 0 && <p>В подписке пока нет устройств.</p>}
    {count > status.devices.length && <p>Amnezia вернула неполный список. Обновите данные.</p>}
  </>;
}

function ShareSubscription({ busy, run, notify }: {
  busy: boolean;
  run: (work: () => Promise<void>) => Promise<void>;
  notify: (message: string) => void;
}) {
  const [frames, setFrames] = useState<string[]>([]);
  const [index, setIndex] = useState(0);
  const visible = frames.length > 0;

  useEffect(() => {
    if (!visible) return;
    const hide = () => setFrames([]);
    const onVisibilityChange = () => { if (document.hidden) hide(); };
    const timer = window.setTimeout(hide, qrLifetimeSeconds * 1000);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [visible]);

  const share = (format: ShareFormat) => void run(async () => {
    const result = await call<ShareResult>("premium_share", { format });
    if (!result.done) return;
    if (format !== "qr") {
      notify(format === "copy" ? "Ключ скопирован." : "Файл сохранён.");
      return;
    }
    if (!result.frames.length || !result.frames.every(frame => frame.startsWith("data:image/png;base64,"))) {
      throw new Error("premium_share_failed");
    }
    if (document.hidden) return;
    setIndex(0);
    setFrames(result.frames);
  });

  return <>
    <p className="premium-share-warning">
      <ShieldAlert size={16} aria-hidden="true" />
      <span><strong>Ключ даёт полный доступ к подписке.</strong> Получатель сможет управлять всеми устройствами и передавать ключ дальше.</span>
    </p>
    {visible ? (
      <div className="premium-qr">
        <img src={frames[index]} alt="QR-код подписки" draggable={false} />
        {frames.length > 1 && <div className="premium-qr-controls">
          <button type="button" className="button" aria-label="Предыдущая часть" disabled={!index}
            onClick={() => setIndex(index - 1)}><ChevronLeft size={15} /></button>
          <span aria-live="polite">Часть {index + 1} из {frames.length}</span>
          <button type="button" className="button" aria-label="Следующая часть" disabled={index === frames.length - 1}
            onClick={() => setIndex(index + 1)}><ChevronRight size={15} /></button>
        </div>}
        <p>Код скроется через {qrLifetimeSeconds} секунд.</p>
        <button type="button" className="button" onClick={() => setFrames([])}>
          <EyeOff size={14} />Скрыть QR-код
        </button>
      </div>
    ) : (
      <div className="premium-actions">
        <button type="button" className="button" disabled={busy} onClick={() => share("copy")}>
          <Copy size={14} />Скопировать ключ
        </button>
        <button type="button" className="button" disabled={busy} onClick={() => share("qr")}>
          <QrCode size={14} />Показать QR-код
        </button>
        <button type="button" className="button" disabled={busy} onClick={() => share("file")}>
          <Download size={14} />Сохранить .vpn
        </button>
      </div>
    )}
  </>;
}

function confirmationDetails(action: Confirmation) {
  if (action === "forget") return {
    title: isAndroid ? "Забыть ключ на этом устройстве?" : "Забыть ключ на этом ПК?",
    body: <p>SBP удалит ключ и список стран. Если вы уже подключались, последний профиль останется в списке как обычный. Подписка и устройства останутся активными.</p>,
    button: "Удалить ключ",
  };
  if (action === "discard") return {
    title: "Закрыть без добавления профиля?",
    body: <p>Файл продолжит занимать место в подписке. Повторно скачать его нельзя. Для замены отзовите файл в разделе «Устройства».</p>,
    button: "Закрыть без добавления",
  };
  const { device } = action;
  return {
    title: device.file ? "Отозвать файл AmneziaWG?" : `Отключить устройство «${device.name}»?`,
    body: <>
      {device.location && <p>{device.location}</p>}
      {device.last_seen && <p>Последняя загрузка {dateLabel(device.last_seen)}</p>}
      <p>{device.file
        ? "Все копии файла потеряют доступ после обработки запроса. Сохранённые файлы и профили останутся на устройствах."
        : "Изменение может занять время. Устройство с сохранённым ключом подписки сможет подключиться снова."}</p>
    </>,
    button: device.file ? "Отозвать файл" : "Отключить устройство",
  };
}

export function PremiumActionDialog({ action, status, setStatus, close, accept }: {
  action: PremiumAction;
  status: PremiumStatus;
  setStatus: (value: PremiumStatus) => void;
  close: () => void;
  accept: (library: Library) => void;
}) {
  const [profile, setProfile] = useState<Preview | null>(null);
  const [confirmation, setConfirmation] = useState<Confirmation | null>(action === "forget" ? action : null);
  const [issue, setIssue] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(action === "devices" || action === "dashboard");
  const [deviceRequest, setDeviceRequest] = useState<"loading" | "ready" | "failed">("loading");
  const started = useRef(false);
  const running = useRef(false);

  async function run(work: () => Promise<void>) {
    if (running.current) return;
    running.current = true;
    setIssue("");
    setNotice("");
    setBusy(true);
    try {
      await work();
    } catch (e) {
      // Refresh an outdated device list without retrying the original action.
      const code = e instanceof Error ? e.message : String(e);
      if (action === "devices" && code === "premium_changed") {
        await call<PremiumStatus>("premium_status").then(setStatus).catch(() => undefined);
      }
      setIssue(problem(e));
    } finally {
      running.current = false;
      setBusy(false);
    }
  }

  const refresh = () => void run(async () => {
    setDeviceRequest("loading");
    try {
      setStatus(await call<PremiumStatus>("premium_refresh"));
      setDeviceRequest("ready");
    } catch (error) {
      setDeviceRequest("failed");
      throw error;
    }
  });
  const open = () => void run(async () => {
    const events = new Channel<DownloadResult>((result) => {
      if ("Ok" in result) {
        setProfile(result.Ok);
        setIssue("");
      } else setIssue(problem(result.Err));
    });
    await call("open_premium", { events, useSaved: status.saved });
  });

  useEffect(() => {
    // StrictMode can replay this effect. No mutations run on mount.
    if (started.current) return;
    started.current = true;
    if (action === "devices") refresh();
    if (action === "dashboard") open();
  }, []);

  const finish = async () => {
    if (action === "dashboard") await call("close_premium");
    close();
  };
  const confirm = (value: Confirmation | null) => {
    setIssue("");
    setNotice("");
    setConfirmation(value);
  };
  const cancel = () => {
    if (running.current) return;
    if (confirmation === "discard" || (confirmation && action === "devices")) confirm(null);
    else if (profile) confirm("discard");
    else void run(finish);
  };
  const dialog = useDialogFocus(true, cancel);
  const apply = () => void run(async () => {
    if (!confirmation) return;
    if (confirmation === "forget") {
      const updated = await call<PremiumStatus>("premium_forget");
      setStatus(updated);
      close();
      accept(await call<Library>("library"));
    } else if (confirmation === "discard") {
      if (!profile) return;
      await call("discard_premium_profile", { id: profile.id });
      setProfile(null);
      setConfirmation(null);
      await finish();
    } else {
      const { device } = confirmation;
      setConfirmation(null);
      setStatus(await call<PremiumStatus>("premium_revoke", { id: device.id }));
      setNotice(device.file
        ? "Запрос на отзыв файла отправлен."
        : `Запрос на отключение устройства «${device.name}» отправлен.`);
    }
  });

  const details = confirmation && confirmationDetails(confirmation);
  const showDevices = action === "devices" && !details;
  const deviceCount = deviceRequest === "ready" ? premiumDeviceCount(status) : undefined;
  const retryDevices = showDevices && deviceRequest !== "loading" && deviceCount == null;
  const message = issue || (retryDevices
    ? status.issue ? problem(status.issue) : "Amnezia не передала данные об устройствах."
    : "");
  const Icon = action === "share" ? Share2 : action === "forget" ? KeyRound : action === "devices" ? MonitorSmartphone :
    action === "dashboard" && !profile ? ExternalLink : FileKey;
  const title = details?.title ?? (profile ? "Профиль AmneziaWG" :
    action === "share" ? "Поделиться подпиской" : showDevices ? "Устройства" : "Кабинет Amnezia");
  return (
    <div className="modal-backdrop" onMouseDown={(e) => {
      if (e.target === e.currentTarget && !profile) cancel();
    }}>
      <section ref={dialog} className="modal premium-dialog ui-compact-form" role="dialog"
        aria-modal="true" aria-labelledby="premium-title" aria-busy={busy}>
        <header>
          <h2 id="premium-title"><Icon size={16} aria-hidden="true" />{title}</h2>
          {busy && <LoaderCircle aria-label="Подождите" size={14} className="spin" />}
          {showDevices && !retryDevices && <button type="button" className="icon-button" disabled={busy}
            aria-label="Обновить данные" onClick={refresh}><RefreshCw size={14} /></button>}
          <button type="button" className="icon-button" disabled={busy} onClick={cancel}
            aria-label="Закрыть"><X size={15} /></button>
        </header>
        {notice && <p className="premium-notice" role="status"><CircleCheck size={14} />{notice}</p>}
        {details ? <>
          {details.body}
          <div className="premium-actions">
            <button type="button" className="button" autoFocus disabled={busy} onClick={cancel}>Отмена</button>
            <button type="button" className="button danger" disabled={busy} onClick={apply}>
              {details.button}
            </button>
          </div>
        </> : profile ? <>
          <div className="premium-summary">
            <span>{profile.server}:{profile.port}</span>
          </div>
          <p>Добавьте профиль на этот ПК сейчас. Повторно скачать его нельзя.</p>
          <div className="premium-actions">
            <button type="button" className="button primary" disabled={busy}
              onClick={() => void run(async () => {
                accept(await call<Library>("import_premium_profile", { id: profile.id }));
                setProfile(null);
                await finish();
              })}><Laptop size={15} />Добавить на этот ПК</button>
            <button type="button" className="button" disabled={busy} onClick={cancel}>Отмена</button>
          </div>
        </> : action === "share" ? (
          <ShareSubscription busy={busy} run={run} notify={setNotice} />
        ) : showDevices ? (
          deviceRequest === "loading" ? <p role="status">Запрашиваем список устройств</p>
            : deviceCount != null && <Devices status={status} count={deviceCount} busy={busy} confirm={confirm} />
        ) : action === "dashboard" && <>
          <p>Выберите страну в кабинете и скачайте файл AmneziaWG. SBP предложит добавить профиль на этот ПК.</p>
          <button type="button" className="button" disabled={busy} onClick={open}>
            <ExternalLink size={15} />Открыть кабинет
          </button>
        </>}
        {message && <small className="subscription-issue" role="alert">
          <CircleAlert size={14} />{message}
        </small>}
        {retryDevices && <button type="button" className="button" disabled={busy} onClick={refresh}>
          <RefreshCw size={14} />Повторить запрос
        </button>}
      </section>
    </div>
  );
}
