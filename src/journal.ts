import { createContext, useContext } from "react";
import { errorText } from "./api";

type Level = "info" | "warn" | "error";
export type Entry = {
  id: number;
  time: string;
  text: string;
  route?: TrafficEvent["route"];
  traffic?: ReturnType<typeof trafficDetails>;
  level: Level;
};
export type TrafficEvent = {
  seq: number;
  at_ms: number;
  protocol: string;
  host: string;
  port: number;
  route: "proxy" | "direct" | "byedpi" | "profile" | "block" | "unknown";
  rule: string;
  target: string;
  state: "opening" | "connected" | "closed" | "failed" | "routed";
  reason: string;
};

const routeLabels = {
  proxy: "Через сервер",
  profile: "Через сервер",
  direct: "Напрямую",
  byedpi: "ByeDPI",
  block: "Заблокировано",
  unknown: "Маршрут неизвестен",
};
const trafficStates = {
  connected: "Получен ответ",
  closed: "Закрыто до ответа",
  failed: "Сбой",
  routed: "Маршрут назначен",
  opening: "Подключение",
};

function trafficDetails(event: TrafficEvent, profiles: ReadonlyMap<string, string>) {
  const { host, port, protocol, route, state, rule, target, reason } = event;
  const address = /^[a-z0-9._-]{1,253}$/i.test(host)
    ? host
    : /^[\da-f:]+$/i.test(host) && host.includes(":") ? "[" + host + "]" : "Адрес скрыт";
  const via = route === "profile" || route === "proxy";
  const name = via && target && profiles.get(target);
  const label = routeLabels[route];
  const server = name ? logText(name).slice(0, 180) : "";
  const policy = rule && rule !== "По умолчанию" ? logText(rule).slice(0, 160) : "";
  const endpoint = address + (port ? ":" + port : "");
  const transport = logText(protocol).slice(0, 20);
  const outcome = route === "block" ? "Запрещено правилом" : reason === "timeout" ? "Истекло время ожидания" : logText(reason || trafficStates[state]);
  return { label, server, policy, endpoint, transport, outcome, state };
}

function trafficText(details: ReturnType<typeof trafficDetails>) {
  const { label, endpoint, transport, server, policy, outcome } = details;
  return [
    label,
    server && "(" + server + ")",
    endpoint,
    transport,
    policy && "Правило «" + policy + "»",
    outcome,
  ].filter(Boolean).join("  ");
}

export type EngineEvent = {
  id: number;
  time: number;
  level: Level;
  engine: string;
  code: string;
  protocol?: string;
  port?: number;
  requested_port?: number;
  elapsed_ms?: number;
  http_status?: number;
  mode?: string;
};

const modes: Record<string, string> = {
  vpn: "VPN устройства",
  system_proxy: "Системный прокси",
  proxy: "Локальный прокси",
};

// Keep untrusted profile names and command failures on one line. The same
// sanitized text is displayed, searched and copied to the clipboard.
function logText(text: string) {
  return text
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\b[a-z][a-z\d+.-]*:\/\/\S+/gi, "[ссылка скрыта]")
    .replace(/\b(cookie|authorization)\s*[:=].*/gi, "$1: ***")
    .replace(
      /\b(bearer\s+|(?:token|password|secret|privatekey)["']?\s*[:=]\s*)\S+/gi,
      "$1***",
    )
    .slice(0, 1000);
}

export function engineText(event: EngineEvent) {
  const { engine, protocol, port, elapsed_ms, http_status, mode, code } = event;
  if (code === "proxy_port_changed" && event.requested_port && port) {
    return "Порт " + event.requested_port + " недоступен. SBP выбрал порт " + port +
      ". Если настраиваете прокси вручную, укажите 127.0.0.1:" + port + ".";
  }
  if (code === "system_proxy_activated" && port) return "Системный прокси включён на 127.0.0.1:" + port;
  if (code === "listener_ready" && port) return "Локальный прокси готов на 127.0.0.1:" + port;
  const source = engine && engine !== "runtime"
    ? protocol ? engine + " (" + protocol + ")" : engine
    : protocol;
  const details = [
    mode && modes[mode],
    port && `127.0.0.1:${port}`,
    http_status && `HTTP ${http_status}`,
    elapsed_ms != null && `${elapsed_ms} мс`,
  ].filter(Boolean);
  return (
    (source ? source + ": " : "") +
    (code.startsWith("zapret_") && !errorText(code).includes("Zapret") ? "Zapret. " : "") +
    errorText(code) +
    (details.length ? ` (${details.join(", ")})` : "")
  );
}

const journalLimit = 500;
const serviceReserve = 100;

function recentEntries(entries: Entry[]): Entry[] {
  if (entries.length <= journalLimit) return entries;

  // Keep disconnects and diagnostics visible through bursts of traffic. Unused
  // service slots are available to requests, and service events have no quota.
  const serviceCount = entries.reduce((n, entry) => entry.traffic ? n : n + 1, 0);
  let trafficSlots = journalLimit - Math.min(serviceCount, serviceReserve);
  const kept: Entry[] = [];
  for (let i = entries.length - 1; i >= 0 && kept.length < journalLimit; i--) {
    const entry = entries[i];
    if (entry.traffic) {
      if (!trafficSlots) continue;
      trafficSlots--;
    }
    kept.push(entry);
  }
  return kept.reverse();
}

// One journal per window. Polling should report a continuous failure once,
// while two explicit retries are two separate user actions.
export class ConnectionJournal {
  private entries: Entry[] = [];
  private serial = 0;
  private requestedProfile?: string;
  private diagnostic?: {
    code: string;
    at: number;
    source: "engine" | "runtime";
    id: number;
  };
  private readonly subscribers = new Set<() => void>();
  private readonly failures = new Map<string, string>();

  snapshot = () => this.entries;
  subscribe = (listener: () => void) => {
    this.subscribers.add(listener);
    return () => {
      this.subscribers.delete(listener);
    };
  };
  private publish(entries: Entry[]) {
    this.entries = recentEntries(entries);
    this.subscribers.forEach((notify) => notify());
  }
  private entry(text: string, level: Level, at: number): Entry {
    return {
      id: ++this.serial,
      time: new Date(at).toLocaleTimeString("ru"),
      level,
      text: logText(text),
    };
  }
  append = (text: string, level: Level = "info") => {
    this.publish([...this.entries, this.entry(text, level, Date.now())]);
  };
  error = (reason: unknown) => this.append(errorText(reason), "error");
  clear = () => this.publish([]);

  watch(key: string, message: string | null) {
    if (!message) this.failures.delete(key);
    else if (this.failures.get(key) !== message) {
      this.failures.set(key, message);
      this.append(message, "error");
    }
  }
  sync(prefix: string, failures: Map<string, string>) {
    for (const key of this.failures.keys()) {
      if (key.startsWith(prefix) && !failures.has(key.slice(prefix.length)))
        this.failures.delete(key);
    }
    failures.forEach((message, id) => this.watch(prefix + id, message));
  }
  beginConnection(id: string, label: string) {
    this.requestedProfile = id;
    this.diagnostic = undefined;
    this.append("Подключение: " + label);
  }
  status(
    state: string,
    profileId: string | null,
    message: string,
    error: string | null,
  ) {
    if (state === "connecting" && profileId === this.requestedProfile) return;
    this.requestedProfile = undefined;
    if (error) {
      const entries = [...this.entries];
      this.addDiagnostic(
        entries,
        error,
        "runtime",
        this.entry(message, "error", Date.now()),
      );
      this.publish(entries);
    } else {
      this.diagnostic = undefined;
      this.append(message, state === "failed" ? "error" : "info");
    }
  }

  // Runtime and engine updates are independent polls. If both describe
  // the same failure, prefer the line carrying detailed engine metadata.
  private addDiagnostic(
    entries: Entry[],
    code: string,
    source: "engine" | "runtime",
    entry: Entry,
  ) {
    const previous = this.diagnostic;
    const at = Date.now();
    if (
      previous &&
      previous.code === code &&
      previous.source !== source &&
      at - previous.at < 2500
    ) {
      const index = entries.findIndex((item) => item.id === previous.id);
      if (source === "engine" && index >= 0) {
        // A status poll can finish before the engine batch. Keep the error
        // after that batch's start/probe records, with a monotonic row id.
        entries.splice(index, 1);
        entries.push(entry);
      }
      this.diagnostic = undefined;
      return;
    }
    this.diagnostic = { code, at, source, id: entry.id };
    entries.push(entry);
  }

  traffic(events: TrafficEvent[], profiles: ReadonlyMap<string, string>) {
    if (!events.length) return;
    const entries = events.map((event) => {
      const level = event.route === "block" ? "warn" : event.state === "failed" ? "error" : "info";
      const traffic = trafficDetails(event, profiles);
      return {
        ...this.entry(trafficText(traffic), level, event.at_ms),
        route: event.route,
        traffic,
      };
    });
    this.publish([...this.entries, ...entries]);
  }

  events(events: EngineEvent[]) {
    if (!events.length) return;
    const entries = [...this.entries];
    for (const event of events) {
      const entry = this.entry(
        engineText(event),
        event.level,
        event.time * 1000,
      );
      if (event.level === "error")
        this.addDiagnostic(entries, event.code, "engine", entry);
      else entries.push(entry);
    }
    this.publish(entries);
  }
}

export const JournalContext = createContext<ConnectionJournal | null>(null);
export function useJournal() {
  const journal = useContext(JournalContext);
  if (!journal) throw new Error("Missing JournalContext");
  return journal;
}
