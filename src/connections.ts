import type { Library, Profile, Runtime, Subscription, TestKind, TestResults } from "./api";
import { formatMbps } from "./trafficSize";

export const slowHttpsMs = 1000;

export function httpsDelay(
  id: string,
  runtime: Pick<Runtime, "state" | "profile_id" | "latency_ms">,
  tests: TestResults,
) {
  const live = runtime.state === "connected" && runtime.profile_id === id;
  const manual = tests[id]?.delay;
  const ms = live ? runtime.latency_ms : manual?.ok ? manual.latency_ms : null;
  return { live, ms };
}

type ProfileMeasurement = {
  kind: TestKind;
  label: string;
  value: string;
  failed: boolean;
  error?: string | null;
};

// On narrow screens the three measurement columns are hidden. Only show
// readings for this row's protocol, using the same live HTTPS value as desktop.
export function profileMeasurements(
  delay: ReturnType<typeof httpsDelay>,
  tests?: TestResults[string],
): ProfileMeasurement[] {
  const readings: ProfileMeasurement[] = [];
  if (!delay.live && !tests) return readings;
  for (const kind of ["tcp", "delay", "speed"] as const) {
    const live = kind === "delay" && delay.live;
    const result = live ? undefined : tests?.[kind];
    if (!live && !result) continue;
    const reading = kind === "delay" ? delay.ms : kind === "tcp" ? result?.latency_ms : result?.mbps;
    const unavailable = result?.error === "tcp_test_not_applicable";
    const failed = result?.ok === false || reading == null;
    let value: string;
    if (unavailable) value = "Недоступно";
    else if (failed) value = live ? "Нет ответа" : "Ошибка";
    else if (kind === "speed") value = formatMbps(reading);
    else value = reading + " мс";
    readings.push({
      kind,
      label: kind === "delay" ? "HTTPS" : kind === "tcp" ? "TCP" : "Скорость",
      value,
      failed: failed && !unavailable,
      error: result?.error,
    });
  }
  return readings;
}

export function compareDelay(left: number | null, right: number | null, reverse: boolean) {
  if (left === null) return right === null ? 0 : 1;
  if (right === null) return -1;
  return reverse ? right - left : left - right;
}

// The panel reserves this exact RFC3339 timestamp for unlimited subscriptions.
// Localizing it as a date would even roll into year 10000 east of UTC.
const unlimitedSubscriptionExpiry = "9999-12-31T23:59:59Z";

export function subscriptionExpiry(value: string, now = Date.now()) {
  if (value === unlimitedSubscriptionExpiry) return { label: "Бессрочно", state: "" };
  const end = Date.parse(value);
  if (!Number.isFinite(end)) return { label: "", state: "" };
  return {
    label: `до ${new Date(end).toLocaleDateString("ru")}`,
    state: end <= now ? "expired" : end - now < 7 * 86400000 ? "expiring" : "",
  };
}
export type ServerNode = { key: string; label: string; profiles: Profile[] };
type ProtocolPick = Pick<Profile, "id" | "protocol" | "transport" | "tls">;
export type ProtocolPicks = Record<string, ProtocolPick>;
export const PICKS_STORAGE = "sbp.protocol-picks.v1";

function protocolRank(p: Profile) {
  if (p.premium_country) return p.protocol === "amneziawg" ? 0 : 1;
  if (p.protocol === "vless" && p.transport?.toLowerCase() === "xhttp") return 0;
  if (p.protocol === "amneziawg") return 1;
  if (p.protocol === "bypass-bitrix") return 2;
  if (p.protocol === "bypass-telemost") return 3;
  return 4;
}

// Avoid copying server names, hosts or subscription addresses into UI storage.
function pickKey(server: ServerNode) {
  let hash = 2166136261;
  for (let i = 0; i < server.key.length; i++)
    hash = Math.imul(hash ^ server.key.charCodeAt(i), 16777619);
  return (hash >>> 0).toString(36);
}

export function readProtocolPicks(): ProtocolPicks {
  try {
    const data = JSON.parse(localStorage.getItem(PICKS_STORAGE) ?? "{}");
    if (data && typeof data === "object" && !Array.isArray(data))
      return Object.fromEntries(Object.entries(data).filter(([, p]) =>
        p && typeof p === "object" && "id" in p && typeof p.id === "string" &&
        "protocol" in p && typeof p.protocol === "string")) as ProtocolPicks;
  } catch { /* Storage is optional. */ }
  return {};
}

export function rememberProtocol(picks: ProtocolPicks, server: ServerNode, profile: Profile) {
  const key = pickKey(server);
  const { id, protocol, transport, tls } = profile;
  const old = picks[key];
  if (old?.id === id && old.protocol === protocol && old.transport === transport && old.tls === tls)
    return picks;
  return { ...picks, [key]: { id, protocol, transport, tls } };
}

export function preferredProtocol(server: ServerNode, picks: ProtocolPicks, selected?: string | null, active?: string | null) {
  const pick = picks[pickKey(server)];
  return server.profiles.find((p) => p.id === selected)
    // A managed Premium ID moves to the currently issued protocol.
    ?? server.profiles.find((p) => p.id === pick?.id && (!p.premium_country || p.protocol === pick.protocol))
    ?? server.profiles.find((p) => p.id === active)
    ?? matchingProtocol(server, pick);
}

export function matchingProtocol(server: ServerNode, selected?: ProtocolPick): Profile {
  const candidates = server.profiles.filter((p) => p.protocol === selected?.protocol);
  const sameTransport = candidates.filter((p) => p.transport === selected?.transport);
  return sameTransport.find((p) => p.tls === selected?.tls)
    ?? sameTransport[0]
    ?? candidates[0]
    ?? server.profiles[0];
}
export function protocolLabels(sections: ConnectionSection[]) {
  const labels = new Map<string, string>();
  for (const section of sections) {
    for (const server of section.servers) {
      const counts = new Map<string, number>();
      for (const p of server.profiles) {
        // Country chips must not change their names when a profile is issued.
        const transport = p.premium_country ? undefined : p.transport?.toLowerCase();
        const protocol = p.protocol_hint ?? p.protocol;
        let label = protocol === "amneziawg" ? "AWG" : protocol.replace(/^bypass-/, "").toUpperCase();
        if (protocol === "vless" && transport === "xhttp") label = "XHTTP";
        else if (transport && !["tcp", "udp", "webrtc"].includes(transport) && transport.toUpperCase() !== label)
          label += " " + transport.toUpperCase();
        const sequence = (counts.get(label) ?? 0) + 1;
        counts.set(label, sequence);
        labels.set(p.id, sequence === 1 ? label : `${label} ${sequence}`);
      }
    }
  }
  return labels;
}
export type ConnectionSection = {
  key: string;
  label: string;
  subscription?: Subscription;
  servers: ServerNode[];
};
export function profileGroup(profile: Profile): string {
  const name = profile.group?.trim();
  return !name || (!profile.source && ["Личные", "Без группы"].includes(name))
    ? "Без группы"
    : name;
}
export function connectionSections(
  library: Library,
  profiles: Profile[],
): ConnectionSection[] {
  const sections: ConnectionSection[] = (library.subscriptions || []).map(
    (subscription) => ({
      key: subscription.id,
      label: subscription.name,
      subscription,
      servers: [],
    }),
  );
  const groups = new Map<string, ConnectionSection>([
    [
      "Без группы",
      { key: "group:ungrouped", label: "Без группы", servers: [] },
    ],
  ]);
  function personalGroup(profile: Profile) {
    const name = profileGroup(profile);
    let group = groups.get(name);
    if (!group) {
      // Keep persisted keys intact and reserve group:ungrouped for Без группы.
      const key = name === "ungrouped" ? "named:ungrouped" : "group:" + name;
      group = { key, label: name, servers: [] };
      groups.set(name, group);
    }
    return group;
  }
  const subscriptionIds = new Set(
    (library.subscriptions || []).map((s) => s.id),
  );
  for (const profile of library.profiles) {
    if (profile.source && subscriptionIds.has(profile.source)) continue;
    personalGroup(profile);
  }
  for (const profile of profiles) {
    const section = sections.find((s) => s.key === profile.source) ?? personalGroup(profile);
    const nodeName = section.subscription?.kind === "external" && profile.name.trim();
    const label = nodeName || profile.server_label || profile.server || profile.name;
    const key = JSON.stringify([
      section.key,
      profile.premium_country || profile.server_label || profile.server || profile.id,
    ]);
    let server = section.servers.find((s) => s.key === key);
    if (!server) {
      server = { key, label, profiles: [] };
      section.servers.push(server);
    }
    server.profiles.push(profile);
  }
  sections.push(
    ...[...groups.values()].filter(
      (s) => s.key === "group:ungrouped" || s.servers.length,
    ),
  );
  for (const section of sections)
    for (const server of section.servers)
      server.profiles.sort((a, b) => protocolRank(a) - protocolRank(b));
  return sections;
}

export function connectionName(profile: Profile): string {
  const label = profile.server_label;
  if (!label) return profile.name;
  if (profile.name.startsWith(label + ": "))
    return profile.name.slice(label.length + 2);
  if (profile.name.startsWith(label + " · "))
    return profile.name.slice(label.length + 3);
  if (profile.name.endsWith(" · " + label))
    return profile.name.slice(0, -label.length - 3);
  return profile.name;
}
