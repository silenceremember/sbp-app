import {
  defaultAdvanced,
  defaultNetwork,
  type Settings,
  type NetworkSettings,
} from "./api";
import { connectionMode, connectionModeSettings } from "./connectionModes";

const networkFields: Record<string, (keyof NetworkSettings)[]> = {
  general: ["auto_check_minutes", "test_timeout_secs", "speed_test_mib"],
  proxy: ["lan_enabled", "lan_port", "lan_username", "lan_password", "proxy_bypass", "proxy_bypass_local"],
  tun: ["tun_mtu", "tun_stack", "tun_auto_route", "tun_strict_route", "tun_ipv6"],
  engine: ["sniff", "log_level", "tls_fingerprint"],
  dns: ["dns_remote", "dns_direct", "dns_bootstrap", "dns_hosts", "dns_disable_cache", "dns_block_https"],
};

// A reset edits only the parameters exposed by one section. Quick selections,
// subscriptions, per-app routes, Windows permissions and live state stay put.
export function resetSettingsSection(
  draft: Settings, section: string, factory: Settings, automaticMode: "system" | "vpn" | null,
): Settings | null {
  const { network: savedDefaults, ...base } = factory.advanced ?? defaultAdvanced;
  const defaults = { ...defaultNetwork, ...savedDefaults };
  const advanced = { ...defaultAdvanced, ...draft.advanced };
  const fields = networkFields[section];
  if (fields) {
    const network = { ...defaultNetwork, ...advanced.network };
    const reset = <K extends keyof NetworkSettings>(key: K) => { network[key] = defaults[key]; };
    fields.forEach(reset);
    advanced.network = network;
  }
  switch (section) {
    case "general":
      return {
        ...draft, advanced,
        // The manual proxy option is Windows-only. Turning it off restores the
        // last quick selection, just like toggling that option by hand.
        ...(automaticMode && connectionMode(draft) === "manual" ? connectionModeSettings(automaticMode) : {}),
        proxy_port: factory.proxy_port, theme: factory.theme,
        speed_test_url: factory.speed_test_url, test_url: factory.test_url,
      };
    case "proxy":
    case "tun":
    case "engine":
      return { ...draft, advanced };
    case "routing":
      return { ...draft, advanced: {
        ...advanced, rules: [...base.rules], block_ads: base.block_ads,
        bypass_lan: base.bypass_lan, default_route: base.default_route,
      } };
    case "dns":
      return { ...draft, dns: [...factory.dns], advanced: {
        ...advanced, dns_mode: base.dns_mode, dns_strategy: base.dns_strategy,
      } };
    case "templates":
      return { ...draft, advanced: {
        ...advanced, xray_template: base.xray_template, singbox_template: base.singbox_template,
      } };
    case "hotkeys":
      return { ...draft, advanced: {
        ...advanced, hotkey_show: base.hotkey_show, hotkey_toggle: base.hotkey_toggle,
      } };
    case "updates":
      return { ...draft, updates: { ...factory.updates } };
    case "zapret":
      return { ...draft, advanced: { ...advanced, zapret: base.zapret } };
    default:
      return null;
  }
}
