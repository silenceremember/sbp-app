import { describe, expect, it } from "vitest";
import { defaultAdvanced, defaultNetwork, type Settings } from "./api";
import { settingsChanged } from "./settingsChanges";
import { resetSettingsSection } from "./settingsReset";

// Deliberately use non-standard factory values to catch hard-coded UI defaults.
const factory: Settings = {
  proxy_port: 11808, test_url: "https://test.example", speed_test_url: "https://speed.example",
  theme: "system", language: "ru", dns: ["192.0.2.1"],
  connection_mode: "proxy", system_proxy: true,
  updates: { automatic: true, download_automatically: true, install_on_exit: false },
  advanced: {
    ...defaultAdvanced, block_ads: false, bypass_lan: false, default_route: "proxy",
    network: { ...defaultNetwork, tun_mtu: 1350 },
  },
};
const draft: Settings = {
  ...factory, theme: "light", proxy_port: 11438, connection_mode: "vpn", system_proxy: false,
  test_url: "https://old.example", speed_test_url: "https://download.example", dns: ["192.0.2.2"],
  updates: { automatic: false, download_automatically: false, install_on_exit: true },
  advanced: {
    ...factory.advanced!, routing_mode: "global", hotkey_toggle: "Alt+X", hotkey_show: "Alt+Y",
    xray_template: '{"test":1}', singbox_template: '{"test":2}', block_ads: true, bypass_lan: true, default_route: "direct",
    dns_mode: "direct", dns_strategy: "ipv6_only", rules: [{ kind: "domain", action: "block", value: "news.example" }],
    zapret: { strategy: "other", youtube: true, discord: true },
    services: { apps: ["app.one"], app_mode: "include", rules: [], remember_wifi: true },
    network: {
      ...defaultNetwork, auto_check_minutes: 15, speed_test_mib: 8, test_timeout_secs: 5, tun_stack: "system", tun_mtu: 1400,
      lan_enabled: true, lan_port: 18764, lan_username: "example", lan_password: "example",
      dns_direct: "192.0.2.3", dns_hosts: "news.example 192.0.2.4", sniff: false, log_level: "debug",
    },
  },
};
describe("factory settings by category", () => {
  const keys = ["general", "proxy", "tun", "engine", "routing", "dns", "templates", "hotkeys", "updates", "zapret"];
  it.each(keys)("resets %s without losing other draft changes", section => {
    const before = structuredClone(draft);
    const result = resetSettingsSection(draft, section, factory, "system")!;
    expect(settingsChanged(result, before)).toBe(true);
    expect(resetSettingsSection(result, section, factory, "system")).toEqual(result);
    expect(result.connection_mode).toBe("vpn");
    expect(result.advanced?.routing_mode).toBe("global");
    expect(result.advanced?.services).toEqual(draft.advanced?.services);
    expect(result.advanced?.rules).toEqual(section === "routing" ? [] : draft.advanced?.rules);
    expect(result.advanced?.network?.tun_mtu).toBe(section === "tun" ? 1350 : 1400);
    expect(result.advanced?.network?.lan_enabled).toBe(section !== "proxy");
    expect(result.advanced?.network?.log_level).toBe(section === "engine" ? "warn" : "debug");
    expect(result.advanced?.network?.speed_test_mib).toBe(section === "general" ? 10 : 8);
    expect(result.advanced?.network?.auto_check_minutes).toBe(section === "general" ? 0 : 15);
    expect(result.dns).toEqual(section === "dns" ? factory.dns : draft.dns);
    expect(result.updates).toEqual(section === "updates" ? factory.updates : draft.updates);
    expect(result.advanced?.zapret).toEqual(section === "zapret" ? factory.advanced?.zapret : draft.advanced?.zapret);
    expect(draft).toEqual(before);
  });
  it("restores manual proxy to the previous quick mode only on Windows", () => {
    const manual: Settings = { ...draft, connection_mode: "proxy", system_proxy: false };
    expect(resetSettingsSection(manual, "general", factory, "vpn")).toMatchObject({ connection_mode: "vpn", system_proxy: false });
    expect(resetSettingsSection(manual, "general", factory, "system")).toMatchObject({ connection_mode: "proxy", system_proxy: true });
    expect(resetSettingsSection(manual, "general", factory, null)).toMatchObject({ connection_mode: "proxy", system_proxy: false });
  });
  it("does not offer a destructive reset on action-only pages", () => {
    for (const section of ["backup", "system", "unknown"])
      expect(resetSettingsSection(draft, section, factory, "vpn")).toBeNull();
  });
});
