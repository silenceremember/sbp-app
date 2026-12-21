import { afterEach, expect, test, vi } from "vitest";
import { DemoBackend } from "./demo";
import type { Library, Runtime } from "./api";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async () => "native"),
  isTauri: () => true,
}));
afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
  vi.clearAllMocks();
});

test("demo changes survive reload, reset restores seed, imported credentials are not persisted", async () => {
  const items = new Map<string, string>();
  const storage = {
    getItem: (k: string) => items.get(k) ?? null,
    setItem: (k: string, v: string) => {
      items.set(k, v);
    },
  };
  const demo = new DemoBackend(storage);
  const seed = (await demo.call("initialize")) as Library;
  expect(seed.profiles).toHaveLength(17);
  await demo.call("remove_profiles", { ids: [seed.profiles[0].id] });
  const reloaded = new DemoBackend(storage);
  expect(((await reloaded.call("library")) as Library).profiles).toHaveLength(
    16,
  );
  await reloaded.call("import_profiles", {
    text: "trojan://private-credential@real-server.example:443#Personal",
    group: "Imported",
  });
  const saved = [...items.values()].join("");
  expect(saved).not.toContain("private-credential");
  expect(saved).not.toContain("real-server.example");
  expect(
    ((await reloaded.call("demo_scenario", { scenario: "default" })) as Library)
      .profiles,
  ).toHaveLength(17);
});

test("demo keeps manual subscription names across reloads and restores the link label on reset", async () => {
  let cache = "";
  const storage = {
    getItem: () => cache || null,
    setItem: (_key: string, value: string) => { cache = value; },
  };
  const demo = new DemoBackend(storage);
  const url = "https://example.test/private-token";
  const library = await demo.call("add_subscription", { url }) as Library;
  const feed = library.subscriptions.at(-1)!;
  expect(feed.name).toBe("SUB");
  const preferences = { ...feed.preferences!, name: "Office" };
  await demo.call("update_subscription_preferences", { id: feed.id, preferences });
  const reloaded = new DemoBackend(storage);
  const replaced = await reloaded.call("add_subscription", {
    url: url + "#title=Home%20network", replaceId: feed.id,
  }) as Library;
  expect(replaced.subscriptions).toHaveLength(library.subscriptions.length);
  expect(replaced.subscriptions.at(-1)?.name).toBe("Office");
  const reset = await reloaded.call("update_subscription_preferences", {
    id: feed.id, preferences: { ...preferences, name: "" },
  }) as Library;
  expect(reset.subscriptions.at(-1)?.name).toBe("Home network");
  expect(reset.profiles.find(p => p.source === feed.id)?.group).toBe("Home network");
  expect(cache).not.toContain("private-token");
});

test("expired profiles fail; removing an active subscription stops the simulated session", async () => {
  const demo = new DemoBackend();
  await expect(demo.call("connect_profile", { id: "expired" })).rejects.toThrow(
    "subscription_expired",
  );
  await demo.call("demo_scenario", { scenario: "connected" });
  expect(((await demo.call("runtime_status")) as Runtime).state).toBe(
    "connected",
  );
  await demo.call("remove_subscription", { id: "demo-main" });
  expect(((await demo.call("runtime_status")) as Runtime).state).toBe(
    "disconnected",
  );
});

test("demo API never falls through to native IPC, including unknown commands", async () => {
  vi.stubEnv("DEV", true);
  vi.stubEnv("VITE_SBP_DEMO", "1");
  const { call } = await import("./api");
  const { invoke } = await import("@tauri-apps/api/core");
  expect((await call<Library>("initialize")).profiles).toHaveLength(17);
  await expect(call("unimplemented_command")).rejects.toThrow("Демостенд");
  expect(invoke).not.toHaveBeenCalled();
});

test("Zapret download, update and strategy changes never start the demo process automatically", async () => {
  const demo = new DemoBackend();
  const fresh = { running: false, available: false, owned: false };
  const options = { discord: true, youtube: false, strategy: "ALT12" };
  expect(await demo.call("zapret_status")).toMatchObject(fresh);
  expect(await demo.call("stop_zapret")).toMatchObject(fresh);
  expect(await demo.call("download_zapret")).toMatchObject({
    available: true, version: "2.0.0", running: false, strategies: expect.arrayContaining(["ALT12"]),
  });
  await expect(demo.call("open_zapret_folder")).resolves.toBeUndefined();
  await expect(demo.call("start_zapret", { ...options, discord: false })).rejects.toThrow("zapret_start_failed");
  await expect(demo.call("start_zapret", { ...options, strategy: "gone" })).rejects.toThrow("zapret_strategy_missing");
  expect(await demo.call("start_zapret", options)).toMatchObject({
    running: true, owned: true, active_strategy: "ALT12",
  });
  expect(await demo.call("check_zapret_update")).toMatchObject({ version: "2.0.0", latest: "2.0.1" });
  await expect(demo.call("download_zapret")).rejects.toThrow("zapret_stop_first");
  expect(await demo.call("stop_zapret")).toMatchObject({ running: false, owned: false, active_strategy: null });
  expect(await demo.call("download_zapret")).toMatchObject({ running: false, version: "2.0.1" });
  expect(await demo.call("start_zapret", { ...options, strategy: "ALT2" })).toMatchObject({ active_strategy: "ALT2" });
});

test("Zapret removal requires a stopped demo session and keeps preferences without reinstalling", async () => {
  const demo = new DemoBackend();
  await demo.call("download_zapret");
  await demo.call("set_zapret_auto_vpn", { enabled: true });
  await demo.call("set_zapret_auto_update", { enabled: false });
  await demo.call("start_zapret", { discord: true, strategy: "ALT1" });
  await expect(demo.call("uninstall_zapret")).rejects.toThrow("zapret_stop_required");
  await demo.call("stop_zapret");
  demo.editZapretRules("Discord.txt");
  const removed = {
    available: false, running: false, owned: false, version: "", strategies: [],
    auto_vpn: true, auto_update: false, active_strategy: null, rules_changed: [],
  };
  expect(await demo.call("uninstall_zapret")).toMatchObject(removed);
  expect(await demo.call("check_zapret_update")).toMatchObject(removed);
  expect(await demo.call("zapret_status")).toMatchObject(removed);
  expect(await demo.call("download_zapret")).toMatchObject({ available: true, auto_vpn: true, auto_update: false });
});

test("Zapret rule changes survive checks and restarts until explicit repair", async () => {
  const demo = new DemoBackend();
  const options = { discord: true, youtube: false, strategy: "ALT12" };
  await demo.call("download_zapret");
  await demo.call("start_zapret", options);
  demo.editZapretRules("YouTube.txt");
  expect(await demo.call("zapret_status")).toMatchObject({ rules_restart: false });
  demo.editZapretRules("Discord.txt", "general-ALT12.txt");
  const changed = { rules_changed: ["Discord.txt", "general-ALT12.txt"] };
  expect(await demo.call("check_zapret_update")).toMatchObject({ ...changed, rules_restart: true });
  await expect(demo.call("repair_zapret_rules")).rejects.toThrow("zapret_stop_first");
  await demo.call("stop_zapret");
  expect(await demo.call("start_zapret", options)).toMatchObject({ ...changed, rules_restart: false });
  await demo.call("stop_zapret");
  expect(await demo.call("repair_zapret_rules")).toMatchObject({
    rules_changed: [], rules_restart: false, version: "2.0.0", latest: "2.0.1",
  });
});

test("production cannot enable the demo backend using the environment flag", async () => {
  vi.stubEnv("DEV", false);
  vi.stubEnv("VITE_SBP_DEMO", "1");
  const { call, demoEnabled } = await import("./api");
  const { invoke } = await import("@tauri-apps/api/core");
  expect(demoEnabled).toBe(false);
  expect(await call("initialize")).toBe("native");
  expect(invoke).toHaveBeenCalledOnce();
});
