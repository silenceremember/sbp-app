import { useEffect, useRef, useState } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { call, demoEnabled } from "./api";
import { useJournal } from "./journal";

// Keep links in the native queue while another dialog is open. The event is
// only a signal, and the URL never goes into localStorage, the journal or DOM events.
export function useSubscriptionLink(ready: boolean, blocked: boolean, show: (url: string) => void) {
  const [wake, setWake] = useState(0);
  const [pending, setPending] = useState<string | null>(null);
  const receiving = useRef(false);
  const journal = useJournal();
  useEffect(() => {
    if (!ready || !isTauri() || demoEnabled || !/Windows/i.test(navigator.userAgent)) return;
    let active = true;
    const notify = () => { if (active) setWake((n) => n + 1); };
    const listener = listen("subscription-link-pending", notify);
    void listener.then(notify, () => {
      if (active) journal.error("Не удалось включить открытие ссылок. Вставьте ссылку в «Профили».");
      notify();
    });
    return () => {
      active = false;
      void listener.then((stop) => stop(), () => {});
    };
  }, [ready, journal]);
  useEffect(() => {
    if (!wake || blocked || !ready || pending || receiving.current) return;
    receiving.current = true;
    void call<string | null>("take_subscription_link")
      .then(setPending, () => journal.error("Не удалось открыть ссылку. Вставьте её в «Профили»."))
      .finally(() => { receiving.current = false; });
  }, [wake, blocked, ready, pending, journal]);
  useEffect(() => {
    if (!pending || blocked || !ready) return;
    show(pending);
    setPending(null);
  }, [pending, blocked, ready, show]);
}
