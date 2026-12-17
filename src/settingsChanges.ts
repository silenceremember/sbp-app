import { defaultAdvanced, defaultNetwork, defaultZapret, defaultServices, type Settings } from "./api";

export type QuickSettingsPatch = Pick<Partial<Settings>, "connection_mode" | "system_proxy"> & {
  routing_mode?: NonNullable<Settings["advanced"]>["routing_mode"];
};

// Bottom controls only persist these leaves, never an entire settings draft.
export function applyQuickSettings(settings: Settings, patch: QuickSettingsPatch): Settings {
  const { routing_mode, ...connection } = patch;
  return {
    ...settings,
    ...connection,
    ...(routing_mode === undefined ? {} : {
      advanced: { ...defaultAdvanced, ...settings.advanced, routing_mode },
    }),
  };
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, v]) => v !== undefined)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => [k, canonical(v)]),
    );
  return value;
}
function normalized(settings: Settings) {
  return canonical({
    ...settings,
    // Older backups may still carry the retired global fallback flag.
    auto_switch: false,
    connection_mode: settings.connection_mode ?? "proxy",
    system_proxy: settings.system_proxy ?? false,
    speed_test_url:
      settings.speed_test_url ||
      "https://speed.cloudflare.com/__down?bytes=10000000",
    updates: {
      automatic: settings.updates?.automatic ?? true,
      download_automatically: settings.updates?.download_automatically ?? true,
      install_on_exit: settings.updates?.install_on_exit ?? false,
    },
    advanced: {
      ...defaultAdvanced,
      bypass_lan: false,
      block_ads: false,
      default_route: "proxy",
      ...settings.advanced,
      services: { ...defaultServices, ...settings.advanced?.services },
      zapret: { ...defaultZapret, ...settings.advanced?.zapret },
      network: { ...defaultNetwork, ...settings.advanced?.network },
    },
  });
}
export function settingsChanged(current: Settings, saved: Settings): boolean {
  return (
    JSON.stringify(normalized(current)) !== JSON.stringify(normalized(saved))
  );
}

// Keep presentation, update preferences, shortcuts and scheduled checks out of a
// live session restart. The connection health URL is used by the running engine.
export function connectionSettingsChanged(current: Settings, saved: Settings) {
  const runtimeSettings = (value: Settings) => {
    const advanced = { ...defaultAdvanced, ...value.advanced };
    const network = { ...defaultNetwork, ...advanced.network };
    return {
      ...saved,
      connection_mode: value.connection_mode,
      system_proxy: value.system_proxy,
      proxy_port: value.proxy_port,
      dns: value.dns,
      test_url: value.test_url,
      advanced: {
        ...advanced,
        // The strategy belongs to the explicit Zapret launch, not the VPN session.
        zapret: { ...defaultZapret, ...advanced.zapret, strategy: defaultZapret.strategy },
        hotkey_show: "",
        hotkey_toggle: "",
        network: { ...network, auto_check_minutes: 0, test_timeout_secs: 0, speed_test_mib: 0 },
      },
    };
  };
  return settingsChanged(runtimeSettings(current), runtimeSettings(saved));
}

// Refresh saved data without replacing locally edited leaves (including rules).
export function mergeSettingsDraft(
  draft: Settings,
  previous: Settings,
  saved: Settings,
): Settings {
  if (!settingsChanged(draft, previous)) return saved;
  function merge(current: unknown, before: unknown, next: unknown): unknown {
    if (
      JSON.stringify(canonical(current)) === JSON.stringify(canonical(before))
    )
      return next;
    if (current && typeof current === "object" && !Array.isArray(current)) {
      const a = current as Record<string, unknown>,
        b = (before ?? {}) as Record<string, unknown>,
        c = (next ?? {}) as Record<string, unknown>;
      return Object.fromEntries(
        [...new Set([...Object.keys(a), ...Object.keys(c)])].map((k) => [
          k,
          merge(a[k], b[k], c[k]),
        ]),
      );
    }
    return current;
  }
  return merge(draft, previous, saved) as Settings;
}
