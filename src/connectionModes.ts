import type { Settings } from "./api";

export type ConnectionMode = "manual" | "system" | "vpn";
type ModeSettings = Pick<Settings, "connection_mode" | "system_proxy">;

// Old settings may retain the proxy flag while TUN is active. Match the runtime,
// which only applies the Windows proxy in proxy mode.
export function connectionMode(settings?: ModeSettings | null): ConnectionMode {
  if (settings?.connection_mode === "vpn") return "vpn";
  return settings?.system_proxy ? "system" : "manual";
}

export function connectionModeSettings(mode: ConnectionMode): ModeSettings {
  return {
    connection_mode: mode === "vpn" ? "vpn" : "proxy",
    system_proxy: mode === "system",
  };
}

export const routingModes = {
  rules: {
    label: "По правилам маршрутизации",
    hint: "Правила выбирают сервер, прямое подключение или блокировку для каждого соединения. Настройте их в разделе «Маршрутизация».",
  },
  global: {
    label: "Весь трафик через сервер",
    hint: "Трафик, поступивший в SBP, идёт через выбранный сервер. Правила маршрутизации не применяются. Исключения системного прокси Windows сохраняются.",
  },
  direct: {
    label: "Весь трафик напрямую",
    hint: "Трафик, поступивший в SBP, идёт напрямую, без VPN-сервера. Правила маршрутизации не применяются.",
  },
} as const;
