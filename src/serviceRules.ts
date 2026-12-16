import type { ServiceRule } from "./api";

export const localServiceId = "sbp.android.local";

export function needsServiceProfile(rules: ServiceRule[] = []) {
  return rules.some(rule => rule.mode === "proxy" || rule.mode === "profile");
}

export const services = [
  ["telegram", "Telegram"],
  ["telegram_calls", "Звонки Telegram"],
  ["discord", "Discord"],
  ["discord_voice", "Голос Discord"],
  ["youtube", "YouTube"],
  ["chatgpt", "ChatGPT"],
  ["instagram", "Instagram"],
  ["spotify", "Spotify"],
] as const;

export function supportsByeDpi(id: string) {
  return id !== "telegram_calls" && id !== "discord_voice";
}

// Keep only a DNS suffix. Never persist credentials, URL paths or query strings.
export function serviceDomain(input: string): string | null {
  const raw = input
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\.?\/?$/, "");
  if (!raw || /[\s\/:@?#%\\]/.test(raw)) return null;
  try {
    const host = new URL("https://" + raw).hostname;
    if (
      host.length > 253 ||
      !/\.[a-z][a-z0-9-]+$/.test(host) ||
      /\.(internal|lan|local|localhost|home\.arpa)$/.test(host)
    )
      return null;
    return host
      .split(".")
      .every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
      ? host
      : null;
  } catch {
    return null;
  }
}

export function setServiceRule(
  rules: ServiceRule[],
  id: string,
  value: string,
  domain = "",
) {
  const target = value.startsWith("profile:") ? value.slice(8) : "";
  const mode = target ? "profile" : value;
  if (mode === "inherit") return rules.filter((rule) => rule.id !== id);
  if (mode === "byedpi" && !supportsByeDpi(id)) return rules;
  if (
    mode !== "byedpi" &&
    mode !== "auto" &&
    mode !== "direct" &&
    mode !== "proxy" &&
    mode !== "block" &&
    mode !== "profile"
  )
    return rules;
  const next: ServiceRule = { id, domain, mode, target };
  if (!rules.some((rule) => rule.id === id)) return [...rules, next];
  return rules.map((rule) => (rule.id === id ? next : rule));
}
