import { expect, test } from "vitest";
import { connectionSections, matchingProtocol, subscriptionExpiry } from "./connections";
import { DemoBackend } from "./demo";
import type { Library } from "./api";

test("switching servers keeps XHTTP when VLESS TCP is listed first", async () => {
  const lib = (await new DemoBackend().call("library")) as Library;
  const source = { ...lib.profiles[0], protocol: "vless", transport: "xhttp", tls: "reality" };
  const server = {
    key: "next",
    label: "Next",
    profiles: [
      { ...source, id: "tcp", transport: "tcp" },
      { ...source, id: "tls", tls: "tls" },
      { ...source, id: "reality" },
    ],
  };
  expect(matchingProtocol(server, source).id).toBe("reality");
  expect(matchingProtocol(server, { ...source, tls: "" }).id).toBe("tls");
  expect(matchingProtocol(server, undefined).id).toBe("tcp");
});

test("expiry keeps a single date format and warns only inside the next seven days", () => {
  const now = Date.parse("2030-01-15T12:00:00Z");
  const date = (offset: number) => new Date(now + offset).toISOString();
  const week = 7 * 86400000;
  expect(subscriptionExpiry(date(-1), now).state).toBe("expired");
  expect(subscriptionExpiry(date(0), now).state).toBe("expired");
  expect(subscriptionExpiry(date(1), now).state).toBe("expiring");
  expect(subscriptionExpiry(date(week - 1), now).state).toBe("expiring");
  expect(subscriptionExpiry(date(week), now).state).toBe("");
  for (const offset of [-1, 1, week])
    expect(subscriptionExpiry(date(offset), now).label).toMatch(/^до /);
  expect(subscriptionExpiry("", now)).toEqual({ label: "", state: "" });
  expect(subscriptionExpiry("not-a-date", now)).toEqual({
    label: "",
    state: "",
  });
});
test("SBP server labels unite protocols with different endpoint hosts without mixing subscriptions", async () => {
  const lib = (await new DemoBackend().call("library")) as Library;
  const vless = {
    ...lib.profiles[0],
    id: "vless",
    source: "demo-main",
    server_label: "Sofia",
    server: "192.0.2.1",
  };
  const telemost = {
    ...vless,
    id: "telemost",
    server: "telemost.example.invalid",
    protocol: "bypass-telemost",
  };
  const other = { ...telemost, id: "other", source: "demo-reserve" };
  const sections = connectionSections(lib, [vless, telemost, other]);
  expect(sections[0].servers).toHaveLength(1);
  expect(sections[0].servers[0].profiles.map((p) => p.id)).toEqual([
    "vless",
    "telemost",
  ]);
  expect(sections[1].servers[0].profiles.map((p) => p.id)).toEqual(["other"]);
  expect(sections.find((s) => s.key === "demo-expired")?.servers).toEqual([]);
});
test("personal profiles remain available and old summaries fall back to endpoint address", async () => {
  const lib = (await new DemoBackend().call("library")) as Library;
  const p = { ...lib.profiles[0], source: null, server_label: undefined };
  const sections = connectionSections(lib, [p]);
  const personal = sections.find((s) => s.key === "group:" + p.group)!;
  expect(personal.servers[0].label).toBe(p.server);
  expect(personal.servers[0].profiles[0].id).toBe(p.id);
});

test("personal groups remain distinct even when their servers share an address", async () => {
  const lib = (await new DemoBackend().call("library")) as Library;
  const a = { ...lib.profiles[0], source: null, group: "Work" };
  const b = { ...a, id: "other", group: "Personal" };
  const result = connectionSections(lib, [a, b]).filter((s) => !s.subscription);
  expect(result.map((s) => s.label)).toEqual([
    "Без группы",
    "Work",
    "Personal",
  ]);
  expect(result[1].servers[0].profiles).toHaveLength(1);
});

test("ungrouped section always exists and receives only unassigned or legacy default profiles", async () => {
  const lib = (await new DemoBackend().call("library")) as Library;
  expect(
    connectionSections(lib, []).find((s) => s.key === "group:ungrouped")
      ?.servers,
  ).toEqual([]);
  const p = { ...lib.profiles[0], source: null };
  const result = connectionSections(lib, [
    { ...p, id: "empty", group: "" },
    { ...p, id: "old", group: "Личные" },
    { ...p, id: "new", group: "Без группы" },
    { ...p, id: "work", group: "Work" },
  ]);
  expect(
    result
      .find((s) => s.key === "group:ungrouped")
      ?.servers.flatMap((s) => s.profiles.map((p) => p.id)),
  ).toEqual(["empty", "old", "new"]);
  expect(
    result.find((s) => s.label === "Work")?.servers[0].profiles[0].id,
  ).toBe("work");
});
