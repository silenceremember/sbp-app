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

test("production cannot enable the demo backend using the environment flag", async () => {
  vi.stubEnv("DEV", false);
  vi.stubEnv("VITE_SBP_DEMO", "1");
  const { call, demoEnabled } = await import("./api");
  const { invoke } = await import("@tauri-apps/api/core");
  expect(demoEnabled).toBe(false);
  expect(await call("initialize")).toBe("native");
  expect(invoke).toHaveBeenCalledOnce();
});
