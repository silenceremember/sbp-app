import { describe, expect, it, vi } from "vitest";
import { ConnectionJournal, engineText, type EngineEvent, type TrafficEvent } from "./journal";

const failed: EngineEvent = {
  id: 1,
  level: "error",
  time: 1735689600,
  engine: "Xray",
  protocol: "XHTTP",
  elapsed_ms: 0,
  code: "probe_timeout",
};

describe("connection journal", () => {
  it.each([
    ["session_refresh_denied", "отказал в обновлении"],
    ["session_subscription_inactive", "подписка отключена"],
    ["session_subscription_expired", "Срок подписки истёк"],
    ["session_profile_withdrawn", "Прежнего профиля больше нет"],
    ["session_profile_unavailable", "профилей маршрута недоступен"],
    ["session_refresh_replan_failed", "не смог заново запустить маршрут"],
  ])("explains an automatic disconnect for %s", (code, cause) => {
    const journal = new ConnectionJournal();
    journal.events([{ id: 1, time: failed.time, level: "error", engine: "runtime", code }]);
    const [entry] = journal.snapshot();
    expect(entry.text).toContain(cause);
    expect(entry.text).not.toContain(code);
    expect(entry.level).toBe("error");
  });

  it.each([
    ["vpn_route_amnezia", "к серверу через Amnezia", "Отключите VPN в Amnezia"],
    ["vpn_route_other", "к серверу через другой VPN", "Отключите его"],
    ["vpn_amnezia_active", "Туннель Amnezia активен", "отключите его в Amnezia"],
    ["vpn_tunnel_active", "режиму «VPN устройства»", "Отключите его"],
    ["vpn_amnezia_service", "активный адаптер не найден", "Проверьте в Amnezia"],
    ["vpn_amnezia_background", "работает в фоне", "проверьте KillSwitch"],
    ["vpn_route_missing", "не нашла маршрут", "Проверьте подключение к сети"],
    ["vpn_dns_amnezia", "DNS-серверу проходит через Amnezia", "Отключите VPN в Amnezia"],
    ["vpn_check_unavailable", "Не удалось проверить конфликты", "Проверьте"],
    ["awg_profile_in_use", "один ключ", "Отключите дубликат"],
  ])("logs the Windows finding and remedy for %s", (code, finding, action) => {
    const journal = new ConnectionJournal();
    const level = code === "awg_profile_in_use" ? "error" : code === "vpn_amnezia_background" ? "info" : "warn";
    journal.events([{ id: 1, time: failed.time, engine: "runtime", code, level }]);
    const [entry] = journal.snapshot();
    expect(entry.level).toBe(level);
    expect(entry.text).toContain(finding);
    expect(entry.text).toContain(action);
    expect(entry.text).not.toContain(code);
    expect(entry.text).not.toMatch(/[·—]|:\/\/|\d+\.\d+\.\d+\.\d+/);
  });

  it.each([
    ["awg_handshake_timeout", "подтверждение от сервера"],
    ["awg_dns_failed", "DNS внутри туннеля"],
    ["awg_https_failed", "проверка HTTPS"],
  ])("explains the failed AWG stage for %s", (code, stage) => {
    const text = engineText({ ...failed, engine: "runtime", protocol: "AWG", code });
    expect(text).toContain(stage);
    expect(text).not.toContain(code);
  });

  it("labels ByeDPI traffic without presenting it as a VPN server", () => {
    const journal = new ConnectionJournal();
    journal.traffic([{
      seq: 1, at_ms: 1, protocol: "TCP", host: "example.org", port: 443,
      route: "byedpi", state: "connected", rule: "youtube", target: "", reason: "",
    }], new Map());
    const [entry] = journal.snapshot();
    expect(entry.route).toBe("byedpi");
    expect(entry.traffic?.label).toBe("ByeDPI");
    expect(entry.traffic?.server).toBe("");
  });
  it("explains Zapret route changes and startup failures in the journal", () => {
    const text = (code: string) => engineText({ ...failed, engine: "runtime", code });
    for (const [service, name] of [["discord", "Discord"], ["youtube", "YouTube"]]) {
      expect(text(`zapret_${service}_direct`)).toMatch(new RegExp(name + ".*напрямую"));
      expect(text(`zapret_${service}_proxy`)).toMatch(new RegExp(name + ".*через выбранный профиль"));
    }
    for (const suffix of ["waiting", "control_failed", "download_failed", "package_invalid", "start_failed", "cancelled",
      "update_failed", "incompatible", "stop_first", "strategy_missing"]) {
      expect(text("zapret_" + suffix)).toContain("Zapret");
    }
  });
  it("reports a polling failure once until it changes or resolves", () => {
    const journal = new ConnectionJournal();
    journal.watch("connections", "Failed");
    journal.watch("connections", "Failed");
    journal.watch("connections", "Offline");
    expect(journal.snapshot().map((entry) => entry.text)).toEqual([
      "Failed",
      "Offline",
    ]);
    journal.clear();
    journal.watch("connections", "Offline");
    expect(journal.snapshot()).toHaveLength(0);
    journal.watch("connections", null);
    journal.watch("connections", "Offline");
    expect(journal.snapshot()).toHaveLength(1);
  });

  it("tracks failures independently across routes and subscriptions", () => {
    const journal = new ConnectionJournal();
    const failed = new Map([["a", "Offline"]]);
    journal.sync("route:", failed);
    journal.sync("subscription:", failed);
    journal.sync("route:", new Map());
    journal.sync("subscription:", failed);
    journal.sync("route:", failed);
    expect(journal.snapshot()).toHaveLength(3);
  });

  it("does not suppress repeated commands, but removes credentials from every line", () => {
    const journal = new ConnectionJournal();
    const error = new Error(
      "Error https://test.invalid/t1234\nVLESS://hidden@example.invalid passWord=hidden",
    );
    journal.error(error);
    journal.error(error);
    expect(journal.snapshot()).toHaveLength(2);
    for (const entry of journal.snapshot()) {
      expect(entry.text).not.toMatch(/hidden|invalid|t1234|\n/);
      expect(entry.level).toBe("error");
    }
  });

  it.each(["engine", "runtime"])(
    "keeps details once when %s reports first",
    (first) => {
      const journal = new ConnectionJournal();
      journal.beginConnection("a", "Sofia / XHTTP");
      journal.status("connecting", "a", "Connecting", null);
      const status = () =>
        journal.status("failed", "a", "Timeout", failed.code);
      if (first === "runtime") status();
      journal.events([failed]);
      if (first === "engine") status();
      const entries = journal.snapshot();
      expect(entries).toHaveLength(2);
      expect(entries[0].text).toContain("Sofia / XHTTP");
      expect(entries[1].text).toContain("Xray (XHTTP)");
      expect(entries[1].text).toContain("0 мс");
      journal.beginConnection("a", "Sofia / XHTTP");
      status();
      expect(
        journal.snapshot().filter((entry) => entry.level === "error"),
      ).toHaveLength(2);
    },
  );

  it("limits the buffer and notifies subscribers once per batch", () => {
    const journal = new ConnectionJournal();
    const listener = vi.fn();
    const unsubscribe = journal.subscribe(listener);
    journal.events(Array.from({ length: 510 }, (_, id) => ({ ...failed, id })));
    expect(journal.snapshot()).toHaveLength(500);
    expect(journal.snapshot()[0].id).toBe(11);
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
    journal.clear();
    expect(listener).toHaveBeenCalledTimes(1);
  });
});

describe("traffic journal", () => {
  const request: TrafficEvent = {
    seq: 1, at_ms: 1735689600000, protocol: "CONNECT", host: "chat.example", port: 443,
    route: "proxy", rule: "По умолчанию", target: "test-id", state: "connected", reason: "",
  };
  it("keeps disconnects across traffic bursts and lets traffic fill unused slots", () => {
    const journal = new ConnectionJournal();
    journal.status("disconnected", null, "Отключено", null);
    journal.traffic(Array(600).fill(request), new Map());
    journal.events([failed]);
    journal.traffic(Array(50).fill(request), new Map());
    const rows = journal.snapshot();
    expect(rows).toHaveLength(500);
    expect(rows[0].text).toBe("Отключено");
    expect(rows[1].id).toBe(154);
    expect(rows[449].text).toContain("Xray");
    expect(rows.at(-1)?.id).toBe(652);
    expect(rows.filter(row => row.traffic)).toHaveLength(498);
    journal.clear();
    journal.traffic(Array(500).fill(request), new Map());
    expect(journal.snapshot().filter(row => row.traffic)).toHaveLength(500);
  });

  it("reserves the latest 100 service events and keeps mixed entries in order", () => {
    const journal = new ConnectionJournal();
    journal.events(Array.from({ length: 120 }, (_, id) => ({ ...failed, id })));
    journal.traffic(Array(550).fill(request), new Map());
    journal.append("Подключено");
    const rows = journal.snapshot();
    expect(rows).toHaveLength(500);
    expect(rows.filter(row => !row.traffic)).toHaveLength(100);
    expect(rows[0].id).toBe(22);
    expect(rows[99].id).toBe(271);
    expect(rows.at(-1)?.text).toBe("Подключено");
    expect(rows.every((row, index) => !index || rows[index - 1].id < row.id)).toBe(true);
  });

  it("distinguishes confirmed, direct, blocked and failed routes in copied text", () => {
    const journal = new ConnectionJournal();
    journal.traffic([
      request,
      { ...request, route: "direct", state: "routed", rule: "Работа" },
      { ...request, route: "block", state: "failed" },
      { ...request, route: "unknown", state: "failed", reason: "Сбой TLS" },
    ], new Map([["test-id", "Франкфурт"]]));
    const [proxy, direct, block, unknown] = journal.snapshot();
    expect(proxy.text).toMatch(/Через сервер.*Франкфурт.*chat\.example:443.*Получен ответ/);
    expect(direct.text).toMatch(/Напрямую.*Работа.*Маршрут назначен/);
    expect(direct.text).not.toContain("Франкфурт");
    expect(block.level).toBe("warn");
    expect(block.text).not.toContain("Получен ответ");
    expect(unknown.level).toBe("error");
    expect(unknown.text).toContain("Сбой TLS");
  });

  it("limits the in-memory history and never displays paths, secrets or raw target IDs", () => {
    const journal = new ConnectionJournal();
    journal.traffic(Array.from({ length: 550 }, () => ({
      ...request, host: "user:pass@server.invalid/s/token", rule: "https://example.invalid/s/fixture",
    })), new Map());
    expect(journal.snapshot()).toHaveLength(500);
    expect(JSON.stringify(journal.snapshot())).not.toMatch(/pass@|fixture|test-id|token/);
    journal.clear();
    expect(journal.snapshot()).toHaveLength(0);
  });
});

it("places delayed diagnostics after their probe and reports both ports", () => {
  const journal = new ConnectionJournal();
  journal.status("failed", null, "Ошибка", failed.code);
  journal.events([
    { ...failed, id: 1, code: "proxy_port_changed", level: "warn", requested_port: 10808, port: 39873 },
    { ...failed, id: 2, code: "probe_started", level: "info" },
    { ...failed, id: 3 },
  ]);
  const rows = journal.snapshot();
  expect(rows).toHaveLength(3);
  expect(rows[0].text).toMatch(/10808.*127\.0\.0\.1:39873/);
  expect(rows[1].level).toBe("info");
  expect(rows[2].level).toBe("error");
});
