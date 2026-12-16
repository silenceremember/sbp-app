import { expect, test } from "vitest";
import { needsServiceProfile } from "./serviceRules";
import { DemoBackend } from "./demo";
import { defaultAdvanced, defaultServices, type Settings } from "./api";
import { serviceDomain, services, setServiceRule } from "./serviceRules";
import {
  applyQuickSettings,
  connectionSettingsChanged,
  mergeSettingsDraft,
  settingsChanged,
} from "./settingsChanges";

test("the local session starts and disconnects without installing a profile", async () => {
  const demo = new DemoBackend();
  await demo.call("demo_scenario", { scenario: "empty" });
  await demo.call("android_local", { enabled: true });
  expect(await demo.call("runtime_status")).toMatchObject({
    session_active: true, mode: "vpn", profile_id: "sbp.android.local",
  });
  expect(await demo.call("service_status")).toMatchObject({ local: true });
  await demo.call("disconnect");
  expect(await demo.call("runtime_status")).toMatchObject({ session_active: false });
  expect(await demo.call("library")).toMatchObject({ profiles: [] });
});

test("the local session never silently replaces explicit remote destinations", () => {
  expect(needsServiceProfile()).toBe(false);
  for (const mode of ["direct", "block", "auto", "byedpi", "inherit"])
    expect(needsServiceProfile(setServiceRule([], "telegram", mode))).toBe(false);
  for (const mode of ["proxy", "profile:abc"])
    expect(needsServiceProfile(setServiceRule([], "site_1", mode, "example.org"))).toBe(true);
});

test("local TCP routing is opt-in and unavailable for calls", () => {
  expect(setServiceRule([], "telegram_calls", "byedpi")).toEqual([]);
  expect(setServiceRule([], "discord_voice", "byedpi")).toEqual([]);
  for (const [id, domain] of [["telegram", ""], ["site_1", "example.org"]]) {
    expect(setServiceRule([], id, "byedpi", domain)).toEqual([
      { id, domain, mode: "byedpi", target: "" },
    ]);
  }
});

test("Android services have no implicit bypass, inherit removes the override", () => {
  expect(defaultServices.rules).toEqual([]);
  expect(defaultServices.app_mode).toBe("all");
  expect(defaultServices.remember_wifi).toBe(false);
  for (const [id] of services) {
    const specific = setServiceRule([], id, "profile:abc");
    expect(specific).toEqual([
      { id, domain: "", mode: "profile", target: "abc" },
    ]);
    const automatic = setServiceRule(specific, id, "auto");
    expect(automatic).toEqual([{ id, domain: "", mode: "auto", target: "" }]);
    expect(setServiceRule(automatic, id, "inherit")).toEqual([]);
  }
});

test("site rules store canonical DNS suffixes and reject local targets and URLs with secrets", () => {
  expect(serviceDomain(" https://EXAMPLE.org./ ")).toBe("example.org");
  expect(serviceDomain("пример.рф")).toBe("xn--e1afmkfd.xn--p1ai");
  for (const raw of [
    "",
    "localhost",
    "host.lan",
    "host.local",
    "a.internal",
    "a.home.arpa",
    "example.org/path",
    "example.org:8080",
    "user:key@example.org",
    "example.org?token",
    "1.1.1.1",
    "127.1",
    "0x7f.1",
    "[::1]",
    "a..com",
    "site.c",
    "-site.example",
  ])
    expect(serviceDomain(raw)).toBeNull();
});

test("Wi-Fi updates and quick mode changes do not overwrite unrelated draft fields", () => {
  const legacy: Settings = {
    updates: { automatic: true, download_automatically: true },
    connection_mode: "vpn",
    proxy_port: 10808,
    theme: "dark",
    language: "ru",
    test_url: "https://example.org/",
    dns: ["1.1.1.1"],
  };
  const saved = {
    ...legacy,
    advanced: { ...defaultAdvanced, services: defaultServices },
  };
  expect(settingsChanged(legacy, saved)).toBe(false);
  const known = {
    ...saved,
    advanced: {
      ...saved.advanced,
      services: {
        ...defaultServices,
        remember_wifi: true,
        rules: setServiceRule([], "discord", "proxy"),
      },
    },
  };
  const draft = {
    ...saved,
    theme: "light",
    advanced: {
      ...saved.advanced,
      services: {
        ...defaultServices,
        app_mode: "include" as const,
        apps: ["org.telegram.messenger"],
      },
    },
  };
  const next = mergeSettingsDraft(draft, saved, known);
  expect(next.theme).toBe("light");
  expect(next.advanced?.services).toEqual({
    ...known.advanced.services,
    app_mode: "include",
    apps: ["org.telegram.messenger"],
  });
  expect(
    applyQuickSettings(next, { routing_mode: "global" }).advanced?.services,
  ).toEqual(next.advanced?.services);
  expect(connectionSettingsChanged(saved, known)).toBe(true);
});
