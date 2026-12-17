import { Channel, isTauri } from "@tauri-apps/api/core";
import { CircleAlert, Download, FileUp, Laptop, MonitorSmartphone, X } from "lucide-react";
import { useState } from "react";
import { call, demoEnabled, errorText, type Library } from "./api";
import { useDialogFocus } from "./useDialogFocus";
import "./premium.css";

type Preview = { id: string; server: string; port: number };
type DownloadResult = { Ok: Preview } | { Err: string };

export function PremiumDialog({ close, accept }: {
  close: () => void;
  accept: (library: Library) => void;
}) {
  const [profile, setProfile] = useState<Preview | null>(null);
  const [issue, setIssue] = useState("");
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const native = isTauri() && !demoEnabled;

  async function run(action: () => Promise<void>) {
    if (busy) return;
    setIssue("");
    setBusy(true);
    try {
      await action();
    } catch (e) {
      const problem = errorText(e);
      setIssue(problem === String(e) ? "Не удалось выполнить действие. Повторите попытку." : problem);
    } finally {
      setBusy(false);
    }
  }
  async function finish() {
    if (native) await call("close_premium");
    close();
  }
  const cancel = () => void run(finish);
  const dialog = useDialogFocus(true, cancel);
  const open = () => void run(async () => {
    setSaved(false);
    if (!native) throw new Error("premium_desktop_only");
    const events = new Channel<DownloadResult>((result) => {
      setSaved(false);
      if ("Ok" in result) {
        setProfile(result.Ok);
        setIssue("");
      } else {
        setIssue(errorText(result.Err));
      }
    });
    await call("open_premium", { events });
  });
  const pick = () => void run(async () => {
    if (!native) throw new Error("premium_desktop_only");
    const file = await call<Preview | null>("pick_premium_file");
    if (file) {
      setProfile(file);
      setSaved(false);
    }
  });

  return (
    <div className="modal-backdrop" onMouseDown={(e) => {
      if (e.target === e.currentTarget && !profile) cancel();
    }}>
      <section ref={dialog} className="modal premium-dialog ui-compact-form" role="dialog"
        aria-modal="true" aria-labelledby="premium-title" aria-busy={busy}>
        <header>
          <h2 id="premium-title"><MonitorSmartphone size={16} />Amnezia Premium</h2>
          <button type="button" className="icon-button" disabled={busy} onClick={cancel}
            aria-label="Закрыть Amnezia Premium"><X size={15} /></button>
        </header>
        {profile ? <>
          <div className="premium-device">
            <strong>AmneziaWG</strong><span>{profile.server}:{profile.port}</span>
          </div>
          <p>Выберите устройство для этого профиля. Ключ подписки в файл не попадёт.</p>
          <div className="premium-actions">
            <button type="button" className="button primary" disabled={busy}
              onClick={() => void run(async () => {
                const library = await call<Library>("import_premium_profile", { id: profile.id });
                accept(library);
                setProfile(null);
                await finish();
              })}><Laptop size={15} />Добавить на этот ПК</button>
            <button type="button" className="button" disabled={busy}
              onClick={() => void run(async () => {
                if (await call<boolean>("save_premium_profile", { id: profile.id })) {
                  setSaved(true);
                  setProfile(null);
                }
              })}><Download size={15} />Сохранить для другого устройства</button>
            <button type="button" className="button" disabled={busy}
              onClick={() => void run(async () => {
                await call("discard_premium_profile", { id: profile.id });
                setProfile(null);
              })}>Отмена</button>
          </div>
        </> : <>
          {saved && <p role="status">Файл сохранён. Передайте его только владельцу устройства.</p>}
          <p>Войдите на <strong>cp.amnezia.org</strong> по ключу подписки. В кабинете можно отключить устройство или скачать профиль AmneziaWG.</p>
          <div className="premium-actions">
            <button type="button" className="button primary" disabled={busy} onClick={open}>
              <MonitorSmartphone size={15} />
              Управлять устройствами
            </button>
            <button type="button" className="button" disabled={busy} onClick={pick}>
              <FileUp size={15} />Открыть файл .conf
            </button>
          </div>
        </>}
        {issue && <small className="subscription-issue" role="alert"><CircleAlert size={14} />{issue}</small>}
      </section>
    </div>
  );
}
