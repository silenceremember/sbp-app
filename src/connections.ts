import type { Library, Profile, Subscription } from "./api";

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
