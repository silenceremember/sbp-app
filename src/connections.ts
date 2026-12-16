import type { Library, Profile, Runtime, Subscription, TestKind, TestResults } from "./api";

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
    else if (kind === "speed") value = reading.toFixed(1).replace(".", ",") + " Mbps";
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

// Match the server's expiry/7-day warning logic; the date label never changes.
export function subscriptionExpiry(value: string, now = Date.now()) {
  const end = Date.parse(value);
  if (!Number.isFinite(end)) return { label: "", state: "" };
  return {
    label: `до ${new Date(end).toLocaleDateString("ru")}`,
    state: end <= now ? "expired" : end - now < 7 * 86400000 ? "expiring" : "",
  };
}
export type ServerNode = { key: string; label: string; profiles: Profile[] };
export function matchingProtocol(server: ServerNode, selected?: Profile): Profile {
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
        const transport = p.transport?.toLowerCase();
        let label = p.protocol === "amneziawg" ? "AWG" : p.protocol.replace(/^bypass-/, "").toUpperCase();
        if (p.protocol === "vless" && transport === "xhttp") label = "XHTTP";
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
  const subscriptionIds = new Set(
    (library.subscriptions || []).map((s) => s.id),
  );
  for (const profile of library.profiles) {
    if (profile.source && subscriptionIds.has(profile.source)) continue;
    const name = profileGroup(profile);
    if (!groups.has(name))
      groups.set(name, { key: "group:" + name, label: name, servers: [] });
  }
  for (const profile of profiles) {
    let section = sections.find((s) => s.key === profile.source);
    if (!section) {
      const name = profileGroup(profile);
      if (!groups.has(name))
        groups.set(name, { key: "group:" + name, label: name, servers: [] });
      section = groups.get(name)!;
    }
    const label = profile.server_label || profile.server || profile.name;
    const key = JSON.stringify([
      section.key,
      profile.server_label || profile.server || profile.id,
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
