import { expect, test } from "vitest";
import { compareDelay, connectionSections, httpsDelay, matchingProtocol, preferredProtocol, rememberProtocol, profileMeasurements, subscriptionExpiry } from "./connections";
import { DemoBackend } from "./demo";
import type { Library, TestResults } from "./api";

test("live HTTPS never falls back to a manual value or leaks into another profile", () => {
  const manual = { kind: "delay" as const, ok: true, latency_ms: 3274, mbps: null, bytes: 0, error: null, tested_at: 1 };
  const tests: TestResults = { awg: { delay: manual }, room: { delay: { ...manual, latency_ms: 900 } } };
  const session = { state: "connected", profile_id: "awg", latency_ms: 50 };
  expect(httpsDelay("awg", session, tests)).toEqual({ live: true, ms: 50 });
  expect(httpsDelay("awg", { ...session, latency_ms: null }, tests)).toEqual({ live: true, ms: null });
  expect(httpsDelay("room", session, tests)).toEqual({ live: false, ms: 900 });
  expect(httpsDelay("other", session, tests)).toEqual({ live: false, ms: null });
  expect(httpsDelay("awg", { ...session, state: "failed" }, tests)).toEqual({ live: false, ms: 3274 });
});

test("HTTPS sorting leaves absent readings last in either direction", () => {
  const readings = [null, 90, 0, null, 51];
  expect(readings.sort((a,b) => compareDelay(a,b,false))).toEqual([0,51,90,null,null]);
  expect(readings.sort((a,b) => compareDelay(a,b,true))).toEqual([90,51,0,null,null]);
});

test("narrow profiles only show available readings and never repeat HTTPS", () => {
  const idle = { live: false, ms: null };
  expect(profileMeasurements(idle)).toEqual([]);
  expect(profileMeasurements(idle, {})).toEqual([]);
  const tcp = { kind: "tcp" as const, ok: true, latency_ms: 0, mbps: null, bytes: 0, error: null, tested_at: 1 };
  const results: TestResults[string] = {
    tcp,
    delay: { ...tcp, kind: "delay", latency_ms: 950 },
    speed: { ...tcp, kind: "speed", mbps: 85.6 },
  };
  const live = profileMeasurements({ live: true, ms: 40 }, results);
  expect(live.map(({ label, value }) => [label, value])).toEqual([
    ["TCP", "0 мс"], ["HTTPS", "40 мс"], ["Скорость", "85,6 Mbps"],
  ]);
  expect(profileMeasurements({ live: true, ms: null }, results)[1])
    .toMatchObject({ label: "HTTPS", value: "Нет ответа", failed: true });
});

test("narrow profiles distinguish test failures from unsupported TCP tests", () => {
  const failed = { ok: false, latency_ms: null, mbps: null, bytes: 0, error: "connection_probe_failed", tested_at: 1 };
  const results = profileMeasurements({ live: false, ms: null }, {
    tcp: { ...failed, kind: "tcp", error: "tcp_test_not_applicable" },
    delay: { ...failed, kind: "delay" },
    speed: { ...failed, kind: "speed" },
  });
  expect(results).toMatchObject([
    { kind: "tcp", value: "Недоступно", failed: false },
    { kind: "delay", value: "Ошибка", failed: true },
    { kind: "speed", value: "Ошибка", failed: true },
  ]);
});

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

test("the panel's unlimited marker never becomes a local calendar date", () => {
  expect(subscriptionExpiry("9999-12-31T23:59:59Z")).toEqual({
    label: "Бессрочно",
    state: "",
  });
  expect(subscriptionExpiry("2099-12-31T23:59:59Z").label).toMatch(/^до /);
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
test("external groups stay separate and show node names alongside their real endpoints", async () => {
  const lib = (await new DemoBackend().call("library")) as Library;
  lib.subscriptions = ["first", "second"].map(id => ({
    ...lib.subscriptions[0], id, kind: "external" as const, name: "SUB",
  }));
  const node = {
    ...lib.profiles[0], name: "Lisbon", source: "first",
    server: "node.example.test", server_label: "node.example.test",
  };
  const [first, second] = connectionSections(lib, [
    node, { ...node, source: "second", id: "other", name: "Porto" },
  ]);
  expect(first.servers[0].label).toBe("Lisbon");
  expect(first.servers[0].profiles[0].server).toBe("node.example.test");
  expect(second.servers[0].label).toBe("Porto");
  expect(first.servers[0].key).not.toBe(second.servers[0].key);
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

test("a group named ungrouped cannot share selection or folds with the default group", async () => {
  const lib = (await new DemoBackend().call("library")) as Library;
  const personal = { ...lib.profiles[0], source: null, group: "" };
  const named = { ...personal, id: "named", group: "ungrouped" };
  const profiles = [personal, named];
  const library = { ...lib, subscriptions: [], profiles };
  const [base, custom] = connectionSections(library, profiles);
  expect(base.key).toBe("group:ungrouped");
  expect(custom.key).not.toBe(base.key);
  expect(custom.servers[0].key).not.toBe(base.servers[0].key);
  expect(connectionSections(library, [personal]).map((s) => s.key)).toEqual([base.key]);
  expect(connectionSections(library, [named])[1].key).toBe(custom.key);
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

test("protocol priority is stable and a remembered profile belongs only to its own server", async () => {
  const lib = (await new DemoBackend().call("library")) as Library;
  const sample = { ...lib.profiles[0], server_label: "West", source: null, group: "" };
  const make = (id: string, protocol: string, transport: string) => ({...sample, id, protocol, transport});
  const profiles = [
    make("first", "trojan", "tcp"), make("room", "bypass-telemost", "webrtc"),
    make("awg1", "amneziawg", "udp"), make("web", "vless", "ws"),
    make("call", "bypass-bitrix", "webrtc"), make("awg2", "amneziawg", "udp"),
    make("x", "vless", "XHTTP"),
  ];
  const section = connectionSections(lib, profiles).find(s => s.key === "group:ungrouped")!;
  const server = section.servers[0];
  expect(server.profiles.map(p => p.id)).toEqual(["x", "awg1", "awg2", "call", "room", "first", "web"]);
  const picks = rememberProtocol({}, server, profiles[5]);
  expect(JSON.stringify(picks)).not.toContain("West");
  expect(preferredProtocol(server, picks).id).toBe("awg2");
  expect(preferredProtocol({ ...server, key: "other" }, picks).id).toBe("x");
  expect(preferredProtocol(server, picks, "room").id).toBe("room");
  const refreshed = server.profiles.map(p => ({...p, id: "new-" + p.id}));
  expect(preferredProtocol({...server, profiles: refreshed}, picks).id).toBe("new-awg1");
  expect(preferredProtocol({...server, profiles: [profiles[0]]}, picks).id).toBe("first");
});
