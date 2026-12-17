import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { readLatencyCache, writeLatencyCache, type MeasurementKeys } from "./latencyCache";
import { Channel } from "@tauri-apps/api/core";
import { formatMbps } from "./trafficSize";
import { call, demoEnabled, errorText, type Library, type TestKind, type TestResult, type TestResults } from "./api";
import { connectionSections, protocolLabels } from "./connections";
import { useJournal } from "./journal";
import { locationKey, pendingLocation, premiumPreparationErrors, premiumTarget, type PremiumActions } from "./premiumCatalog";

type Context = {
  library: Library;
  premium?: PremiumActions;
  result: (id: string, value: TestResult) => void;
  clearResult?: (id: string, kind: TestKind) => void;
};
type Progress = { done: number; total: number; name: string };
type Append = ReturnType<typeof useJournal>["append"];

// A subscription refresh can reuse the same id for a different endpoint.
// Neither cached results nor a late reply should follow the id across revisions.
export function useProfileResults(library: Library | null, locations: PremiumActions["locations"], cacheId?: string) {
  const [results, setResults] = useState<TestResults>({});
  // The installed profile keeps one ID across Premium countries. Store its
  // result with the country that was actually measured, even during a switch.
  const aliases = useMemo(() => new Map(Array.from(locations,
    ([id, country]) => [id, locationKey(premiumTarget(country))])), [locations]);
  const keys = useMemo(() => {
    // External feeds bump revision on every refresh. Their profile IDs
    // already contain a digest of the connection parameters.
    const sources = new Map(library?.subscriptions.map(s => [s.id, [s.kind === "external" ? null : s.revision, s.active]]));
    const fingerprints = (identity: unknown[]): MeasurementKeys => ({
      delay: JSON.stringify([...identity, library?.settings.test_url]),
      speed: JSON.stringify([...identity, library?.settings.speed_test_url]),
    });
    const map = new Map(library?.profiles.filter(p => !aliases.has(p.id)).map(p => [p.id, fingerprints([
      p.id, p.engine, p.protocol, p.server, p.port, p.transport, p.tls,
      p.source, p.source && sources.get(p.source),
    ])]));
    for (const key of aliases.values()) map.set(key, fingerprints([key, cacheId]));
    return map;
  }, [library, aliases, cacheId]);
  const current = useRef(new Map<string, MeasurementKeys>());
  useLayoutEffect(() => {
    const previous = current.current;
    if (previous.size === keys.size && [...keys].every(([id, key]) => {
      const old = previous.get(id);
      return old?.delay === key.delay && old.speed === key.speed;
    })) return;
    current.current = keys;
    const restored = readLatencyCache(keys);
    setResults(old => {
      const next = { ...restored };
      for (const id of Object.keys(old)) {
        const from = previous.get(id), to = keys.get(id);
        if (!from || !to) continue;
        for (const value of Object.values(old[id])) {
          if (!value) continue;
          const scope = value.kind === "speed" ? "speed" : "delay";
          if (from[scope] === to[scope]) {
            (next[id] ??= {})[value.kind] = value;
          }
        }
      }
      return next;
    });
  }, [keys]);
  function relevant(id: string, kind: TestKind) {
    const from = keys.get(id), to = current.current.get(id);
    const scope = kind === "speed" ? "speed" : "delay";
    return from && to && from[scope] === to[scope];
  }
  function result(id: string, value: TestResult) {
    id = aliases.get(id) ?? id;
    if (!relevant(id, value.kind)) return;
    if (value.kind !== "tcp") {
      writeLatencyCache(keys, { [id]: { [value.kind]: value } });
    }
    setResults(old => ({ ...old, [id]: { ...old[id], [value.kind]: value } }));
  }
  function clearResult(id: string, kind: TestKind) {
    id = aliases.get(id) ?? id;
    if (!relevant(id, kind)) return;
    if (kind !== "tcp") writeLatencyCache(keys, { [id]: { [kind]: undefined } });
    setResults(old => {
      if (!old[id]?.[kind]) return old;
      const kept = { ...old[id] };
      delete kept[kind];
      return { ...old, [id]: kept };
    });
  }
  const displayed = useMemo(() => {
    const view = { ...results };
    for (const [id, key] of aliases) {
      if (id === key) continue;
      delete view[key];
      if (results[key]) view[id] = results[key];
    }
    return view;
  }, [aliases, results]);
  return { results: displayed, result, clearResult };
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

const unmeasured = new Set(["profile_test_in_use", "test_route_unverified", ...premiumPreparationErrors.keys()]);
const skipReasons = new Set([...unmeasured, "profile_not_found", "subscription_expired"]);
const interrupted = new Set(["test_cancelled", "profile_test_busy", "settings_loading", "state_unavailable"]);
type CountryEvent = { code: string; result?: TestResult };

// Windows and Android schedule independent HTTPS checks in the native runtime.
// Downloads and Premium country switches remain sequential.
export async function runProfileTests(
  p: Context,
  ids: string[],
  kind: TestKind,
  append: Append,
  cancelled: { current: boolean },
  progress: (value: Progress) => void,
  background = false,
) {
  const countries = new Map<string, { id: string; name: string }>();
  if (background && kind !== "delay") return;
  const ordinary = [...new Set(ids)].filter(id => {
    const country = p.premium?.locations.get(id);
    if (!country) return !pendingLocation(id);
    if (!background && kind !== "tcp") {
      const label = /^[\p{L}\d _()-]{1,60}$/u.test(country.name) ? country.name : country.code;
      countries.set(premiumTarget(country), {
        id, name: "Amnezia Premium (" + label + ") " + country.protocol.toUpperCase(),
      });
    }
    return false;
  });
  const total = ordinary.length + countries.size;
  if (!total) return;
  const labels = testLabels(p.library);
  const test = { tcp: "TCP", speed: "Скорость", delay: "HTTPS" }[kind];
  const operation = background ? "Автопроверка HTTPS" : kind === "speed" ? "Проверка скорости" : "Проверка " + test;
  let success = 0, skipped = 0, failed = 0;
  function record(id: string, name: string, result: TestResult) {
    if (!result.ok) {
      const code = result.error ?? "";
      if (interrupted.has(code)) {
        if (!background) append(errorText(code), "warn");
        return false;
      }
      const skip = skipReasons.has(code);
      const problem = premiumPreparationErrors.get(code);
      const message = problem ? "Проверка пропущена. " + problem
        : code === "profile_test_in_use" ? "Профиль занят, проверка пропущена" : errorText(code);
      const reason = message !== code ? message : skip ? "Профиль используется" : "Проверка не удалась";
      append([test, name, reason].join("  "), skip ? "warn" : "error");
      if (skip) {
        skipped++;
        // Failures before a measurement must not overwrite earlier results.
        if (!unmeasured.has(code)) p.clearResult?.(id, kind);
        return true;
      }
      failed++;
    } else {
      success++;
      if (!background && (kind === "delay" || kind === "speed")) {
        const value = kind === "speed" && result.mbps != null ? formatMbps(result.mbps)
          : result.latency_ms == null ? "Успешно" : result.latency_ms + " мс";
        append([test, name, value].join("  "), "info");
      }
    }
    p.result(id, background ? { ...result, automatic: true } : result);
    return true;
  }
  const nativeBatch = !demoEnabled && typeof navigator !== "undefined" && /Windows|Android/i.test(navigator.userAgent);
  if (kind === "delay" && nativeBatch && ordinary.length > 1) {
    if (cancelled.current) return;
    const remaining = new Set(ordinary);
    let stopped = false;
    const events = new Channel<{ id: string; result: TestResult }>(({ id, result }) => {
      if (stopped || cancelled.current || result?.kind !== kind || !remaining.delete(id)) return;
      stopped = !record(id, labels.get(id) ?? "Профиль", result);
      if (!stopped && remaining.size) progress({ done: ordinary.length - remaining.size, total, name: operation });
    });
    progress({ done: 0, total, name: operation });
    try {
      await call<void>("test_https_batch", { profiles: ordinary, background, events });
    } catch (error) {
      const code = error instanceof Error ? error.message : String(error);
      if (cancelled.current) stopped = true;
      else if (interrupted.has(code)) {
        if (!background && !stopped) append(errorText(code), "warn");
        stopped = true;
      } else {
        const message = errorText(code);
        append(message === code ? "Не удалось выполнить проверку HTTPS." : message, "error");
        stopped = true;
      }
    } finally {
      events.onmessage = () => {};
    }
    if (cancelled.current || stopped || remaining.size) {
      if (!background && (cancelled.current || !stopped)) {
        const reason = cancelled.current ? " остановлена" : " прервана";
        append(operation + reason + ", завершено " + (ordinary.length - remaining.size) + " из " + total, "warn");
      }
      return;
    }
  } else {
    for (const [i, id] of ordinary.entries()) {
      if (cancelled.current) return;
      const name = labels.get(id) ?? "Профиль";
      progress({ done: i, total, name });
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
      if (cancelled.current || !record(id, name, result)) return;
    }
  }
  if (countries.size && p.premium && !cancelled.current) {
    const codes = [...countries.keys()];
    let stopped = false;
    progress({ done: ordinary.length, total, name: countries.get(codes[0])!.name });
    const events = new Channel<CountryEvent>(({ code, result }) => {
      const item = countries.get(code);
      if (!item || stopped || cancelled.current) return;
      if (!result) {
        progress({ done: total - countries.size, total, name: item.name });
        return;
      }
      countries.delete(code);
      stopped = !record(item.id, item.name, result);
    });
    try {
      await call<void>("premium_test_countries", { codes, kind, events });
    } catch (error) {
      const code = error instanceof Error ? error.message : String(error);
      if (code !== "test_cancelled" || !cancelled.current) throw error;
    } finally {
      void p.premium.reload();
    }
    if (cancelled.current) {
      append(operation + " остановлена, завершено " + (total - countries.size) + " из " + total, "warn");
      return;
    }
    if (stopped) return;
    if (countries.size) {
      append(operation + " прервана, завершено " + (total - countries.size) + " из " + total, "warn");
      return;
    }
  }
  if (background || ((kind === "delay" || kind === "speed") && total > 1)) {
    const summary = [operation + " завершена", "успешно " + success + " из " + total];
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
  const [progress, setProgress] = useState<(Progress & { background: boolean; ids: string[] }) | null>(null);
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
      value => setProgress({ ...value, background, ids }), background)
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
