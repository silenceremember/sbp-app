import { Channel, isTauri } from "@tauri-apps/api/core";
import {
  Check, CircleAlert, CircleCheck, Download, ExternalLink, FileKey, FileUp, Globe,
  KeyRound, Laptop, ListFilter, LoaderCircle, MonitorSmartphone, Power, RefreshCw, Unplug, X,
} from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { call, demoEnabled, errorText, type Library } from "./api";
import { focusSearchField } from "./focusSearchField";
import { useDialogFocus } from "./useDialogFocus";
import "./premium.css";

type Preview = { id: string; server: string; port: number };
type DownloadResult = { Ok: Preview } | { Err: string };
type Country = { code: string; name: string; protocols: string[]; has_file: boolean };
type Device = { id: string; name: string; location: string; last_seen: string; current: boolean; file: boolean };
type Status = {
  saved: boolean;
  native: boolean;
  countries: Country[];
  devices: Device[];
  active?: number;
  limit?: number;
  expires?: string;
  issue?: string;
};
type Confirmation = "forget" | "discard" | { country: Country } | { device: Device };
type Selection = { code: string; devices: boolean; query: string };
const initialSelection = { code: "", devices: false, query: "" };

function isFull(status: Status) {
  return status.limit != null && (status.active ?? status.devices.length) >= status.limit;
}

const regions = ["ru", "en"].map(lang => new Intl.DisplayNames(lang, { type: "region" }));
const normalize = (text: string) => text.trim().toLowerCase().replaceAll("ё", "е");

function matches(country: Country, query: string) {
  if (!query) return true;
  const code = country.code.toUpperCase();
  return normalize(country.name).includes(query) || normalize(code).includes(query) ||
    (/^[A-Z]{2}$/.test(code) && regions.some(r => normalize(r.of(code) ?? "").includes(query)));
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

function supportsAwg(country: Country) {
  return !country.protocols.length || country.protocols.some(p => p.toLowerCase() === "awg");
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

function KeyForm({ busy, add }: { busy: boolean; add: (key: string) => void }) {
  const field = useRef<HTMLInputElement>(null);
  const [filled, setFilled] = useState(false);
  useEffect(() => {
    const input = field.current!;
    input.focus();
    return () => { input.value = ""; };
  }, []);
  return (
    <form className="premium-key" autoComplete="off" onSubmit={event => {
      event.preventDefault();
      const input = field.current!;
      if (busy || !input.value.trim()) return;
      add(input.value.trim());
      input.value = "";
      setFilled(false);
    }}>
      <label htmlFor="premium-key">Ключ подписки</label>
      <div className="premium-actions">
        <input ref={field} id="premium-key" type="password" autoComplete="off"
          autoCapitalize="none" spellCheck={false} required disabled={busy}
          placeholder="Вставьте ключ Amnezia Premium"
          onChange={event => setFilled(!!event.currentTarget.value.trim())} />
        <button type="submit" className="button primary" disabled={!filled || busy}>
          <KeyRound size={14} />Добавить ключ
        </button>
      </div>
      <p>Ключ сохранится на этом ПК под защитой Windows.</p>
    </form>
  );
}

function Countries({ status, busy, prepare, confirm, selection, select }: {
  status: Status;
  busy: boolean;
  prepare: (code: string) => void;
  confirm: (action: Confirmation) => void;
  selection: Selection;
  select: (selection: Selection) => void;
}) {
  const { countries, native } = status;
  const { code, query } = selection;
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const filter = normalize(query);
  const visible = countries.filter(country => matches(country, filter));
  const selected = visible.find(c => c.code === code && supportsAwg(c)) ??
    (native && !code && !filter ? visible.find(supportsAwg) : undefined);
  const search = countries.length > 6 || !!query;
  const changeQuery = (text: string) => select({ ...selection, query: text });
  const clear = () => {
    changeQuery("");
    input.current?.focus();
  };
  useLayoutEffect(() => {
    const viewport = list.current;
    if (!viewport) return;
    if (!selected) viewport.scrollTop = 0;
    else viewport.querySelector("input:checked")?.closest("li")?.scrollIntoView({ block: "nearest" });
  }, [selected, filter]);

  return <>
    {search && <div className="premium-search" onMouseDown={focusSearchField}>
      <ListFilter size={15} aria-hidden="true" />
      <input ref={input} type="search" value={query} disabled={busy} autoComplete="off"
        placeholder="Найти страну по названию или коду" aria-label="Поиск стран"
        onChange={event => changeQuery(event.currentTarget.value)}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing) return;
          if (query && event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            clear();
          } else if (event.key === "ArrowDown" || event.key === "Enter") {
            event.preventDefault();
            const radio = list.current?.querySelector<HTMLInputElement>("input:checked") ??
              list.current?.querySelector<HTMLInputElement>("input:enabled");
            if (event.key === "Enter") radio?.click();
            radio?.focus();
          }
        }} />
      {query && <button type="button" className="icon-button" disabled={busy}
        aria-label="Очистить поиск стран" onClick={clear}><X size={14} /></button>}
    </div>}
    {countries.length ? <ul ref={list} className={search ? "premium-list premium-results" : "premium-list"}
      aria-label={native ? "Выберите страну" : "Страны из ключа"}>
      {!visible.length && <li className="premium-empty">Страны не найдены</li>}
      {visible.map(country => (
        <li key={country.code}>
          <label className="premium-row">
            <input type="radio" name="premium-country" value={country.code} aria-label={country.name}
              checked={country === selected} disabled={busy || !supportsAwg(country)}
              onChange={() => select({ ...selection, code: country.code })} />
            <span className="premium-code">{country.code.toUpperCase()}</span>
            <span className="premium-name">{country.name}</span>
            {country.has_file && <FileKey size={14} aria-label="Файл выпущен" />}
            <span className="premium-protocols">{country.protocols.map(p =>
              p.toLowerCase() === "awg" ? "AmneziaWG" : p).join(", ")}</span>
            <Check className="premium-check" size={14} aria-hidden="true" />
          </label>
        </li>
      ))}
    </ul> : <p>{native
      ? "Список стран пуст. Обновите данные."
      : "В ключе нет списка стран. Все локации доступны в кабинете."}</p>}
    {native ? <>
      {visible.length > 0 && !visible.some(supportsAwg) && <p>Для подключения нужен AmneziaWG.</p>}
      <div className="premium-actions">
        <button type="button" className="button primary" disabled={busy || !selected}
          onClick={() => selected && prepare(selected.code)}>
          <Power size={14} />Подключиться
        </button>
        <button type="button" className="button" disabled={busy || !selected || selected.has_file || isFull(status)}
          onClick={() => selected && confirm({ country: selected })}>
          <FileKey size={14} />Для другого устройства
        </button>
      </div>
      {selected && (selected.has_file || isFull(status)) && (
        <div className="premium-availability">
          <span>{selected.has_file ? "Для этой страны файл уже выпущен." : "Все места в подписке заняты."}</span>
          <button type="button" className="button quiet" disabled={busy}
            onClick={() => select({ ...selection, devices: true })}>К устройствам</button>
        </div>
      )}
    </> : (
      <div className="premium-guidance">
        <p><strong>Для подключения нужен профиль из кабинета.</strong> В разделе «Файлы конфигурации» выберите {selected ? <strong>«{selected.name}»</strong> : "страну"} и скачайте профиль AmneziaWG. Каждый новый файл занимает одно место в подписке.</p>
        <p>Устройства можно отключить в разделе «Активные устройства».</p>
      </div>
    )}
  </>;
}

function Subscription({ status, busy, confirm, prepare, selection, select, refresh }: {
  status: Status;
  busy: boolean;
  confirm: (action: Confirmation) => void;
  prepare: (code: string) => void;
  selection: Selection;
  select: (selection: Selection) => void;
  refresh: () => void;
}) {
  const { devices } = selection;
  const count = status.active ?? status.devices.length;
  const summary = (
    <div className="premium-summary">
      <span><KeyRound size={14} />{status.expires ? `Подписка до ${dateLabel(status.expires)}` : "Ключ сохранён"}</span>
      <button type="button" className="button" disabled={busy}
        onClick={() => confirm("forget")}>Забыть ключ</button>
    </div>
  );
  if (!status.native && status.issue !== "premium_gateway_not_configured") {
    return <>
      {summary}
      <button type="button" className="button primary" disabled={busy} onClick={refresh}>
        <RefreshCw size={14} />Повторить запрос
      </button>
    </>;
  }
  return <>
    {summary}
    {status.native ? (
      <div className="premium-sections" role="group" aria-label="Раздел подписки">
        <button type="button" className="button" disabled={busy}
          aria-pressed={!devices} onClick={() => select({ ...selection, devices: false })}>
          <Globe size={14} />Страны <span>{status.countries.length}</span>
        </button>
        <button type="button" className="button" disabled={busy}
          aria-pressed={devices} onClick={() => select({ ...selection, devices: true })}>
          <MonitorSmartphone size={14} />Устройства <span>{count}{status.limit != null && ` из ${status.limit}`}</span>
        </button>
      </div>
    ) : status.countries.length > 0 && <strong className="premium-caption"><Globe size={14} />Страны из ключа</strong>}
    {status.native && devices ? (
      status.devices.length ? (
        <ul className="premium-list premium-devices" aria-label="Активные устройства">
          {status.devices.map((device, index) => {
            const name = deviceName(device, index, status.devices);
            return (
              <li key={device.id} className="premium-row">
                {device.file ? <FileKey size={15} /> : device.current ? <Laptop size={15} /> : <MonitorSmartphone size={15} />}
                <div className="premium-name">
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
      ) : <p>В списке нет устройств для отключения.</p>
    ) : (
      <Countries status={status} busy={busy} prepare={prepare} confirm={confirm}
        selection={selection} select={select} />
    )}
    {status.native && devices && count > status.devices.length &&
      <p>Amnezia вернула неполный список подключений. Обновите данные.</p>}
  </>;
}

function confirmationDetails(action: Confirmation, status: Status | null) {
  if (action === "forget") return {
    title: "Забыть ключ на этом ПК?",
    body: <p>SBP удалит сохранённый ключ. Подписка, устройства и добавленные профили останутся.</p>,
    button: "Удалить ключ",
  };
  if (action === "discard") return {
    title: "Закрыть без сохранения?",
    body: <p>Файл продолжит занимать место в подписке. Повторно скачать его нельзя. Для замены отзовите файл в разделе «Устройства».</p>,
    button: "Закрыть без сохранения",
  };
  if ("country" in action) return {
    title: `Выпустить файл для страны «${action.country.name}»?`,
    body: <>
      <p>Файл займёт одно место в подписке.
        {status?.limit != null && ` Сейчас занято ${status.active ?? status.devices.length} из ${status.limit}.`}</p>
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

export function PremiumDialog({ close, accept, initialKey, clearInitialKey, connect }: {
  close: () => void;
  accept: (library: Library) => void;
  initialKey?: string;
  clearInitialKey: () => void;
  connect: (profileId: string) => void;
}) {
  const [status, setStatus] = useState<Status | null>(null);
  const [profile, setProfile] = useState<(Preview & { issued?: string }) | null>(null);
  const [selection, setSelection] = useState<Selection>(initialSelection);
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const [issue, setIssue] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(true);
  const started = useRef(false);
  const running = useRef(false);
  const desktop = isTauri() && !demoEnabled;

  async function run(action: () => Promise<void>) {
    if (running.current) return;
    running.current = true;
    setIssue("");
    setNotice("");
    setBusy(true);
    try {
      await action();
    } catch (e) {
      setIssue(problem(e));
    } finally {
      running.current = false;
      setBusy(false);
    }
  }

  function add(key: string) {
    const imported = !!initialKey;
    void run(async () => {
      if (!desktop) throw new Error("premium_desktop_only");
      const request = call<Status>("premium_add", { key });
      clearInitialKey();
      try {
        setStatus(await request);
      } catch (error) {
        // A rejected replacement must not hide an existing subscription.
        if (imported) setStatus(await call<Status>("premium_status").catch(() => null));
        throw error;
      }
    });
  }

  useEffect(() => {
    // StrictMode replays the mount effect. Never register the same key twice.
    if (started.current) return;
    started.current = true;
    if (desktop && initialKey) add(initialKey);
    else {
      clearInitialKey();
      void run(async () => {
        if (desktop) setStatus(await call<Status>("premium_status"));
      });
    }
  }, []);

  async function finish() {
    if (desktop) await call("close_premium");
    close();
  }
  const cancel = () => {
    if (running.current) return;
    if (confirmation) {
      setConfirmation(null);
      setIssue("");
    } else if (profile?.issued) {
      setIssue("");
      setConfirmation("discard");
    } else void run(finish);
  };
  const dialog = useDialogFocus(true, cancel);
  const open = () => void run(async () => {
    if (!desktop) throw new Error("premium_desktop_only");
    const events = new Channel<DownloadResult>((result) => {
      setNotice("");
      if ("Ok" in result) {
        setConfirmation(null);
        setProfile(result.Ok);
        setIssue("");
      } else setIssue(problem(result.Err));
    });
    await call("open_premium", { events, useSaved: !!status?.saved });
  });
  const pick = () => void run(async () => {
    if (!desktop) throw new Error("premium_desktop_only");
    const file = await call<Preview | null>("pick_premium_file");
    if (file) setProfile(file);
  });
  const refresh = () => void run(async () => {
    setStatus(await call<Status>("premium_refresh"));
  });
  const prepare = (code: string) => void run(async () => {
    if (!status?.native || !status.saved) return;
    const library = await call<Library>("premium_prepare", { code });
    const id = library.selected;
    if (!id || !library.profiles.some(p => p.id === id)) throw new Error("premium_profile_expired");
    accept(library);
    await finish();
    connect(id);
  });
  const confirm = (action: Confirmation) => {
    setIssue("");
    setNotice("");
    setConfirmation(action);
  };
  async function discard() {
    if (!profile) return;
    await call("discard_premium_profile", { id: profile.id });
    setProfile(null);
  }
  const apply = () => void run(async () => {
    if (!confirmation) return;
    if (confirmation === "forget") {
      setStatus(await call<Status>("premium_forget"));
      setSelection(initialSelection);
      setNotice("Ключ удалён с этого ПК.");
    } else if (confirmation === "discard") {
      await discard();
      setSelection({ ...selection, devices: true });
    } else if ("country" in confirmation) {
      const { country } = confirmation;
      if (!status?.native || isFull(status) || country.has_file) throw new Error("premium_changed");
      setConfirmation(null);
      const preview = await call<Preview>("premium_issue_file", { code: country.code });
      setProfile({ ...preview, issued: country.name });
      // The provider already issued the file. A failed status read must
      // never lead to a second request or make the pending file disappear.
      setStatus({ ...status, countries: status.countries.map(item =>
        item.code === country.code ? { ...item, has_file: true } : item) });
      setStatus(await call<Status>("premium_status"));
    } else {
      const { device } = confirmation;
      setConfirmation(null);
      setStatus(await call<Status>("premium_revoke", { id: device.id }));
      setNotice(device.file
        ? "Запрос на отзыв файла отправлен."
        : `Запрос на отключение устройства «${device.name}» отправлен.`);
    }
    setConfirmation(null);
  });

  const details = confirmation && confirmationDetails(confirmation, status);
  const save = profile && (
    <button type="button" className={profile.issued ? "button primary" : "button"} disabled={busy}
      onClick={() => void run(async () => {
        if (await call<boolean>("save_premium_profile", { id: profile.id })) {
          setNotice("Файл сохранён. Передайте его только владельцу устройства.");
          setProfile(null);
        }
      })}><Download size={15} />Сохранить для другого устройства</button>
  );
  const dashboard = !profile && !confirmation;
  const statusIssue = dashboard && status?.issue && status.issue !== "premium_gateway_not_configured"
    ? problem(status.issue) : "";
  return (
    <div className="modal-backdrop" onMouseDown={(e) => {
      if (e.target === e.currentTarget && !profile) cancel();
    }}>
      <section ref={dialog} className="modal premium-dialog ui-compact-form" role="dialog"
        aria-modal="true" aria-labelledby="premium-title" aria-busy={busy}>
        <header>
          <h2 id="premium-title"><MonitorSmartphone size={16} />Amnezia Premium</h2>
          {busy && <LoaderCircle aria-label="Подождите" size={14} className="spin" />}
          {dashboard && status?.saved && status.native && (
            <button type="button" className="icon-button" disabled={busy}
              aria-label="Обновить данные" onClick={refresh}><RefreshCw size={14} /></button>
          )}
          <button type="button" className="icon-button" disabled={busy} onClick={cancel}
            aria-label="Закрыть Amnezia Premium"><X size={15} /></button>
        </header>
        {notice && <p className="premium-notice" role="status"><CircleCheck size={14} />{notice}</p>}
        {details ? <>
          <strong>{details.title}</strong>
          {details.body}
          <div className="premium-actions">
            <button type="button" className="button" autoFocus disabled={busy} onClick={cancel}>Отмена</button>
            <button type="button" className={confirmation && typeof confirmation === "object" && "country" in confirmation
              ? "button primary" : "button danger"} disabled={busy} onClick={apply}>
              {details.button}
            </button>
          </div>
        </> : profile ? <>
          <div className="premium-summary">
            <strong>{profile.issued ?? "AmneziaWG"}</strong><span>{profile.server}:{profile.port}</span>
          </div>
          <p>{profile.issued
            ? "Файл выпущен. Сохраните его сейчас, повторное скачивание недоступно."
            : "Выберите устройство для этого профиля."} Ключ подписки в файл не попадёт.</p>
          <div className="premium-actions">
            {profile.issued && save}
            <button type="button" className={profile.issued ? "button" : "button primary"} disabled={busy}
              onClick={() => void run(async () => {
                const library = await call<Library>("import_premium_profile", { id: profile.id });
                accept(library);
                setProfile(null);
                await finish();
              })}><Laptop size={15} />Добавить на этот ПК</button>
            {!profile.issued && save}
            <button type="button" className="button" disabled={busy}
              onClick={profile.issued ? cancel : () => void run(discard)}>Отмена</button>
          </div>
        </> : !status && busy ? <p>Проверяем подписку…</p> : <>
          {status?.saved ? (
            <Subscription status={status} busy={busy} confirm={confirm} prepare={prepare} refresh={refresh}
              selection={selection} select={value => {
                setSelection(value);
                setNotice("");
                setIssue("");
              }} />
          ) : <KeyForm busy={busy} add={add} />}
          <div className="premium-actions premium-alternatives">
            <button type="button" className="button quiet"
              disabled={busy} onClick={open}>
              <ExternalLink size={15} />Открыть кабинет
            </button>
            <button type="button" className="button quiet" disabled={busy} onClick={pick}>
              <FileUp size={15} />Открыть файл .conf
            </button>
          </div>
        </>}
        {(issue || statusIssue) && <small className="subscription-issue" role="alert">
          <CircleAlert size={14} />{issue || statusIssue}
        </small>}
      </section>
    </div>
  );
}
