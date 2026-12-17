import { describe, expect, it } from "vitest";
import { defaultAdvanced, defaultNetwork, type Settings } from "./api";
import { connectionSettingsChanged, settingsChanged, mergeSettingsDraft } from "./settingsChanges";
const saved = {
  proxy_port: 10808,
  auto_switch: true,
  theme: "dark",
  language: "ru",
  test_url: "https://example.test/",
  dns: ["1.1.1.1"],
} as Settings;
describe("settings change detection", () => {
  it("keeps Zapret off for older settings and tracks each service independently", () => {
    const withZapret = (discord: boolean, youtube: boolean, strategy = "ALT12") => ({
      ...saved,
      advanced: { ...defaultAdvanced, zapret: { discord, youtube, strategy } },
    });
    expect(settingsChanged(withZapret(false, false), saved)).toBe(false);
    expect(settingsChanged(withZapret(false, false, "ALT1"), saved)).toBe(true);
    expect(connectionSettingsChanged(withZapret(false, false, "ALT1"), saved)).toBe(false);
    for (const draft of [withZapret(true, false), withZapret(false, true)]) {
      expect(settingsChanged(draft, saved)).toBe(true);
      expect(connectionSettingsChanged(draft, saved)).toBe(true);
      expect(settingsChanged(draft, structuredClone(draft))).toBe(false);
    }
    const merged = mergeSettingsDraft(
      withZapret(true, false),
      withZapret(false, false),
      withZapret(false, true),
    );
    expect(merged.advanced?.zapret).toEqual({ discord: true, youtube: true, strategy: "ALT12" });
  });
  it("ignores the removed fallback preference from legacy settings", () => {
    const updated = { ...saved, auto_switch: false };
    expect(settingsChanged(updated, saved)).toBe(false);
    expect(connectionSettingsChanged(updated, saved)).toBe(false);
  });
  it("saves the profile check schedule without restarting the current connection", () => {
    const withSchedule = (minutes: number) => ({
      ...saved,
      advanced: { ...defaultAdvanced, network: { ...defaultNetwork, auto_check_minutes: minutes } },
    });
    expect(settingsChanged(withSchedule(0), saved)).toBe(false);
    for (const [current, previous] of [[15, 0], [30, 15], [0, 30]]) {
      expect(settingsChanged(withSchedule(current), withSchedule(previous))).toBe(true);
      expect(connectionSettingsChanged(withSchedule(current), withSchedule(previous))).toBe(false);
    }
  });
  it("reconnects for engine options and leaves presentation and speed tests alone", () => {
    const network = { ...defaultNetwork, speed_test_mib: 50, test_timeout_secs: 15 };
    const appearance = {
      ...saved,
      theme: "light",
      advanced: { ...defaultAdvanced, hotkey_show: "Ctrl+A", network },
    };
    expect(connectionSettingsChanged(appearance, saved)).toBe(false);
    for (const change of [
      { dns: ["9.9.9.9"] },
      { proxy_port: 10819 },
      { advanced: { ...defaultAdvanced, network: { ...network, tun_mtu: 1400 } } },
      { advanced: { ...defaultAdvanced, rules: [{ kind: "domain", value: "test", action: "direct" }] } },
    ]) {
      expect(connectionSettingsChanged({ ...saved, ...change }, saved)).toBe(true);
    }
  });
  it("ignores explicit defaults after reverting a network field", () => {
    const draft = {
      ...saved,
      advanced: {
        ...defaultAdvanced,
        network: { ...defaultNetwork, tun_mtu: 1500 },
      },
    };
    expect(settingsChanged(draft, saved)).toBe(true);
    draft.advanced.network.tun_mtu = defaultNetwork.tun_mtu;
    expect(settingsChanged(draft, saved)).toBe(false);
  });
  it("compares values rather than object key order", () => {
    expect(
      settingsChanged(
        {
          ...saved,
          updates: { automatic: true, download_automatically: true },
        },
        {
          ...saved,
          updates: { download_automatically: true, automatic: true },
        },
      ),
    ).toBe(false);
  });
  it("preserves rule priority and detects edits after a save", () => {
    const a = { kind: "domain", value: "a.test", action: "direct" as const };
    const b = { kind: "domain", value: "b.test", action: "block" as const };
    const draft = { ...saved, advanced: { ...defaultAdvanced, rules: [a, b] } };
    expect(
      settingsChanged(
        { ...draft, advanced: { ...draft.advanced, rules: [b, a] } },
        draft,
      ),
    ).toBe(true);
    expect(settingsChanged({ ...draft, proxy_port: 11080 }, draft)).toBe(true);
    expect(settingsChanged(structuredClone(draft), draft)).toBe(false);
  });
});

it("merges background changes without losing edited fields", () => {
  const original = {
    ...saved,
    advanced: { ...defaultAdvanced, network: { ...defaultNetwork } },
  };
  const draft = {
    ...original,
    advanced: {
      ...original.advanced,
      network: { ...defaultNetwork, tun_mtu: 1400 },
    },
  };
  const refreshed = {
    ...original,
    theme: "light",
    advanced: {
      ...original.advanced,
      network: { ...defaultNetwork, dns_direct: "9.9.9.9" },
    },
  };
  const next = mergeSettingsDraft(draft, original, refreshed);
  expect(next.theme).toBe("light");
  expect(next.advanced?.network?.tun_mtu).toBe(1400);
  expect(next.advanced?.network?.dns_direct).toBe("9.9.9.9");
});
