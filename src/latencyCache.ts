import { errorText, type TestResults } from "./api";

const storageKey = "sbp.https-latency.v1";
const maxEntries = 4096;
type Sample = [key: string, ok: boolean, ms: number | null, seconds: number, error: string | null];

// Two independent 32-bit hashes index a non-authoritative display cache.
// Neither the profile ID nor the raw fingerprint belongs in WebView storage.
function indexOf(fingerprint: string) {
  let a = 0x811c9dc5, b = 0x9e3779b9;
  for (let i = 0; i < fingerprint.length; i++) {
    a = Math.imul(a ^ fingerprint.charCodeAt(i), 0x01000193);
    b = Math.imul(b ^ fingerprint.charCodeAt(fingerprint.length - i - 1), 0x85ebca6b);
  }
  return (a >>> 0).toString(16).padStart(8, "0") + (b >>> 0).toString(16).padStart(8, "0");
}

function sample(value: unknown): Sample | null {
  if (!Array.isArray(value) || value.length !== 5) return null;
  const [key, ok, ms, seconds, error] = value;
  if (typeof key !== "string" || !/^[0-9a-f]{16}$/.test(key) || typeof ok !== "boolean" ||
      !Number.isSafeInteger(seconds) || seconds <= 0 || seconds > 253402300799 ||
      (ms !== null && (!Number.isSafeInteger(ms) || ms < 0 || ms > 86_400_000))) return null;
  const known = !ok && typeof error === "string" && /^[a-z][a-z0-9_]{0,62}$/.test(error) && errorText(error) !== error;
  return [key, ok, ok ? ms : null, seconds, known ? error : null];
}

function load() {
  const rows = new Map<string, Sample>();
  const raw = localStorage.getItem(storageKey);
  if (!raw || raw.length > 128 * maxEntries) return rows;
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return rows; }
  if (!Array.isArray(parsed) || parsed.length > maxEntries) return rows;
  for (const value of parsed) {
    const row = sample(value);
    if (row && row[3] >= (rows.get(row[0])?.[3] ?? 0)) rows.set(row[0], row);
  }
  return rows;
}

export function readLatencyCache(keys: Map<string, string>): TestResults {
  const results: TestResults = Object.create(null);
  if (!keys.size) return results;
  try {
    const rows = load();
    if (rows.size) for (const [id, fingerprint] of keys) {
      const row = fingerprint && rows.get(indexOf(fingerprint));
      if (!row) continue;
      const [, ok, latency_ms, tested_at, error] = row;
      results[id] = { delay: { kind: "delay", ok, latency_ms, tested_at, error, bytes: 0, mbps: null } };
    }
  } catch { /* Storage can be disabled. Keep in-memory measurements usable. */ }
  return results;
}

export function writeLatencyCache(keys: Map<string, string>, results: TestResults): void {
  if (!keys.size) return;
  try {
    // Merge only the supplied updates. The Premium catalogue may arrive later.
    // An explicit empty result clears a skipped profile's old measurement.
    const rows = load();
    let changed = false;
    for (const id of Object.keys(results)) {
      const fingerprint = keys.get(id);
      if (!fingerprint) continue;
      const key = indexOf(fingerprint);
      const result = results[id];
      const delay = result.delay;
      if (!delay) {
        if (!result.speed && !result.tcp && rows.delete(key)) changed = true;
        continue;
      }
      if (delay.kind !== "delay") continue;
      const next = sample([key, delay.ok, delay.latency_ms, delay.tested_at, delay.error]);
      if (!next) continue;
      const prior = rows.get(key);
      if (prior && (prior[3] > next[3] || prior.every((v, i) => v === next[i]))) continue;
      rows.set(key, next);
      changed = true;
    }
    if (!changed) return;
    const entries = Array.from(rows.values());
    // A batch may have several readings in the same second. Keep newer
    // insertions in that case, even if the cache was already at capacity.
    if (entries.length > maxEntries) {
      entries.sort((a, b) => a[3] - b[3]);
      entries.splice(0, entries.length - maxEntries);
    }
    localStorage.setItem(storageKey, JSON.stringify(entries));
  } catch { /* Quota errors must not interrupt a batch of checks. */ }
}

export function removeLatencyCache(): void {
  try { localStorage.removeItem(storageKey); } catch { /* Storage is optional. */ }
}
