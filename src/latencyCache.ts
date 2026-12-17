import { errorText, type TestResults } from "./api";
import { premiumPreparationErrors } from "./premiumCatalog";

// Keep the beta.36 HTTPS key and tuple format independent of download speeds.
const storageKeys = {
  delay: "sbp.https-latency.v1",
  speed: "sbp.download-speed.v1",
};
type Kind = keyof typeof storageKeys;
const kinds = Object.keys(storageKeys) as Kind[];
export type MeasurementKeys = Record<Kind, string>;
type Fingerprints = ReadonlyMap<string, string | MeasurementKeys>;
const maxEntries = 4096;
type Sample = [key: string, ok: boolean, ms: number | null, seconds: number, error: string | null, mbps?: number | null, bytes?: number];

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

function sample(kind: Kind, value: unknown): Sample | null {
  if (!Array.isArray(value) || value.length !== (kind === "speed" ? 7 : 5)) return null;
  const [key, ok, ms, seconds, error, mbps, bytes] = value;
  if (typeof key !== "string" || !/^[0-9a-f]{16}$/.test(key) || typeof ok !== "boolean" ||
      !Number.isSafeInteger(seconds) || seconds <= 0 || seconds > 253402300799 ||
      (ms !== null && (!Number.isSafeInteger(ms) || ms < 0 || ms > 86_400_000))) return null;
  // Older releases stored provider rejections as failed HTTPS measurements.
  if (!ok && premiumPreparationErrors.has(error)) return null;
  const known = !ok && typeof error === "string" && /^[a-z][a-z0-9_]{0,62}$/.test(error) && errorText(error) !== error;
  const row: Sample = [key, ok, ok ? ms : null, seconds, known ? error : null];
  if (kind === "speed") {
    if ((ok && (!Number.isFinite(mbps) || mbps < 0)) || !Number.isSafeInteger(bytes) || bytes < 0) return null;
    row.push(ok ? mbps : null, bytes);
  }
  return row;
}

function load(kind: Kind) {
  const rows = new Map<string, Sample>();
  const raw = localStorage.getItem(storageKeys[kind]);
  if (!raw || raw.length > 160 * maxEntries) return rows;
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return rows; }
  if (!Array.isArray(parsed) || parsed.length > maxEntries) return rows;
  for (const value of parsed) {
    const row = sample(kind, value);
    if (row && row[3] >= (rows.get(row[0])?.[3] ?? 0)) rows.set(row[0], row);
  }
  return rows;
}

function cacheKey(keys: Fingerprints, id: string, kind: Kind) {
  const value = keys.get(id);
  const fingerprint = typeof value === "string" ? value : value?.[kind];
  return fingerprint && indexOf(fingerprint);
}

export function readLatencyCache(keys: Fingerprints): TestResults {
  const results: TestResults = Object.create(null);
  if (!keys.size) return results;
  for (const kind of kinds) {
    try {
      const rows = load(kind);
      if (!rows.size) continue;
      for (const id of keys.keys()) {
        const key = cacheKey(keys, id, kind);
        const row = key && rows.get(key);
        if (!row) continue;
        const [, ok, latency_ms, tested_at, error, mbps = null, bytes = 0] = row;
        (results[id] ??= {})[kind] = { kind, ok, latency_ms, tested_at, error, bytes, mbps };
      }
    } catch { /* Storage can be disabled. Keep in-memory measurements usable. */ }
  }
  return results;
}

function merge(kind: Kind, keys: Fingerprints, results: TestResults) {
  let rows: Map<string, Sample> | undefined;
  let changed = false;
  for (const id of Object.keys(results)) {
    const patch = results[id];
    // An empty patch clears all checks. A named undefined clears just one.
    if (!Object.hasOwn(patch, kind) && Object.keys(patch).length) continue;
    const key = cacheKey(keys, id, kind);
    if (!key) continue;
    const result = patch[kind];
    if (result === undefined) {
      rows ??= load(kind);
      if (rows.delete(key)) changed = true;
      continue;
    }
    if (result.kind !== kind) continue;
    const data: Sample = [key, result.ok, result.latency_ms, result.tested_at, result.error];
    if (kind === "speed") data.push(result.mbps, result.bytes);
    const next = sample(kind, data);
    if (!next) continue;
    rows ??= load(kind);
    const prior = rows.get(key);
    if (prior && (prior[3] > next[3] || prior.every((v, i) => v === next[i]))) continue;
    rows.set(key, next);
    changed = true;
  }
  if (!rows || !changed) return;
  const entries = Array.from(rows.values());
  if (entries.length > maxEntries) {
    entries.sort((a, b) => a[3] - b[3]);
    entries.splice(0, entries.length - maxEntries);
  }
  localStorage.setItem(storageKeys[kind], JSON.stringify(entries));
}

export function writeLatencyCache(keys: Fingerprints, results: TestResults): void {
  if (!keys.size) return;
  for (const kind of kinds) {
    try { merge(kind, keys, results); } catch { /* A quota error must not interrupt a batch. */ }
  }
}

export function removeLatencyCache(): void {
  for (const key of Object.values(storageKeys)) {
    try { localStorage.removeItem(key); } catch { /* Storage is optional. */ }
  }
}
