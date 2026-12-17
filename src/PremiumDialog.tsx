import { Channel } from "@tauri-apps/api/core";
import {
  CircleAlert, CircleCheck, Download, ExternalLink, FileKey, KeyRound, Laptop,
  LoaderCircle, MonitorSmartphone, RefreshCw, Unplug, X,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { call, errorText, type Library } from "./api";
import { useDialogFocus } from "./useDialogFocus";
import "./premium.css";

type Preview = { id: string; server: string; port: number };
type DownloadResult = { Ok: Preview } | { Err: string };
export type PremiumCountry = { code: string; name: string; protocols: string[]; has_file: boolean };
type Device = { id: string; name: string; location: string; last_seen: string; current: boolean; file: boolean };
export type PremiumStatus = {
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
};
export type PremiumAction = "devices" | "forget" | "dashboard" | { country: PremiumCountry };
type Confirmation = "forget" | "discard" | { country: PremiumCountry } | { device: Device };

function occupied(status: PremiumStatus) {
  return status.active ?? status.devices.length;
}

function grantIssue(status: PremiumStatus, code: string) {
  if (!status.native) return status.issue || "premium_changed";
  const country = status.countries.find(item => item.code === code);
  if (!country) return "premium_location";
  if (country.has_file) return "premium_file_exists";
  return status.limit != null && occupied(status) >= status.limit ? "premium_limit" : "";
}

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

function deviceName(device: Device, index: number, devices: Device[]) {
  if (device.file) return "Файл AmneziaWG";
  const name = device.name.trim();
  if (!name || name === "Устройство" || name === device.id || /[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}/i.test(name)) {
    return device.current ? "Этот ПК" : `Устройство ${index + 1}`;
  }
  if (devices.some(other => other !== device && other.name.trim() === name)) return `${name} №${index + 1}`;
  return name;
}

function Devices({ status, busy, confirm }: {
  status: PremiumStatus;
  busy: boolean;
  confirm: (action: Confirmation) => void;
}) {
  if (!status.native) return null;
  const count = occupied(status);
  return <>
    <div className="premium-summary">
      <span>Занято мест <strong>{count}{status.limit != null && ` из ${status.limit}`}</strong></span>
      {status.expires && <span>До {dateLabel(status.expires)}</span>}
    </div>
    {status.devices.length > 0 ? (
      <ul className="premium-devices" aria-label="Активные устройства">
        {status.devices.map((device, index) => {
          const name = deviceName(device, index, status.devices);
          const Icon = device.file ? FileKey : device.current ? Laptop : MonitorSmartphone;
          return (
            <li key={device.id}>
              <Icon size={15} aria-hidden="true" />
              <div>
                <strong>{name}</strong>
                {device.current && name !== "Этот ПК" && <span className="premium-current">Этот ПК</span>}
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
    ) : !count && <p>В подписке пока нет устройств.</p>}
    {count > status.devices.length && <p>Amnezia вернула неполный список. Обновите данные.</p>}
  </>;
}

function confirmationDetails(action: Confirmation, status: PremiumStatus) {
  if (action === "forget") return {
    title: "Забыть ключ на этом ПК?",
    body: <p>SBP удалит ключ и список стран. Если вы уже подключались, последний профиль останется в списке как обычный. Подписка и устройства останутся активными.</p>,
    button: "Удалить ключ",
  };
  if (action === "discard") return {
    title: "Закрыть без сохранения?",
    body: <p>Файл продолжит занимать место в подписке. Повторно скачать его нельзя. Для замены отзовите файл в разделе «Устройства».</p>,
    button: "Закрыть без сохранения",
  };
  if ("country" in action) return {
    title: "Файл для другого устройства",
    body: <>
      <strong>{action.country.name}</strong>
      <p>Файл AmneziaWG займёт одно место в подписке.
        {status.limit != null && ` Сейчас занято ${occupied(status)} из ${status.limit}.`}</p>
      <p>Сохраните файл сразу после выпуска. Закрытие окна не освободит место.</p>
    </>,
    button: "Выпустить файл",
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
  const [confirmation, setConfirmation] = useState<Confirmation | null>(
    action === "forget" || typeof action === "object" ? action : null,
  );
  const [issue, setIssue] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(action === "devices" || action === "dashboard");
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
      // The server can reject an outdated device list or a file already
      // issued on another computer. Read its new state without retrying.
      const code = e instanceof Error ? e.message : String(e);
      if (["premium_changed", "premium_file_exists", "premium_limit"].includes(code)) {
        await call<PremiumStatus>("premium_status").then(setStatus).catch(() => undefined);
      }
      setIssue(problem(e));
    } finally {
      running.current = false;
      setBusy(false);
    }
  }

  const refresh = () => void run(async () => {
    setStatus(await call<PremiumStatus>("premium_refresh"));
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
    } else if ("country" in confirmation) {
      const { country } = confirmation;
      const preview = await call<Preview>("premium_issue_file", { code: country.code });
      setProfile(preview);
      setConfirmation(null);
      // A stale device list or failed refresh must never result in a second issue request.
      setStatus({ ...status, countries: status.countries.map(item =>
        item.code === country.code ? { ...item, has_file: true } : item) });
      setStatus(await call<PremiumStatus>("premium_status"));
    } else {
      const { device } = confirmation;
      setConfirmation(null);
      setStatus(await call<PremiumStatus>("premium_revoke", { id: device.id }));
      setNotice(device.file
        ? "Запрос на отзыв файла отправлен."
        : `Запрос на отключение устройства «${device.name}» отправлен.`);
    }
  });

  const details = confirmation && confirmationDetails(confirmation, status);
  const showDevices = action === "devices" && !details;
  const unavailable = confirmation && typeof confirmation === "object" && "country" in confirmation
    ? grantIssue(status, confirmation.country.code) : "";
  const statusIssue = showDevices ? status.issue : unavailable;
  const Icon = action === "forget" ? KeyRound : action === "devices" ? MonitorSmartphone :
    action === "dashboard" && !profile ? ExternalLink : FileKey;
  const title = details?.title ?? (profile ? "Профиль AmneziaWG" :
    showDevices ? "Устройства" : "Кабинет Amnezia");
  return (
    <div className="modal-backdrop" onMouseDown={(e) => {
      if (e.target === e.currentTarget && !profile) cancel();
    }}>
      <section ref={dialog} className="modal premium-dialog ui-compact-form" role="dialog"
        aria-modal="true" aria-labelledby="premium-title" aria-busy={busy}>
        <header>
          <h2 id="premium-title"><Icon size={16} aria-hidden="true" />{title}</h2>
          {busy && <LoaderCircle aria-label="Подождите" size={14} className="spin" />}
          {showDevices && <button type="button" className="icon-button" disabled={busy}
            aria-label="Обновить данные" onClick={refresh}><RefreshCw size={14} /></button>}
          <button type="button" className="icon-button" disabled={busy} onClick={cancel}
            aria-label="Закрыть"><X size={15} /></button>
        </header>
        {notice && <p className="premium-notice" role="status"><CircleCheck size={14} />{notice}</p>}
        {details ? <>
          {details.body}
          <div className="premium-actions">
            <button type="button" className="button" autoFocus disabled={busy} onClick={cancel}>Отмена</button>
            <button type="button" className={typeof action === "object" && !profile
              ? "button primary" : "button danger"} disabled={busy || !!unavailable} onClick={apply}>
              {details.button}
            </button>
          </div>
        </> : profile ? <>
          <div className="premium-summary">
            {typeof action === "object" && <strong>{action.country.name}</strong>}
            <span>{profile.server}:{profile.port}</span>
          </div>
          <p>Сохраните профиль сейчас. Повторно скачать его нельзя. Ключ подписки в файл не попадёт.</p>
          <div className="premium-actions">
            <button type="button" className="button primary" disabled={busy}
              onClick={() => void run(async () => {
                if (await call<boolean>("save_premium_profile", { id: profile.id })) {
                  setProfile(null);
                  await finish();
                }
              })}><Download size={15} />Сохранить для другого устройства</button>
            <button type="button" className="button" disabled={busy}
              onClick={() => void run(async () => {
                accept(await call<Library>("import_premium_profile", { id: profile.id }));
                setProfile(null);
                await finish();
              })}><Laptop size={15} />Добавить на этот ПК</button>
            <button type="button" className="button" disabled={busy} onClick={cancel}>Отмена</button>
          </div>
        </> : showDevices ? (
          <Devices status={status} busy={busy} confirm={confirm} />
        ) : action === "dashboard" && <>
          <p>Выберите страну в кабинете и скачайте файл AmneziaWG. SBP предложит сохранить его или добавить на этот ПК.</p>
          <button type="button" className="button" disabled={busy} onClick={open}>
            <ExternalLink size={15} />Открыть кабинет
          </button>
        </>}
        {(issue || statusIssue) && <small className="subscription-issue" role="alert">
          <CircleAlert size={14} />{issue || problem(statusIssue)}
        </small>}
      </section>
    </div>
  );
}
