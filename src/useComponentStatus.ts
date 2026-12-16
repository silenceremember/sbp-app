import { useEffect, useState } from "react";
import { call } from "./api";
import { useJournal } from "./journal";

// The footer and settings share one snapshot per component. Suspend polling
// while a command runs so that a late response cannot undo its result.
export function useComponentStatus<
  T extends { enabled?: boolean; running: boolean; updating?: boolean },
>(
  command: "zapret_status",
  enabled: boolean,
  viewing: boolean,
  pending: boolean,
) {
  const [status, setStatus] = useState<T | null>();
  const journal = useJournal();
  useEffect(() => {
    if (!enabled || pending) return;
    let active = true;
    let checking = false;
    let timer: number;
    async function refresh() {
      if (checking || !active) return;
      window.clearTimeout(timer);
      if (document.hidden) return;
      checking = true;
      let delay = 45000;
      try {
        const next = await call<T>(command);
        if (!active) return;
        if (next.enabled || next.running || next.updating)
          delay = 8000;
        setStatus(next);
        journal.watch(command, null);
      } catch {
        if (!active) return;
        setStatus(null);
        if (viewing)
          journal.watch(
            command,
            "Не удалось проверить состояние Zapret",
          );
      } finally {
        checking = false;
        if (active && !document.hidden)
          timer = window.setTimeout(
            refresh,
            viewing ? 5000 : delay,
          );
      }
    }
    void refresh();
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      active = false;
      window.clearTimeout(timer);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [command, enabled, journal, pending, viewing]);
  return [status, setStatus] as const;
}
