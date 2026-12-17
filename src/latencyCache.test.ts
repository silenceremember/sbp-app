import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TestResult, TestResults } from "./api";
import { readLatencyCache, removeLatencyCache, writeLatencyCache } from "./latencyCache";

const keys = new Map([
  ["local-profile", "personal.example.invalid:1234 test-url.example.invalid/key"],
  ["premium-country", "account-scope:country-code:test-url.example.invalid"],
]);
const delay: TestResult = {
  kind: "delay", ok: true, latency_ms: 37, tested_at: 1700000000, error: null, mbps: null, bytes: 0,
};
const failed: TestResult = {
  ...delay, ok: false, latency_ms: null, error: "test_timeout",
};
const speed: TestResult = { ...delay, kind: "speed", latency_ms: null, mbps: 52.75, bytes: 1234567 };
const httpsKey = "sbp.https-latency.v1";
const storage = new Map<string, string>();
beforeEach(() => {
  storage.clear();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: vi.fn((key: string, value: string) => { storage.set(key, value); }),
    removeItem: (key: string) => { storage.delete(key); },
  });
});
afterEach(() => { vi.unstubAllGlobals(); });

describe("measurement persistence", () => {
  it("uses the current profile ID for a matching fingerprint, never another endpoint or account", () => {
    writeLatencyCache(keys, { "local-profile": { delay }, "premium-country": { delay: failed } });
    const switched = new Map([
      ["local-profile", "another endpoint"],
      ["premium-country", "new account"],
      ["installed-id", keys.get("premium-country")!],
    ]);
    expect(readLatencyCache(switched)).toEqual({ "installed-id": { delay: failed } });
    expect([...storage.values()].join("")).not.toMatch(/local-profile|premium-country|example|account-scope|country-code|1234/);
  });

  it("merges partial updates until the catalogue arrives and only clears an explicit empty patch", () => {
    writeLatencyCache(keys, { "premium-country": { delay } });
    const local = new Map([["local-profile", keys.get("local-profile")!]]);
    writeLatencyCache(local, { "local-profile": { delay: failed } });
    writeLatencyCache(keys, { "local-profile": { delay: failed } });
    expect(localStorage.setItem).toHaveBeenCalledTimes(2);
    expect(readLatencyCache(keys)).toEqual({ "local-profile": { delay: failed }, "premium-country": { delay } });
    writeLatencyCache(keys, { "local-profile": {} });
    expect(readLatencyCache(keys)).toEqual({ "premium-country": { delay } });
    removeLatencyCache();
    expect(readLatencyCache(keys)).toEqual({});
  });

  it("ignores TCP, filters untrusted error messages and ignores stale updates", () => {
    writeLatencyCache(keys, {
      "local-profile": {
        delay: { ...failed, error: "vpn://synthetic-private-url", bytes: 55555, mbps: 19, automatic: true },
      },
      "premium-country": { delay: { ...failed, error: "secret_key" } },
    });
    writeLatencyCache(keys, {
      "local-profile": { tcp: { ...delay, kind: "tcp" } },
      "premium-country": { speed: { ...delay, kind: "speed" }, delay: { ...delay, tested_at: 5 } },
    });
    expect([...storage.values()].join("")).not.toMatch(/55555|private-url|secret_key|vpn|automatic/);
    for (const id of keys.keys()) {
      expect(readLatencyCache(keys)[id].delay).toEqual({ ...failed, error: null });
    }
  });

  it("keeps the most recent outcome across restarts, including recovery and equal timestamps", () => {
    const id = "local-profile";
    const store = (value: TestResult) => writeLatencyCache(keys, { [id]: { delay: value } });
    store(delay);
    store(failed);
    expect(readLatencyCache(keys)[id].delay).toEqual(failed);
    const recovered = { ...delay, latency_ms: 88, tested_at: delay.tested_at + 1 };
    store(recovered);
    store(failed);
    expect(readLatencyCache(keys)[id].delay).toEqual(recovered);
  });

  it("discards damaged data and still accepts a clean measurement", () => {
    for (const stored of ["malformed", "null", "{}", "x".repeat(1 << 20)]) {
      storage.set(httpsKey, stored);
      expect(readLatencyCache(keys)).toEqual({});
    }
    writeLatencyCache(keys, { "local-profile": { delay } });
    const key = JSON.parse(storage.get(httpsKey)!)[0][0];
    storage.set(httpsKey, JSON.stringify([
      [key, "true", 50, 100, null], [key, true, -1, 200, null],
      [key, false, null, 0, "test_timeout"], [key, true, 10, 1e15, null],
    ]));
    expect(readLatencyCache(keys)).toEqual({});
    storage.set(httpsKey, JSON.stringify([[key, false, null, 101, "raw exception"]]));
    expect(readLatencyCache(keys)["local-profile"].delay).toEqual({ ...failed, tested_at: 101, error: null });
  });

  it("restores beta.36 HTTPS tuples together with new speed samples", () => {
    const id = "premium-country";
    const hash = "b8f151902bc31a78"; // beta.36 fingerprint of the original account and country
    const legacy = JSON.stringify([[hash, true, delay.latency_ms, delay.tested_at, null]]);
    storage.set(httpsKey, legacy);
    writeLatencyCache(keys, { [id]: { speed } });
    const installed = new Map([["active", keys.get(id)!]]);
    expect(storage.get(httpsKey)).toBe(legacy);
    expect(readLatencyCache(installed)).toEqual({ active: { delay, speed } });
    writeLatencyCache(keys, { [id]: { delay: undefined } });
    expect(readLatencyCache(installed)).toEqual({ active: { speed } });
    writeLatencyCache(keys, { [id]: {} });
    expect(readLatencyCache(installed)).toEqual({});
    removeLatencyCache();
    expect(storage.size).toBe(0);
  });

  it("ignores old preflight failures and preserves real readings across provider errors", () => {
    const id = "premium-country";
    storage.set(httpsKey, JSON.stringify([["b8f151902bc31a78", false, null, 1700000000, "premium_local_endpoint"]]));
    expect(readLatencyCache(keys)).toEqual({});
    writeLatencyCache(keys, { [id]: { delay, speed } });
    writeLatencyCache(keys, { [id]: {
      delay: { ...failed, error: "premium_not_found" },
      speed: { ...failed, kind: "speed", error: "invalid_premium_profile" },
    } });
    expect(readLatencyCache(keys)).toEqual({ [id]: { delay, speed } });
  });

  it("keeps test URL scopes independent and validates speeds", () => {
    const base = { delay: "https://device@domain.test/probe", speed: "https://speed.test" };
    const scoped = (changes = {}) => new Map([["server", { ...base, ...changes }]]);
    writeLatencyCache(scoped(), { server: { speed, delay } });
    for (const mbps of [-1, Infinity, NaN, null]) {
      writeLatencyCache(scoped(), { server: { speed: { ...speed, mbps } } });
    }
    expect(readLatencyCache(scoped({ delay: "other" }))).toEqual({ server: { speed } });
    expect(readLatencyCache(scoped({ speed: "other" }))).toEqual({ server: { delay } });
    expect([...storage.values()].join("")).not.toMatch(/device|@|domain|probe|https|speed|server/);
    storage.set("sbp.download-speed.v1", "invalid");
    expect(readLatencyCache(scoped())).toEqual({ server: { delay } });
  });

  it("writes a sweep in one operation without touching other measurements", () => {
    const countries = new Map(Array.from({ length: 63 }, (_, i) => [String(i), "country-" + i]));
    const patch = Object.fromEntries([...countries.keys()].map(id => [id, { delay }]));
    writeLatencyCache(countries, patch);
    expect(localStorage.setItem).toHaveBeenCalledTimes(1);
    expect(readLatencyCache(countries)).toEqual(patch);
  });

  it("continues without persistence when storage is denied or full", () => {
    vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => { throw Error("full"); } });
    expect(() => writeLatencyCache(keys, { "local-profile": { delay } })).not.toThrow();
    vi.stubGlobal("localStorage", undefined);
    expect(readLatencyCache(keys)).toEqual({});
    expect(() => writeLatencyCache(keys, { "local-profile": { delay } })).not.toThrow();
    expect(removeLatencyCache).not.toThrow();
  });

  it("bounds the cache by test time rather than profile order", () => {
    const all = new Map<string, string>();
    const results: TestResults = {};
    for (let i = 4200; i > 0; i--) {
      all.set(String(i), "server-" + i);
      results[i] = { delay: { ...delay, tested_at: i } };
    }
    writeLatencyCache(all, results);
    const saved = readLatencyCache(all);
    expect(Object.keys(saved)).toHaveLength(4096);
    expect(saved["104"]).toBeUndefined();
    expect(saved["105"].delay?.tested_at).toBe(105);
    expect(saved["4200"].delay?.tested_at).toBe(4200);
    all.set("latest", "same time as oldest remaining");
    writeLatencyCache(all, { latest: { delay: { ...delay, tested_at: 105 } } });
    expect(readLatencyCache(all).latest.delay?.tested_at).toBe(105);
  });
});
