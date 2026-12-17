import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { call, errorText, type Library, type TestKind, type TestResult, type TestResults } from "./api";
import { connectionSections, protocolLabels } from "./connections";
import { useJournal } from "./journal";

type Context = {
  library: Library;
  result: (id: string, value: TestResult) => void;
  clearResult?: (id: string, kind: TestKind) => void;
};
type Progress = { done: number; total: number; name: string };
type Append = ReturnType<typeof useJournal>["append"];

// A subscription refresh can reuse the same id for a different endpoint.
// Neither cached results nor a late reply should follow the id across revisions.
export function useProfileResults(library: Library | null) {
  const [results, setResults] = useState<TestResults>({});
  const keys = useMemo(() => {
    const sources = new Map(library?.subscriptions.map(s => [s.id, [s.revision, s.active]]));
    return new Map(library?.profiles.map(p => [p.id, JSON.stringify([
      p.engine, p.protocol, p.server, p.port, p.transport, p.tls,
      p.source, p.source && sources.get(p.source), library.settings.test_url,
    ])]));
  }, [library]);
  const current = useRef(keys);
  useLayoutEffect(() => {
    const previous = current.current;
    current.current = keys;
    if (previous === keys) return;
    setResults(old => {
      const stale = Object.keys(old).filter(id => !keys.has(id) || keys.get(id) !== previous.get(id));
      if (!stale.length) return old;
      const next = { ...old };
      for (const id of stale) delete next[id];
      return next;
    });
  }, [keys]);
  const relevant = (id: string) => keys.has(id) && keys.get(id) === current.current.get(id);
  function result(id: string, value: TestResult) {
    if (relevant(id)) setResults(old => ({ ...old, [id]: { ...old[id], [value.kind]: value } }));
  }
  function clearResult(id: string, kind: TestKind) {
    if (relevant(id)) setResults(old => {
      if (!old[id]?.[kind]) return old;
      const kept = { ...old[id] };
      delete kept[kind];
      return { ...old, [id]: kept };
    });
  }
  return { results, result, clearResult };
}

function testLabels(library: Library) {
  const sections = connectionSections(library, library.profiles);
  const labels = protocolLabels(sections);
  const result = new Map<string, string>();
  sections.flatMap((s) => s.servers).forEach((server, index) => {
    for (const profile of server.profiles) {
      // Imported names can be addresses, credentials or entire share links.
      const label = profile.server_label?.trim();
      const name = label && label !== profile.server &&
        /^[\p{L}\d\p{Regional_Indicator} _()-]{1,48}$/u.test(label) &&
        !/[\w-]{20,}/.test(label) ? label : "Сервер " + (index + 1);
      const protocol = labels.get(profile.id) ?? "";
      result.set(profile.id, /^[A-Z0-9 -]{1,24}$/.test(protocol) ? name + " (" + protocol + ")" : name);
    }
  });
  return result;
}

const skipReasons = new Set(["profile_test_in_use", "profile_not_found", "subscription_expired"]);
const interrupted = new Set(["test_cancelled", "profile_test_busy", "settings_loading", "state_unavailable"]);

// Keep a single native probe in flight. Skipping one unavailable profile
// must not strand all the other servers in a subscription.
export async function runProfileTests(
  p: Context,
  ids: string[],
  kind: TestKind,
  append: Append,
  cancelled: { current: boolean },
  progress: (value: Progress) => void,
  background = false,
) {
  const labels = testLabels(p.library);
  const test = { tcp: "TCP", speed: "Скорость", delay: "HTTPS" }[kind];
  let success = 0, skipped = 0, failed = 0;
  for (const [i, id] of ids.entries()) {
    if (cancelled.current) return;
    const name = labels.get(id) ?? "Профиль";
    progress({ done: i, total: ids.length, name });
    let result: TestResult;
    try {
      result = await call<TestResult>("test_profile", background ? { id, kind, background } : { id, kind });
    } catch (error) {
      const code = error instanceof Error ? error.message : String(error);
      // Never retain an arbitrary exception from a native engine in the UI.
      const known = skipReasons.has(code) || interrupted.has(code) || errorText(code) !== code;
      result = {
        kind, ok: false, error: known ? code : null, tested_at: Math.floor(Date.now() / 1000),
        latency_ms: null, mbps: null, bytes: 0,
      };
    }
    if (cancelled.current) return;
    if (!result.ok) {
      const code = result.error ?? "";
      if (interrupted.has(code)) {
        if (!background) append(errorText(code), "warn");
        return;
      }
      const skip = skipReasons.has(code);
      const message = code === "profile_test_in_use" ? "Профиль занят, проверка пропущена" : errorText(code);
      const reason = message !== code ? message : skip ? "Профиль используется" : "Проверка не удалась";
      append([test, name, reason].join("  "), skip ? "warn" : "error");
      if (skip) {
        skipped++;
        p.clearResult?.(id, kind);
        continue;
      }
      failed++;
    } else {
      success++;
      if (!background && kind === "delay") {
        append([test, name, result.latency_ms == null ? "Успешно" : result.latency_ms + " мс"].join("  "), "info");
      }
    }
    p.result(id, background ? { ...result, automatic: true } : result);
  }
  if (background || (kind === "delay" && ids.length > 1)) {
    const operation = background ? "Автопроверка HTTPS" : "Проверка HTTPS";
    const summary = [operation + " завершена", "успешно " + success + " из " + ids.length];
    if (failed) summary.push("ошибок " + failed);
    if (skipped) summary.push("пропущено " + skipped);
    append(summary.join(", "), failed || skipped ? "warn" : "info");
  }
}

type Batch = {
  background: boolean;
  cancelled: { current: boolean };
  finished: Promise<void>;
  stopping?: Promise<void>;
};

export function useProfileChecks(options: Context & { busy: boolean; connecting: boolean }) {
  const journal = useJournal();
  const latest = useRef(options);
  const active = useRef<Batch | null>(null);
  const [progress, setProgress] = useState<(Progress & { background: boolean }) | null>(null);
  const minutes = options.library.settings.advanced?.network?.auto_check_minutes ?? 0;
  const enabled = minutes > 0 && options.library.profiles.length > 0;
  useLayoutEffect(() => { latest.current = options; });

  function stop() {
    const batch = active.current;
    if (!batch || batch.cancelled.current) return;
    batch.cancelled.current = true;
    batch.stopping = call<void>("cancel_profile_tests").catch(journal.error);
  }
  function run(ids: string[], kind: TestKind, background: boolean) {
    const batch: Batch = { background, cancelled: { current: false }, finished: Promise.resolve() };
    active.current = batch;
    batch.finished = runProfileTests(latest.current, ids, kind, journal.append, batch.cancelled,
      value => setProgress({ ...value, background }), background)
      .catch(journal.error)
      .finally(() => {
        if (active.current !== batch) return;
        active.current = null;
        setProgress(null);
      });
    return batch.finished;
  }
  async function start(ids: string[], kind: TestKind) {
    // User actions take precedence, but wait for the single native slot.
    const previous = active.current;
    if (previous?.background) {
      stop();
      await Promise.all([previous.finished, previous.stopping]);
    }
    if (active.current || latest.current.busy || latest.current.connecting) return;
    await run(ids, kind, false);
  }

  useEffect(() => () => {
    stop();
    active.current = null;
  }, []);
  useEffect(() => {
    if (options.connecting && active.current?.background) stop();
  }, [options.connecting]);
  // The library is polled every few seconds. Schedule by the saved interval,
  // never by object identity, and wait a full interval after each sweep.
  useEffect(() => {
    if (!enabled) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    const check = async () => {
      const { library, busy, connecting } = latest.current;
      if (busy || connecting || active.current) {
        timer = setTimeout(check, 5000);
        return;
      }
      await run(library.profiles.map(profile => profile.id), "delay", true);
      if (!disposed) timer = setTimeout(check, minutes * 60_000);
    };
    timer = setTimeout(check, 1500);
    return () => {
      disposed = true;
      clearTimeout(timer);
      if (active.current?.background) stop();
    };
  }, [minutes, enabled]);
  return { progress, manual: !!progress && !progress.background, start, stop };
}
