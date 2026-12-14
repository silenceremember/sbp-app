import { createContext, useContext } from "react";
import { errorText } from "./api";

type Level = "info" | "warn" | "error";
export type Entry = {
  id: number;
  time: string;
  text: string;
  level: Level;
};
export type EngineEvent = {
  id: number;
  time: number;
  level: Level;
  engine: string;
  code: string;
  protocol?: string;
  port?: number;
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
  const source = [engine === "runtime" ? "SBP" : engine, protocol]
    .filter(Boolean)
    .join(" / ");
  const details = [
    mode && modes[mode],
    port && `127.0.0.1:${port}`,
    http_status && `HTTP ${http_status}`,
    elapsed_ms != null && `${elapsed_ms} мс`,
  ].filter(Boolean);
  return (
    (source ? source + ": " : "") +
    errorText(code) +
    (details.length ? ` (${details.join(", ")})` : "")
  );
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
    this.entries = entries.slice(-500);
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
      if (source === "engine" && index >= 0)
        entries[index] = { ...entry, id: previous.id };
      this.diagnostic = undefined;
      return;
    }
    this.diagnostic = { code, at, source, id: entry.id };
    entries.push(entry);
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
