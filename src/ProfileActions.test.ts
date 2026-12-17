import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { call, errorText, type Library, type Profile } from "./api";
import { httpsTargets, profileCount, toolbarTargets } from "./ProfileActions";
import { runProfileTests } from "./profileChecks";
import { locationKey, type PremiumActions } from "./premiumCatalog";

const runtime = vi.hoisted(() => ({ demo: false }));
vi.mock("./api", async (original) => ({
  ...(await original<typeof import("./api")>()),
  call: vi.fn(),
  get demoEnabled() { return runtime.demo; },
}));
vi.mock("./useDialogFocus", () => ({ useDialogFocus: vi.fn() }));

function profile(id: string, protocol: string, server_label = "Болгария"): Profile {
  return {
    id, protocol, server_label, transport: protocol === "vless" ? "xhttp" : "udp",
    server: "private.example.net", name: "vless://secret@private.example.net",
    group: "A", source: null, engine: "xray", port: 28443, warnings: [],
  };
}
const profiles = [
  profile("a", "amneziawg"),
  profile("b", "vless"),
  profile("c", "vless"),
  { ...profile("d", "amneziawg", "Ирландия"), group: "B" },
];
const library: Library = { profiles, subscriptions: [], selected: null, settings: {} as Library["settings"] };
const props = { library, visible: profiles, checked: new Set(["a"]), selected: "a", context: null };
beforeEach(() => vi.mocked(call).mockReset());
afterEach(() => {
  vi.unstubAllGlobals();
  runtime.demo = false;
});

test("the confirmation describes the exact number of profiles to delete in Russian", () => {
  expect([1, 2, 5, 11, 12, 21, 24].map(profileCount)).toEqual([
    "1 профиль", "2 профиля", "5 профилей", "11 профилей", "12 профилей", "21 профиль", "24 профиля",
  ]);
});

test("toolbar limits actions to visible selections and distinguishes a list from a single result", () => {
  const visible = profiles.slice(1, 3);
  expect(toolbarTargets(visible, new Set(["a", "c"]))).toEqual({ ids: ["c"], list: false });
  expect(toolbarTargets(visible, new Set(["a"]))).toEqual({ ids: ["b", "c"], list: true });
  expect(toolbarTargets(visible.slice(0, 1), new Set())).toEqual({ ids: ["b"], list: false });
  expect(toolbarTargets([], new Set(["a"]))).toEqual({ ids: [], list: false });
});

test("HTTPS covers selected servers, all visible protocols or the focused group", () => {
  expect(httpsTargets(props)).toEqual(["b", "c", "a"]);
  expect(httpsTargets({ ...props, checked: new Set(["a", "d"]) })).toEqual(["b", "c", "a", "d"]);
  expect(httpsTargets({ ...props, visible: profiles.slice(1, 3), checked: new Set(["b", "c"]) })).toEqual(["b", "c"]);
  expect(httpsTargets({ ...props, checked: new Set() }, "group:B")).toEqual(["d"]);
  expect(httpsTargets({ ...props, context: { x: 1, y: 1, ids: ["b"] } })).toEqual(["b"]);
  expect(httpsTargets({ ...props, context: { x: 1, y: 1, ids: ["b", "d"], origin: "row" } })).toEqual(["b", "d"]);
  expect(httpsTargets({ ...props, context: { x: 1, y: 1, ids: [] } })).toEqual([]);
});

test("HTTPS logs every result, including duplicates, and skips busy profiles", async () => {
  const append = vi.fn(), result = vi.fn();
  vi.mocked(call)
    .mockRejectedValueOnce(new Error("profile_test_in_use"))
    .mockResolvedValueOnce({ ok: true, latency_ms: 37 })
    .mockResolvedValueOnce({ ok: false, error: "test_timeout" });
  const clearResult = vi.fn();
  await runProfileTests({ library, result, clearResult }, httpsTargets(props), "delay", append, { current: false }, vi.fn());
  expect(clearResult).not.toHaveBeenCalled();
  expect(append.mock.calls.map(([text, level]) => [text, level])).toEqual([
    [expect.stringContaining("HTTPS  Болгария (XHTTP)"), "warn"],
    ["HTTPS  Болгария (XHTTP 2)  37 мс", "info"],
    ["HTTPS  Болгария (AWG)  Истекло время проверки.", "error"],
    ["Проверка HTTPS завершена, успешно 1 из 3, ошибок 1, пропущено 1", "warn"],
  ]);
  expect(result.mock.calls.map(([id]) => id)).toEqual(["c", "a"]);
  expect(call).toHaveBeenLastCalledWith("test_profile", { id: "a", kind: "delay" });
});

test("no profile links, credentials, endpoints or raw backend messages in the journal", async () => {
  const append = vi.fn(), result = vi.fn();
  const unsafe = { ...library, profiles: [profile("x", "vless", "https://private.example.net/token")] };
  vi.mocked(call).mockRejectedValueOnce("failed https://private.example.net/token password=secret");
  await runProfileTests({ library: unsafe, result }, ["x"], "delay", append, { current: false }, vi.fn());
  expect(append).toHaveBeenCalledWith("HTTPS  Сервер 1 (XHTTP)  Проверка не удалась", "error");
});

test("background HTTPS continues past unavailable profiles and isolates cleanup from automatic failures", async () => {
  const append = vi.fn(), result = vi.fn(), progress = vi.fn();
  vi.mocked(call)
    .mockRejectedValueOnce("subscription_expired")
    .mockRejectedValueOnce(new Error("profile_not_found"))
    .mockResolvedValueOnce({ kind: "delay", ok: false, error: "bitrix_call_inactive" })
    .mockResolvedValueOnce({ kind: "delay", ok: true, latency_ms: 85 });
  const ids = profiles.map(p => p.id);
  await runProfileTests({ library, result }, ids, "delay", append, { current: false }, progress, true);
  expect(vi.mocked(call).mock.calls).toEqual(ids.map(id => ["test_profile", { id, kind: "delay", background: true }]));
  expect(progress).toHaveBeenCalledTimes(4);
  expect(result.mock.calls.map(([id, value]) => [id, value.ok, value.automatic])).toEqual([["c", false, true], ["d", true, true]]);
  expect(append).toHaveBeenCalledWith(expect.stringContaining("Битрикс не видит активного звонка"), "error");
  expect(append).toHaveBeenLastCalledWith("Автопроверка HTTPS завершена, успешно 1 из 4, ошибок 1, пропущено 2", "warn");
});

test.each(["profile_test_busy", "test_cancelled"])("background yields to a connection without recording %s as a bad server", async code => {
  const append = vi.fn(), result = vi.fn();
  vi.mocked(call).mockRejectedValueOnce(code);
  await runProfileTests({library, result}, ["a","b"], "delay", append, {current:false}, vi.fn(), true);
  expect(call).toHaveBeenCalledTimes(1);
  expect(result).not.toHaveBeenCalled();
  expect(append).not.toHaveBeenCalled();
});

test("stop discards an in-flight reply and prevents the next request", async () => {
  const append = vi.fn(), result = vi.fn(), cancelled = {current:false};
  vi.mocked(call).mockImplementationOnce(async () => {
    cancelled.current = true;
    return { kind:"delay", ok:true, latency_ms:12 };
  });
  await runProfileTests({library, result}, ["a","b"], "delay", append, cancelled, vi.fn(), true);
  expect(call).toHaveBeenCalledTimes(1);
  expect(result).not.toHaveBeenCalled();
  expect(append).not.toHaveBeenCalled();
});

function premiumChecks(): PremiumActions {
  const countries = [{ code: "de", name: "Германия", protocols: ["awg"] },
    { code: "nl", name: "Нидерланды", protocols: ["awg"] }];
  return {
    status: { saved: true, native: true, countries, profile_id: "a", country: "de", devices: [] },
    locations: new Map([["a", { ...countries[0], protocol: "awg" }], [locationKey("nl"), { ...countries[1], protocol: "awg" }]]),
    active: false, refresh: vi.fn(), renew: vi.fn(), reload: vi.fn().mockResolvedValue(null),
    connect: vi.fn(), open: vi.fn(),
  };
}

test("no scheduled test or TCP check requests a Premium device", async () => {
  const premium = premiumChecks();
  for (const kind of ["tcp", "speed", "delay"] as const) {
    await runProfileTests({ library, result: vi.fn(), premium }, [...premium.locations.keys()],
      kind, vi.fn(), { current: false }, vi.fn(), kind !== "tcp");
  }
  expect(call).not.toHaveBeenCalled();
  expect(premium.reload).not.toHaveBeenCalled();
});

test("manual country checks consume a single ordered batch and ignore late results after cancellation", async () => {
  const premium = premiumChecks();
  const cancelled = { current: false }, result = vi.fn(), append = vi.fn(), progress = vi.fn();
  vi.stubGlobal("window", { __TAURI_INTERNALS__: { transformCallback: vi.fn() } });
  try {
    vi.mocked(call).mockImplementationOnce(async (command, args) => {
      expect(command).toBe("premium_test_countries");
      expect(args?.codes).toEqual(["de", "nl"]);
      const events = args?.events as { onmessage: (event: unknown) => void };
      const delay = { kind: "delay", ok: true, latency_ms: 87 };
      events.onmessage({ code: "de" });
      events.onmessage({ code: "de", result: delay });
      events.onmessage({ code: "de", result: delay });
      events.onmessage({ code: "other", result: delay });
      events.onmessage({ code: "nl" });
      cancelled.current = true;
      events.onmessage({ code: "nl", result: delay });
      throw "test_cancelled";
    });
    await runProfileTests({ library, result, premium }, ["a", "a", locationKey("nl")],
      "delay", append, cancelled, progress);
    expect(call).toHaveBeenCalledTimes(1);
    expect(premium.reload).toHaveBeenCalledTimes(1);
    expect(result).toHaveBeenCalledTimes(1);
    expect(result).toHaveBeenCalledWith("a", expect.objectContaining({ latency_ms: 87 }));
    expect(progress).toHaveBeenLastCalledWith({ done: 1, total: 2, name: "Amnezia Premium (Нидерланды) AWG" });
    expect(append.mock.calls.map(args => args[0])).toEqual([
      "HTTPS  Amnezia Premium (Германия) AWG  87 мс", "Проверка HTTPS остановлена, завершено 1 из 2",
    ]);
  } finally { vi.unstubAllGlobals(); }
});

function windows() {
  vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" });
  vi.stubGlobal("window", { __TAURI_INTERNALS__: { transformCallback: vi.fn() } });
}

type Events = { onmessage: (event: unknown) => void };
const delay = { kind: "delay", ok: true, latency_ms: 23 };

test("Windows streams distinct HTTPS results as they arrive, then checks Premium countries", async () => {
  windows();
  const premium = premiumChecks(), result = vi.fn(), append = vi.fn(), progress = vi.fn();
  vi.mocked(call).mockImplementationOnce(async (command, args) => {
    expect(command).toBe("test_https_batch");
    expect(args?.profiles).toEqual(["b", "c"]);
    expect(args?.background).toBe(false);
    const events = args?.events as Events;
    events.onmessage({ id: "c", result: delay });
    expect(result).toHaveBeenCalledWith("c", delay);
    expect(progress).toHaveBeenLastCalledWith({ done: 1, total: 3, name: "Проверка HTTPS" });
    events.onmessage({ id: "c", result: delay });
    events.onmessage({ id: "not-selected", result: delay });
    events.onmessage({ id: "b", result: { ...delay, kind: "speed" } });
    events.onmessage({ id: "b", result: { kind: "delay", ok: false, error: "test_timeout" } });
  }).mockImplementationOnce(async (command, args) => {
    expect(command).toBe("premium_test_countries");
    expect(args?.kind).toBe("delay");
    expect(args?.codes).toEqual(["nl"]);
    (args?.events as Events).onmessage({ code: "nl", result: delay });
  });
  await runProfileTests({ library, result, premium }, ["b", "b", locationKey("nl"), "c"],
    "delay", append, { current: false }, progress);
  expect(result.mock.calls.map(([id]) => id)).toEqual(["c", "b", locationKey("nl")]);
  expect(call).toHaveBeenCalledTimes(2);
  expect(premium.reload).toHaveBeenCalledTimes(1);
  expect(append).toHaveBeenLastCalledWith("Проверка HTTPS завершена, успешно 2 из 3, ошибок 1", "warn");
});

test("Windows marks background checks as automatic and does not clear a busy profile", async () => {
  windows();
  const result = vi.fn(), clearResult = vi.fn(), append = vi.fn();
  vi.mocked(call).mockImplementationOnce(async (command, args) => {
    expect(command).toBe("test_https_batch");
    expect(args?.background).toBe(true);
    const events = args?.events as Events;
    events.onmessage({ id: "b", result: { kind: "delay", ok: false, error: "profile_test_in_use" } });
    events.onmessage({ id: "c", result: delay });
  });
  await runProfileTests({ library, result, clearResult }, ["b", "c"], "delay", append, { current: false }, vi.fn(), true);
  expect(result).toHaveBeenCalledWith("c", { ...delay, automatic: true });
  expect(clearResult).not.toHaveBeenCalled();
  expect(append).toHaveBeenLastCalledWith("Автопроверка HTTPS завершена, успешно 1 из 2, пропущено 1", "warn");
});

test.each(["Windows", "Android"])("%s preserves previous readings for unverified routes and continues", async platform => {
  vi.stubGlobal("window", { __TAURI_INTERNALS__: { transformCallback: vi.fn() } });
  vi.stubGlobal("navigator", { userAgent: platform });
  const result = vi.fn(), clearResult = vi.fn(), append = vi.fn();
  const code = "test_route_unverified";
  vi.mocked(call).mockImplementationOnce(async (command, args) => {
    expect(command).toBe("test_https_batch");
    expect(args?.profiles).toEqual(["b", "c"]);
    const events = args?.events as Events;
    events.onmessage({ id: "b", result: { kind: "delay", ok: false, error: code } });
    events.onmessage({ id: "c", result: delay });
  });
  await runProfileTests({ library, result, clearResult }, ["b", "c"], "delay", append, { current: false }, vi.fn());
  expect(result).toHaveBeenCalledTimes(1);
  expect(result).toHaveBeenCalledWith("c", delay);
  expect(clearResult).not.toHaveBeenCalled();
  expect(errorText(code)).not.toBe(code);
  expect(append).toHaveBeenCalledWith(expect.stringContaining(errorText(code)), "warn");
  expect(append).toHaveBeenLastCalledWith("Проверка HTTPS завершена, успешно 1 из 2, пропущено 1", "warn");
});

test("Windows suppresses unknown back-end details on a rejected HTTPS batch", async () => {
  windows();
  const result = vi.fn(), append = vi.fn();
  vi.mocked(call).mockRejectedValueOnce(new Error("https://private.example.invalid/token"));
  await runProfileTests({ library, result }, ["a", "b"], "delay", append, { current: false }, vi.fn());
  expect(result).not.toHaveBeenCalled();
  expect(append).toHaveBeenCalledTimes(1);
  expect(append).toHaveBeenCalledWith("Не удалось выполнить проверку HTTPS.", "error");
});

test("Windows ignores late events after stopping a batch and does not start Premium", async () => {
  windows();
  const premium = premiumChecks(), result = vi.fn(), append = vi.fn(), cancelled = { current: false };
  vi.mocked(call).mockImplementationOnce(async (_command, args) => {
    const events = args?.events as Events;
    events.onmessage({ id: "c", result: delay });
    cancelled.current = true;
    events.onmessage({ id: "b", result: delay });
    throw "test_cancelled";
  });
  await runProfileTests({ library, result, premium }, ["b", "c", "a"], "delay", append, cancelled, vi.fn());
  expect(call).toHaveBeenCalledTimes(1);
  expect(premium.reload).not.toHaveBeenCalled();
  expect(result).toHaveBeenCalledTimes(1);
  expect(append).toHaveBeenLastCalledWith("Проверка HTTPS остановлена, завершено 1 из 3", "warn");
});

test("Windows does not report an incomplete HTTPS batch as successful", async () => {
  windows();
  const result = vi.fn(), append = vi.fn();
  let events: Events;
  vi.mocked(call).mockImplementationOnce(async (_command, args) => {
    events = args?.events as Events;
    events.onmessage({ id: "b", result: delay });
  });
  await runProfileTests({ library, result }, ["b", "c"], "delay", append, { current: false }, vi.fn());
  events!.onmessage({ id: "c", result: delay });
  expect(result).toHaveBeenCalledTimes(1);
  expect(append).toHaveBeenLastCalledWith("Проверка HTTPS прервана, завершено 1 из 2", "warn");
});

test.each([
  { platform: "Windows", kind: "speed", ids: ["a", "b"] },
  { platform: "Windows", kind: "delay", ids: ["a"] },
  { platform: "Android", kind: "delay", ids: ["a"] },
  { platform: "Android", kind: "speed", ids: ["a", "b"] },
  { platform: "Android demo", kind: "delay", ids: ["a", "b"] },
  { platform: "Windows demo", kind: "delay", ids: ["a", "b"] },
] as const)("$platform keeps individual $kind checks when appropriate", async ({ platform, kind, ids }) => {
  vi.stubGlobal("navigator", { userAgent: platform });
  runtime.demo = platform.includes("demo");
  vi.mocked(call).mockResolvedValue({ ...delay, kind });
  await runProfileTests({ library, result: vi.fn() }, [...ids], kind, vi.fn(), { current: false }, vi.fn());
  expect(vi.mocked(call).mock.calls).toEqual(ids.map(id => ["test_profile", { id, kind }]));
});

test.each(["delay", "speed"] as const)("keeps %s readings separate for AWG and VLESS on the same Premium server", async kind => {
  windows();
  const premium = premiumChecks(), result = vi.fn(), append = vi.fn();
  const id = locationKey("de:vless");
  const country = premium.locations.get("a")!;
  premium.locations = new Map([...premium.locations, [id, { ...country, protocol: "vless" }]]);
  vi.mocked(call).mockImplementationOnce(async (command, args) => {
    expect(command).toBe("premium_test_countries");
    expect(args?.codes).toEqual(["de", "de:vless"]);
    const events = args?.events as Events;
    for (const [code, ms] of [["de", 25], ["de:vless", 36]] as const) {
      events.onmessage({code, result:{kind, ok:true, latency_ms:ms, mbps:ms}});
    }
  });
  await runProfileTests({ library, result, premium }, ["a", id], kind, append, { current: false }, vi.fn());
  expect(result.mock.calls.map(([id, value]) => [id, value.latency_ms])).toEqual([["a",25], [id,36]]);
  expect(append.mock.calls[0][0]).toContain("AWG");
  expect(append.mock.calls[1][0]).toContain("VLESS");
});

test.each(["premium_local_endpoint", "invalid_premium_profile", "premium_not_found", "premium_location"])(
  "skips %s before the measurement and preserves prior readings", async error => {
    windows();
    const premium = premiumChecks(), result = vi.fn(), clearResult = vi.fn(), append = vi.fn();
    vi.mocked(call).mockImplementationOnce(async (_command, args) => {
      (args?.events as Events).onmessage({ code:"nl", result:{kind:"delay", ok:false, error} });
      (args?.events as Events).onmessage({ code:"de", result:delay });
    });
    await runProfileTests({library, result, clearResult, premium}, [...premium.locations.keys()],
      "delay", append, { current:false }, vi.fn());
    expect(result.mock.calls).toEqual([["a", delay]]);
    expect(clearResult).not.toHaveBeenCalled();
    expect(append.mock.calls[0][0]).toContain("Проверка пропущена");
    expect(append.mock.calls[0][0]).not.toContain(error);
    expect(append).toHaveBeenLastCalledWith("Проверка HTTPS завершена, успешно 1 из 2, пропущено 1", "warn");
  },
);

test("manual speed checks reach the Premium transport without modifying HTTPS", async () => {
  const premium = premiumChecks(), result = vi.fn(), append = vi.fn();
  vi.stubGlobal("window", { __TAURI_INTERNALS__: { transformCallback: vi.fn() } });
  try {
    vi.mocked(call).mockImplementationOnce(async (command, args) => {
      expect(command).toBe("premium_test_countries");
      expect(args?.kind).toBe("speed");
      const events = args?.events as { onmessage: (event: unknown) => void };
      events.onmessage({code:"de", result:{kind:"speed", ok:true, mbps:22.3}});
    });
    await runProfileTests({library,result,premium},["a"],"speed",append,{current:false},vi.fn());
    expect(result).toHaveBeenCalledWith("a",expect.objectContaining({kind:"speed",mbps:22.3}));
  } finally { vi.unstubAllGlobals(); }
});
