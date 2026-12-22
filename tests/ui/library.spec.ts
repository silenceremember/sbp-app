import { expect, test, type Page } from "@playwright/test";

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    const settings = {
      proxy_port: 10808,
      connection_mode: "proxy",
      system_proxy: true,
      auto_switch: true,
      theme: "dark",
      language: "ru",
      test_url: "https://www.gstatic.com/generate_204",
      dns: ["1.1.1.1"],
      ...JSON.parse(sessionStorage.getItem("sbp-test-settings") ?? "{}"),
    };
    const defaults = structuredClone(settings);
    let zapret = {available: false, running: false, version: "", owned: false,
      strategies: [] as string[], latest: null as string | null, auto_update: true, auto_vpn: false,
      rules_changed: [] as string[], rules_restart: false, rules_error: null as string | null,
      update_error: null as string | null, active_strategy: null as string | null, active_discord: false, active_youtube: false};
    const profiles = [
      {
        id: "one",
        name: "Sofia · основной",
        protocol: "vless",
        engine: "xray",
        server: "bg.example.test",
        port: 443,
        group: "SBP",
        source: null,
        warnings: [],
      },
      {
        id: "two",
        name: "Amsterdam · резерв",
        protocol: "amneziawg",
        engine: "amnezia_wg",
        server: "nl.example.test",
        port: 51820,
        group: "SBP",
        source: null,
        warnings: [],
      },
      {
        id: "three",
        name: "Telemost",
        protocol: "bypass-telemost",
        engine: "bypass",
        server: "telemost.example.test",
        port: 443,
        group: "Whitelist",
        source: null,
        warnings: [],
      },
    ];
    let view: any = { profiles, settings, selected: "one", subscriptions: [] };
    let runtime: any = {
      state: "disconnected",
      session_active: false,
      profile_id: null,
      port: null,
      mode: "proxy",
      latency_ms: null,
      sent: 0,
      received: 0,
      switches: 0,
      error: null,
    };
    let activeConnections: any[] = [];
    const connections: string[] = [];
    const connectionSettings: any[] = [];
    let clipboard = "";
    let updateState = "idle";
    Object.defineProperty(window, "__sbpTest", {
      value: {
        connections,
        connectionSettings,
        zapretFiles: (change: Partial<typeof zapret>) => { zapret = { ...zapret, ...change }; },
        liveConnections: (rows: any[]) => {
          activeConnections = rows;
        },
        clipboard: () => clipboard,
        traffic: (sent: number, received: number) => {
          runtime = { ...runtime, sent, received };
        },
        subscription: (s: any) => {
          view.subscriptions.push(s);
          view.profiles[0].source = s.id;
        },
        fail: () => {
          runtime = {
            ...runtime,
            state: "failed",
            error: "Test connection failure",
          };
        },
        recover: () => {
          runtime = { ...runtime, state:"connected", session_active:true, profile_id:"one", error:null };
        },
        failover: (id: string) => {
          runtime = { ...runtime, state: "connected", session_active: true, profile_id: id, switches: runtime.switches + 1 };
        },
        view: () => structuredClone(view),
        add: (p: any) => view.profiles.push(p),
      },
    });
    Object.defineProperty(window, "__TAURI_INTERNALS__", {
      value: {
        metadata: { currentWindow: { label: "main" } },
        transformCallback: () => 1,
        unregisterCallback: () => {},
        invoke: async (command: string, args: Record<string, any>) => {
          if (
            command.startsWith("plugin:window|") ||
            command.startsWith("plugin:event|")
          )
            return false;
          if (command === "settings_defaults") return structuredClone(defaults);
          if (command === "zapret_status" || command === "check_zapret_update")
            return structuredClone(zapret);
          if (command === "uninstall_zapret") {
            if (zapret.running || zapret.owned) throw "zapret_stop_required";
            zapret = {...zapret, available: false, version: "", latest: null, strategies: [],
              rules_changed: [], rules_restart: false, rules_error: null, update_error: null};
            return structuredClone(zapret);
          }
          if (command === "repair_zapret_rules" || command === "download_zapret") {
            if (zapret.running) throw "zapret_stop_first";
            const version = command === "repair_zapret_rules" ? zapret.version : zapret.latest || "2.0.0";
            zapret = {...zapret, available: true, version, strategies: ["ALT12", "ALT1"],
              rules_changed: [], rules_error: null, rules_restart: false};
            return structuredClone(zapret);
          }
          if (command === "start_zapret" || command === "stop_zapret") {
            const on = command === "start_zapret";
            zapret = {...zapret, running: on, owned: on, rules_restart: false, active_strategy: on ? args.strategy : null,
              active_discord: on && args.discord, active_youtube: on && args.youtube};
            return structuredClone(zapret);
          }
          if (command === "set_zapret_auto_update" || command === "set_zapret_auto_vpn") {
            if (command === "set_zapret_auto_vpn") zapret.auto_vpn = args.enabled;
            else zapret.auto_update = args.enabled;
            return structuredClone(zapret);
          }
          if (command === "initialize" || command === "library")
            return structuredClone(view);
          if (command === "runtime_status") return runtime;
          if (command === "active_connections")
            return structuredClone(activeConnections);
          if (command === "close_active_connection") {
            activeConnections = activeConnections.filter(
              (r) => r.id !== args.id,
            );
            return;
          }
          if (command === "copy_text") {
            clipboard = args.text;
            return;
          }
          if (command === "engine_events" || command === "traffic_events") return [];
          if (command === "clear_traffic_events") return;
          if (command === "check_proxy_port") return { status: "free", active_port: null, auto_select: true };
          if (command === "inspect_backup") {
            const copy = JSON.parse(args.text);
            return { profiles: copy.profiles.length, subscriptions: copy.subscriptions.length };
          }
          if (command === "connection_diagnostics")
            return { dns_udp: true, https: true };
          if (command === "connect_profile") {
            connections.push(args.id);
            const effective = structuredClone(args.preview ?? view.settings);
            connectionSettings.push(effective);
            runtime = {
              ...runtime,
              state: "connected",
              session_active: true,
              profile_id: args.id,
              port: effective.proxy_port,
              mode: effective.connection_mode ?? "proxy",
              latency_ms: 20,
            };
            return;
          }
          if (command === "disconnect") {
            runtime = {
              ...runtime,
              state: "disconnected",
              session_active: false,
              profile_id: null,
              port: null,
            };
            return;
          }
          if (command === "take_subscription_link") return null;
          if (command === "check_update") updateState = "available";
          if (command === "download_update") updateState = "ready";
          if (command === "install_update") {
            updateState = "up_to_date";
            return true;
          }
          if (["check_update", "update_status", "download_update"].includes(command))
            return {
              state: updateState,
              version: updateState === "idle" ? null : "0.9.0",
              notes: "",
              downloaded: 0,
              total: 0,
              last_checked: 0,
              error: null,
            };
          if (command === "select_profile") {
            view.selected = args.id;
            return;
          }
          if (command === "get_profile") {
            const profile = view.profiles.find((p: any) => p.id === args.id);
            if (!profile) throw new Error("profile_not_found");
            return {
              ...structuredClone(profile),
              fields: { type: "raw", security: "none" },
              configuration: "",
              raw_outbound: "",
              raw_mode: false,
              members: [],
              strategy: "leastPing",
            };
          }
          if (command === "test_profile")
            return {
              kind: args.kind,
              ok: true,
              latency_ms: 42,
              mbps: 98.5,
              bytes: 10000000,
              error: null,
              tested_at: 1700000000,
            };
          if (command === "profile_action") {
            if (args.action === "clone")
              view.profiles.push(
                ...view.profiles
                  .filter((p) => args.ids.includes(p.id))
                  .map((p) => ({
                    ...p,
                    id: p.id + "copy",
                    name: p.name + " · копия",
                  })),
              );
            if (args.action === "group")
              view.profiles.forEach((p) => {
                if (args.ids.includes(p.id)) p.group = args.value;
              });
            return structuredClone(view);
          }
          if (command === "save_settings") {
            view.settings = args.settings;
            return structuredClone(view);
          }
          if (command === "remove_profiles") {
            view.profiles = view.profiles.filter(
              (p) => !args.ids.includes(p.id),
            );
            return structuredClone(view);
          }
          if (command === "import_profiles") throw "unsupported_protocol";
          throw new Error(`Unexpected command: ${command}`);
        },
      },
    });
    Object.defineProperty(window, "__TAURI_EVENT_PLUGIN_INTERNALS__", {
      value: { unregisterListener: () => {} },
    });
    Object.defineProperty(window, "isTauri", { value: true });
  });
  await page.goto("/");
  await expect(page.getByLabel("Пароль", { exact: true })).toHaveCount(0);
  await expect(page.locator('[data-protocol-id="one"]')).toBeVisible({
    timeout: 30000,
  });
});

async function mockLayoutWindow(page: Page) {
  await page.evaluate(() => {
    const api = (window as any).__TAURI_INTERNALS__;
    const invoke = api.invoke;
    const frames: any[] = [];
    (window as any).__sbpTest.frames = frames;
    api.invoke = async (command: string, args: any) => {
      switch (command) {
        case "plugin:window|outer_position": return { x: 100, y: 70 };
        case "plugin:window|inner_size": return { width: 1220, height: 780 };
        case "plugin:window|scale_factor": return 1;
        case "plugin:window|current_monitor": return {
          name: "test", scaleFactor: 1, position: { x: 0, y: 0 }, size: { width: 1920, height: 1080 },
          workArea: { position: { x: 0, y: 0 }, size: { width: 1920, height: 1040 } },
        };
        case "plugin:window|set_size":
        case "plugin:window|set_position":
          frames.push(JSON.parse(JSON.stringify(args.value)).Physical);
          return;
        default: return invoke(command, args);
      }
    };
  });
}

// These geometry checks also cover the desktop view a user can choose in a narrow window.
async function setRegularViewport(page: Page, width: number, height: number) {
  const enteringNarrow = page.viewportSize()!.width > 700 && width <= 700;
  await page.setViewportSize({ width, height });
  if (enteringNarrow) {
    await page.getByRole("button", { name: "Обычный вид", exact: true }).click();
  }
  await expect(page.getByRole("button", { name: "Компактный вид", exact: true })).toBeEnabled();
}

test("removed proxy tab falls back to general and compact services stay on one line", async ({page}) => {
  await page.evaluate(() => sessionStorage.setItem("sbp.settings-tab", "telegram"));
  await page.reload();
  const button = (name: string) => page.getByRole("button", {name, exact:true});
  await mockLayoutWindow(page);
  await button("Настройки").click();
  await expect(button("Основные")).toHaveAttribute("aria-current","page");
  await expect(page.locator(".settings-tabs")).not.toContainText("Telegram");
  await button("Zapret").click();
  await button("Компактный вид").click();
  await page.setViewportSize({width:420,height:800});
  await expect(button("Обычный вид")).toBeEnabled();
  await expect(button("Zapret")).toBeVisible();
  await expect(button("Найти настройку")).toBeVisible();
  const bounds = await page.locator(".settings-tabs-list > button").evaluateAll(nodes => nodes.map(el=>el.getBoundingClientRect().top));
  expect(bounds).toHaveLength(2);
  expect(Math.abs(bounds[0]-bounds[1])).toBeLessThan(4);
  await expect(page.locator(".telegram-indicator")).toHaveCount(0);
  await button("Обычный вид").click();
  await page.setViewportSize({width:1220,height:780});
  await expect(button("Zapret")).toHaveAttribute("aria-current","page");
});

test("headers and data stay aligned while group bands and events span the table", async ({page}) => {
  const server = page.locator(".server-entry").first();
  await expect(server).toBeVisible();
  const column = server.locator("td").nth(1);
  const heading = page.locator(".profiles-page th").nth(1);
  await expect(column).toHaveCSS("border-inline-start-width", "1px");
  await expect(heading).toHaveCSS("border-inline-start-width", "1px");
  await expect(heading).toHaveCSS("border-top-width", "1px");
  await expect(server.locator("td").first()).toHaveCSS("border-inline-start-width", "0px");
  await expect(page.locator(".subscription-row td").first()).toHaveCSS("border-inline-start-width", "0px");
  await expect(page.locator(".journal-service .journal-category").first()).toHaveCSS("border-inline-start-width", "1px");
  for (const width of [1220, 820, 701, 620, 610, 501, 500, 420, 1500]) {
    await setRegularViewport(page, width, 900);
    const grid = await page.locator(".profiles-page .table-wrap").evaluate(list => {
      const row = (selector: string) => Array.from(list.querySelector(selector)!.children)
        .filter(cell => cell.getBoundingClientRect().width)
        .map(cell => [cell.getBoundingClientRect().left, getComputedStyle(cell).borderInlineStartWidth]);
      return {
        headers: row("thead tr"),
        group: row(".subscription-row"),
        span: list.querySelector<HTMLTableCellElement>(".subscription-row td")!.colSpan,
        groupWidth: list.querySelector(".subscription-row td")!.getBoundingClientRect().width,
        profile: row(".server-entry"),
        blank: row(".table-blank"),
        bottom: list.querySelector(".table-blank")!.getBoundingClientRect().bottom,
        limit: list.getBoundingClientRect().bottom,
        overflow: list.scrollWidth - list.clientWidth,
      };
    });
    expect(grid.headers).toHaveLength(width > 700 ? 9 : 3);
    expect(grid.headers.slice(1).every(([, border]) => border === "1px")).toBe(true);
    expect(grid.group).toEqual(grid.headers.slice(0, 1));
    expect(grid.span).toBe(grid.headers.length);
    expect(grid.groupWidth).toBeCloseTo(width, 0);
    if (width > 700) {
      const titles = page.locator(".subscription-row .tree-toggle strong");
      for (const title of await titles.all()) {
        const bounds = await title.boundingBox();
        expect(bounds?.width).toBeGreaterThan(0);
        expect(bounds?.height).toBeLessThanOrEqual(32);
      }
      const dock = page.locator(".bottom-connection");
      expect((await dock.boundingBox())!.height).toBeLessThanOrEqual(60);
    }
    expect(grid.profile).toEqual(grid.headers);
    expect(grid.blank).toEqual(grid.headers);
    expect(grid.bottom).toBeCloseTo(grid.limit, 0);
    expect(grid.overflow).toBe(0);
    const journal = await page.locator(".journal-rows").evaluate(list => {
      const tracks = (selector: string) => Array.from(list.querySelector(selector)!.children)
        .filter(cell => cell.getBoundingClientRect().width)
        .map(cell => [cell.getBoundingClientRect().left, getComputedStyle(cell).borderInlineStartWidth]);
      return {
        headers: tracks("header"),
        service: tracks(".journal-service"),
        rightGap: list.getBoundingClientRect().right - list.querySelector(".journal-category")!.getBoundingClientRect().right,
        width: list.clientWidth,
      };
    });
    expect(journal.headers).toHaveLength(journal.width <= 500 ? 3 : journal.width <= 610 ? 4 : 5);
    expect(journal.rightGap).toBe(0);
    expect(journal.service).toEqual(journal.headers.slice(0, 2));
  }
  await expect(page.locator(".journal-guides")).toHaveCount(0);
  const first = await column.boundingBox();
  expect((await heading.boundingBox())!.x).toBe(first!.x);
  await server.hover();
  expect(await column.boundingBox()).toEqual(first);
});

test("protocols fold only on overflow and remember the choice independently on each server", async ({page}) => {
  const populate = () => page.evaluate(() => {
    const t = (window as any).__sbpTest;
    const base = t.view().profiles[1];
    for (const [id, protocol, transport, port] of [
      ["room", "bypass-telemost", "webrtc", 444],
      ["call", "bypass-bitrix", "webrtc", 445],
      ["x", "vless", "xhttp", 446],
      ["ss", "shadowsocks", "tcp", 447],
      ["vm", "vmess", "tcp", 448],
    ]) t.add({...base, name: String(id), id, protocol, transport, port});
  });
  const expected = ["XHTTP", "AWG", "BITRIX", "TELEMOST", "SHADOWSOCKS", "VMESS"];
  const row = page.locator(".server-entry").filter({hasText: "nl.example.test"});
  const chips = row.locator("[data-protocol-id]");
  const picker = row.getByRole("combobox", { name: "Выбрать протокол для nl.example.test" });
  await page.setViewportSize({width: 1700, height: 800});
  await populate();
  await expect(chips).toHaveText(expected, {timeout: 10000});
  await expect(picker).toHaveCount(0);
  const height = (await row.boundingBox())!.height;
  await page.setViewportSize({width: 820, height: 800});
  await expect(picker).toBeVisible();
  expect((await row.boundingBox())!.height).toEqual(height);
  await expect(chips).toHaveText(["XHTTP"]);
  expect((await picker.boundingBox())!.height).toBeGreaterThanOrEqual(height - 2);
  await picker.click();
  const options = row.getByRole("option");
  await expect(options).toHaveText(expected);
  await options.nth(2).click();
  await expect(chips).toHaveText(["BITRIX"]);
  await expect(row.locator(".port-column")).toHaveText("445");
  await expect(page.locator("#connection-protocol")).toHaveValue("call");
  const server = page.locator(".bottom-connection").getByRole("combobox", { name: "Сервер", exact: true });
  const changeServer = async (name: string) => {
    await server.click();
    await page.getByRole("option", {name, exact: true}).click();
  };
  await changeServer("bg.example.test");
  await expect(chips).toHaveText(["BITRIX"]);
  const search = page.locator(".profiles-page .toolbar input").first();
  await search.fill("telemost");
  await expect(chips).toHaveText(["TELEMOST"]);
  await expect(picker).toHaveCount(0);
  await search.fill("");
  await expect(chips).toHaveText(["BITRIX"]);
  await page.setViewportSize({width: 1700, height: 800});
  await expect(chips).toHaveText(expected);
  await chips.nth(1).click({button: "right"});
  await page.keyboard.press("Escape");
  await page.setViewportSize({width: 820, height: 800});
  await expect(chips).toHaveText(["BITRIX"]);
  expect(await page.evaluate(() => (window as any).__sbpTest.connections)).toEqual([]);
  await page.reload();
  await expect(page.locator('[data-protocol-id="one"]')).toBeVisible();
  await populate();
  await expect(chips).toHaveText(["BITRIX"], {timeout: 10000});
  await changeServer("nl.example.test");
  await expect(page.locator("#connection-protocol")).toHaveValue("call");
  expect(await page.evaluate(() => (window as any).__sbpTest.connections)).toEqual([]);
});

test("compact desktop preserves the live profile, draft and normal window bounds", async ({ page }) => {
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const proxyPort = page.getByLabel("Порт локального прокси", { exact: true });
  await mockLayoutWindow(page);
  await button("Подключить").click();
  await expect(button("Отключить")).toBeVisible();
  await button("Настройки").click();
  await proxyPort.fill("11080");
  await button("Компактный вид").click();
  await page.setViewportSize({ width: 420, height: 800 });
  await expect(button("Обычный вид")).toBeEnabled();
  await expect(proxyPort).toHaveValue("11080");
  await button("Назад").click();
  await button("Журнал").click();
  await expect(page.locator(".connection-log")).toBeVisible();
  await button("Назад").click();
  await expect(page.locator(".connection-log")).toBeHidden();
  await expect(button("Отключить")).toBeVisible();
  await button("Профили").click();
  await page.locator('[data-protocol-id="two"]').click();
  await expect(page.locator(".profiles-page")).toBeHidden();
  await expect(button("Переключить")).toBeVisible();
  await button("Обычный вид").click();
  await page.setViewportSize({ width: 1220, height: 780 });
  await expect(button("Компактный вид")).toBeEnabled();
  await expect(page.locator(".connection-log")).toBeVisible();
  await button("Настройки").click();
  await expect(proxyPort).toHaveValue("11080");
  expect(await page.evaluate(() => (window as any).__sbpTest.connections)).toEqual(["one"]);
  expect(await page.evaluate(() => (window as any).__sbpTest.frames)).toEqual([
    { width: 420, height: 800 }, { x: 500, y: 60 },
    { width: 1220, height: 780 }, { x: 100, y: 70 },
  ]);
});

test("compact connection dial opens profiles from below and keeps the selected session across views", async ({ page }) => {
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const connections = () => page.evaluate(() => (window as any).__sbpTest.connections);
  const profiles = button("Профили");
  const list = page.locator(".profiles-page");
  const home = page.locator(".compact-home");
  await mockLayoutWindow(page);
  await button("Компактный вид").click();
  await page.setViewportSize({ width: 420, height: 800 });
  await expect(button("Обычный вид")).toBeEnabled();
  await expect(home).toBeVisible();
  await expect(list).toBeHidden();
  await expect(profiles).toHaveAttribute("aria-expanded", "false");
  const dial = home.locator(".connection-orb");
  await expect(dial).toBeVisible();
  const box = (await dial.boundingBox())!;
  expect(box.width).toBeCloseTo(box.height, 0);
  expect(box.width).toBeGreaterThanOrEqual(114);
  expect(box.width).toBeLessThanOrEqual(148);
  expect(Math.abs(box.x + box.width / 2 - 210)).toBeLessThan(2);
  expect(box.y + box.height / 2).toBeGreaterThan(200);
  expect(box.y + box.height / 2).toBeLessThan(600);
  expect((await profiles.boundingBox())!.y).toBeGreaterThan(640);
  for (const name of ["Настройки", "Журнал"]) {
    const item = (await button(name).boundingBox())!;
    expect(item.y).toBeLessThan(100);
    expect(item.x + item.width / 2).toBeGreaterThan(210);
  }
  await profiles.click();
  await expect(profiles).toHaveAttribute("aria-expanded", "true");
  await expect(list).toBeVisible();
  await page.locator('[data-profile-id="three"] .server-cell').click();
  await expect(list).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(list).toBeHidden();
  await expect(profiles).toHaveAttribute("aria-expanded", "false");
  await profiles.click();
  await page.locator('[data-protocol-id="two"]').click();
  await expect(list).toBeHidden();
  await expect.poll(() => page.evaluate(() => (window as any).__sbpTest.view().selected)).toBe("two");
  expect(await connections()).toEqual([]);
  await button("Подключить").click();
  await expect(button("Отключить")).toBeVisible();
  await expect(home.locator(".traffic-spectrum")).toBeVisible();
  await button("Обычный вид").click();
  await page.setViewportSize({ width: 1220, height: 780 });
  await expect(page.locator("#connection-protocol")).toHaveValue("two");
  await expect(page.locator('[data-protocol-id="two"]')).toHaveClass(/live/);
  await expect(button("Отключить")).toBeVisible();
  await button("Компактный вид").click();
  await page.setViewportSize({ width: 420, height: 800 });
  await expect(home).toBeVisible();
  await expect(list).toBeHidden();
  await button("Отключить").click();
  await expect(button("Подключить")).toBeEnabled();
  expect(await connections()).toEqual(["two"]);
});

test("traffic surrounds the power button without painting over the icon in either layout", async ({ page }) => {
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await mockLayoutWindow(page);
  await page.setViewportSize({ width: 1220, height: 780 });
  await button("Подключить").click();
  await expect(button("Отключить")).toBeVisible();
  await page.mouse.move(0, 0);
  await page.evaluate(() => {
    const fixture = (window as any).__sbpTest;
    let bytes = 0;
    window.setInterval(() => {
      bytes += 256 * 1024;
      fixture.traffic(bytes, bytes);
    }, 250);
  });

  const ring = page.locator("canvas.traffic-spectrum");
  await expect(page.locator(".bottom-connection .traffic span")).toHaveText([/^[1-9]/, /^[1-9]/]);
  const checkRing = async () => {
    await expect(ring).toBeVisible();
    await expect(button("Отключить")).toBeVisible();
    const canvas = (await ring.boundingBox())!;
    const dial = (await button("Отключить").boundingBox())!;
    expect(canvas.width).toBeCloseTo(canvas.height, 0);
    expect(Math.abs(canvas.x + canvas.width / 2 - dial.x - dial.width / 2)).toBeLessThan(1);
    expect(Math.abs(canvas.y + canvas.height / 2 - dial.y - dial.height / 2)).toBeLessThan(1);
    // Sample the bitmap, not the CSS background. The mini button has a larger hit area than its disk.
    await expect.poll(() => ring.evaluate((el: HTMLCanvasElement) => {
      const { width, height } = el;
      const { data } = el.getContext("2d")!.getImageData(0, 0, width, height);
      const sectors = new Set<number>();
      let centerPixels = 0;
      for (let i = 0; i < width * height; i++) {
        if (!data[i * 4 + 3]) continue;
        const x = i % width + 0.5 - width / 2;
        const y = Math.floor(i / width) + 0.5 - height / 2;
        if (Math.hypot(x, y) < width * 0.15) centerPixels++;
        sectors.add(Math.floor(Math.atan2(y, x) * 4 / Math.PI + 4) % 8);
      }
      return { sectors: sectors.size, centerPixels };
    })).toEqual({ sectors: 8, centerPixels: 0 });
  };
  await checkRing();
  expect((await page.locator(".bottom-connection").boundingBox())!.height).toBeLessThanOrEqual(64);
  await button("Компактный вид").click();
  await expect(page.locator(".compact-home")).toBeVisible();
  for (const size of [{ width: 420, height: 800 }, { width: 360, height: 550 }]) {
    await page.setViewportSize(size);
    await checkRing();
  }
});

test("changing reduced motion stops the ring between traffic samples", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await mockLayoutWindow(page);
  await page.getByRole("button", { name: "Компактный вид" }).click();
  await page.getByRole("button", { name: "Подключить" }).click();
  await page.getByRole("button", { name: "Отключить" }).waitFor();
  await page.evaluate(() => (window as any).__sbpTest.traffic(1024, 2097152));
  const home = page.locator(".compact-home");
  await expect(home.locator(".home-rate").first()).toContainText(/МБ|КБ/);
  // Suspend sampling so that only animation frames can repaint the canvas.
  await page.evaluate(() => {
    const api = (window as any).__TAURI_INTERNALS__;
    const invoke = api.invoke;
    api.invoke = (name: string, args: unknown) =>
      name === "runtime_status" ? new Promise(() => {}) : invoke(name, args);
  });
  const ring = home.locator("canvas.traffic-spectrum");
  const draws = () => ring.evaluate(async (canvas: HTMLCanvasElement) => {
    const ctx = canvas.getContext("2d")!;
    const clear = ctx.clearRect;
    let count = 0;
    ctx.clearRect = (...args) => { count++; clear.apply(ctx, args); };
    try {
      for (let i = 0; i < 10; i++)
        await new Promise(resolve => requestAnimationFrame(resolve));
      return count;
    } finally {
      ctx.clearRect = clear;
    }
  });
  expect(await draws()).toBeGreaterThan(0);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect.poll(draws).toBe(0);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await expect.poll(draws).toBeGreaterThan(0);
});

test("compact spectrum follows receive and send counters independently", async ({ page }) => {
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await mockLayoutWindow(page);
  await button("Компактный вид").click();
  await page.setViewportSize({ width: 420, height: 800 });
  await button("Подключить").click();
  await expect(button("Отключить")).toBeVisible();
  const canvas = page.locator(".compact-home .traffic-spectrum");
  await expect(canvas).toBeVisible();
  await page.evaluate(() => {
    const api = (window as any).__TAURI_INTERNALS__;
    const fixture = (window as any).__sbpTest;
    const invoke = api.invoke;
    let up = 0, down = 0;
    api.invoke = async (command: string, args: any) => {
      if (command === "runtime_status") {
        if (fixture.uploading) up += 16 * 1024 * 1024;
        else down += 16 * 1024 * 1024;
        fixture.traffic(up, down);
      }
      return invoke(command, args);
    };
  });
  // Compare rendered alpha across the two halves, independent of theme and animation frame.
  const dominantChannel = () => canvas.evaluate((el: HTMLCanvasElement) => {
    const { width, height } = el;
    const { data } = el.getContext("2d")!.getImageData(0, 0, width, height);
    let left = 0, right = 0;
    for (let i = 3; i < data.length; i += 4) {
      if (Math.floor(i / 4) % width < width / 2) left += data[i];
      else right += data[i];
    }
    return left > right * 2 ? "receive" : right > left * 2 ? "send" : "balanced";
  });
  await expect.poll(dominantChannel, { timeout: 10000 }).toBe("receive");
  await expect(page.locator('.home-rate[aria-label^="Получение"] strong')).toContainText("МБ");
  await page.evaluate(() => { (window as any).__sbpTest.uploading = true; });
  await expect.poll(dominantChannel, { timeout: 10000 }).toBe("send");
  await expect(page.locator('.home-rate[aria-label^="Отправка"] strong')).toContainText("МБ");
  await button("Отключить").click();
  await expect.poll(dominantChannel).toBe("balanced");
  await expect(page.locator(".home-rate strong")).toHaveText([/^0 Б/, /^0 Б/]);
});

test("Escape clears the compact selection while the journal follows running tests", async ({ page }) => {
  await mockLayoutWindow(page);
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await button("Компактный вид").click();
  await page.setViewportSize({ width: 360, height: 640 });
  await expect(button("Обычный вид")).toBeEnabled();
  await button("Профили").click();
  await page.locator('[data-profile-id="one"] .server-cell').click();
  await page.locator('[data-profile-id="three"] .server-cell').click({ modifiers: ["Shift"] });
  await expect(page.locator('.server-entry[aria-selected="true"]')).toHaveCount(3);
  await page.evaluate(() => {
    const api = (window as any).__TAURI_INTERNALS__;
    const invoke = api.invoke;
    const test = (window as any).__sbpTest;
    test.cancelled = false;
    api.invoke = async (command: string, args: any) => {
      if (command === "cancel_profile_tests") {
        test.cancelled = true;
        return;
      }
      if (command === "test_profile" && !test.resume) {
        await new Promise(resolve => { test.resume = resolve; });
      }
      return invoke(command, args);
    };
  });
  await page.keyboard.press("Control+r");
  await page.waitForFunction(() => !!(window as any).__sbpTest.resume);
  await page.keyboard.press("Escape");
  await button("Журнал").click();
  await expect(page.locator(".profiles-page")).toBeHidden();
  await page.evaluate(() => (window as any).__sbpTest.resume());
  await expect(page.getByRole("log")).toContainText("42 мс");
  expect(await page.evaluate(() => (window as any).__sbpTest.cancelled)).toBe(false);
  await button("Назад").click();
  await button("Профили").click();
  await expect(page.locator('.server-entry[aria-selected="true"]')).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem("sbp.desktop.layout"))).toBe("compact");
});

test("the compact profile handle matches the sheet and accepts a click, a swipe and the keyboard", async ({page}) => {
  const strip = page.locator(".profile-strip");
  const sheet = page.locator("#profile-drawer");
  const check = async (open: boolean) => {
    await expect(strip).toHaveAttribute("aria-expanded", String(open));
    await expect(page.locator(".profile-sheet")).not.toHaveAttribute("data-sliding", "true");
    await expect(sheet).toBeVisible({ visible: open });
    await expect(strip.locator(":scope > svg")).toHaveCount(1);
    await expect(strip).toHaveCSS("background-color", await sheet.evaluate(el => getComputedStyle(el).backgroundColor));
    const handle = await strip.evaluate(el => {
      const style = getComputedStyle(el, "::before");
      return { w: parseFloat(style.width), h: parseFloat(style.height) };
    });
    expect(handle.w).toBeGreaterThan(20);
    expect(handle.h).toBeGreaterThan(1);
  };
  for (const width of [360, 420, 700]) {
    await page.setViewportSize({width, height: 600});
    await check(false);
    const rect = (await strip.boundingBox())!;
    const x = rect.x + rect.width / 2;
    await page.mouse.move(x, rect.y + 6);
    await page.mouse.down();
    await page.mouse.move(x, rect.y - 80, {steps: 4});
    expect((await strip.boundingBox())!.y).toBeCloseTo(rect.y - 86, 0);
    expect((await sheet.boundingBox())!.y).toBeCloseTo(rect.y - 86 + rect.height, 0);
    await expect(sheet).toHaveAttribute("inert", "");
    await page.mouse.up();
    await check(true);
    const top = (await page.locator("main").boundingBox())!.y;
    expect((await strip.boundingBox())!.y).toBeCloseTo(top, 0);
    expect((await sheet.boundingBox())!.y).toBeCloseTo(top + rect.height, 0);
    await expect(page.locator(".profile-sheet")).toHaveCSS("transform", "none");
    await strip.press("Enter");
    await check(false);
    await strip.click();
    await check(true);
    await page.mouse.move(x, top + 6);
    await page.mouse.down();
    await page.mouse.move(x, top + 110, {steps: 4});
    expect((await strip.boundingBox())!.y).toBeCloseTo(top + 104, 0);
    await page.mouse.up();
    await check(false);
    expect((await strip.boundingBox())!.y).toBeCloseTo(rect.y, 0);
  }
});

test("touch swipes move the compact profile sheet only in the intended direction", async ({page}) => {
  await page.setViewportSize({width: 360, height: 610});
  const strip = page.locator(".profile-strip");
  await expect(strip).toBeVisible();
  const cdp = await page.context().newCDPSession(page);
  const swipe = async (dx: number, dy: number, open: boolean) => {
    const { y } = (await strip.boundingBox())!;
    const point = {x: 180, y: y + 6};
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchMove", touchPoints: [{x: point.x + dx, y: point.y + dy}],
    });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await expect(strip).toHaveAttribute("aria-expanded", String(open));
    await expect(page.locator(".profile-sheet")).not.toHaveAttribute("data-sliding", "true");
  };
  await swipe(80, 2, false);
  await swipe(0, 30, false);
  await swipe(0, -100, true);
  await swipe(0, -36, true);
  await swipe(0, 100, false);
});

test("the compact profile sheet cancels a drag and respects dialog focus and reduced motion", async ({page}) => {
  await page.setViewportSize({width: 420, height: 720});
  const strip = page.locator(".profile-strip");
  const sheet = page.locator(".profile-sheet");
  const drawer = page.locator("#profile-drawer");
  const settled = async (open: boolean) => {
    await expect(strip).toHaveAttribute("aria-expanded", String(open));
    await expect(sheet).not.toHaveAttribute("data-sliding", "true");
    await expect(drawer).toBeVisible({ visible: open });
    await expect(page.locator(".compact-home")).toBeVisible({ visible: !open });
  };
  await settled(false);
  for (const reason of ["Escape", "resize"]) {
    const handle = (await strip.boundingBox())!;
    await page.mouse.move(210, handle.y + 8);
    await page.mouse.down();
    await page.mouse.move(210, 235, {steps: 4});
    await expect(drawer).toBeVisible();
    if (reason === "Escape") await page.keyboard.press("Escape");
    else await page.setViewportSize({width: 419, height: 721});
    await expect(sheet).not.toHaveAttribute("data-sliding", "true");
    await page.mouse.up();
    await settled(false);
  }
  await page.keyboard.press("Control+f");
  await settled(true);
  await expect(page.locator("#profile-search")).toBeFocused();
  await page.locator("details.configuration-menu summary").click();
  await page.locator(".configuration-options").getByRole("button", {name: "Добавить подписку"}).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toBeHidden();
  await settled(true);
  await page.keyboard.press("Escape");
  await settled(false);
  await expect(strip).toBeFocused();
  await page.emulateMedia({ reducedMotion: "reduce" });
  await strip.press("Space");
  expect(await sheet.evaluate(el => el.getAnimations().length)).toBe(0);
  await settled(true);
  await page.keyboard.press("Escape");
  await settled(false);
});

test("an open add menu does not survive when the table is hidden by a narrower window", async ({page}) => {
  const menu = page.locator("details.configuration-menu");
  await menu.locator("summary").click();
  await expect(menu).toHaveAttribute("open", "");
  await page.setViewportSize({width: 420, height: 700});
  await expect(page.locator(".compact-home")).toBeVisible();
  await expect(menu).not.toHaveAttribute("open", "");
  await page.locator(".profile-strip").click();
  await expect(menu.locator("summary")).toBeVisible();
  await expect(menu.locator(".configuration-options")).not.toBeVisible();
});

test("update actions persist outside settings, guard edits and keep the window controls reachable", async ({ page }) => {
  const action = page.getByRole("button", { name: "Обновить и перезапустить", exact: true });
  await expect(action).toHaveCount(0);
  await page.getByRole("button", { name: "Настройки", exact: true }).click();
  await page.locator(".settings-tabs").getByRole("button", { name: "Обновления", exact: true }).click();
  const onExit = page.getByRole("switch", { name: "Устанавливать при выходе" });
  await expect(onExit).not.toBeChecked();
  await page.getByRole("button", { name: "Проверить", exact: true }).click();
  await page.getByRole("button", { name: "Скачать обновление", exact: true }).click();
  await expect(action).toBeEnabled();
  await onExit.click();
  await expect(action).toBeDisabled();
  await expect(page.getByRole("button", { name: "Установить обновление" })).toBeDisabled();
  await page.getByRole("button", { name: "Сохранить настройки" }).click();
  await expect(action).toBeEnabled();
  expect(await page.evaluate(() => (window as any).__sbpTest.view().settings.updates.install_on_exit)).toBe(true);
  await page.getByRole("button", { name: "Профили", exact: true }).click();
  for (const width of [1220, 861, 710, 620, 420, 360]) {
    await setRegularViewport(page, width, 720);
    await expect(action).toBeVisible();
    const gap = await page.evaluate(() => document.querySelector(".settings-floating-actions")!.getBoundingClientRect().left -
      document.querySelector(".title-update")!.getBoundingClientRect().right);
    expect(gap, "overlap at " + width).toBeGreaterThanOrEqual(0);
  }
  await action.click();
  await expect(action).toHaveCount(0);
});

test("an invalid new backup clears the previous restore target", async ({ page }) => {
  await page.getByRole("button", { name: "Настройки", exact: true }).click();
  await page.locator(".settings-tabs").getByRole("button", { name: "Резервные копии", exact: true }).click();
  const file = page.locator('#settings-form input[type="file"]');
  await file.setInputFiles({ name: "valid-backup.json", mimeType: "application/json", buffer: Buffer.from('{"profiles":[{}],"subscriptions":[]}') });
  await expect(page.getByRole("button", { name: "Восстановить", exact: true })).toBeVisible();
  await expect(page.locator(".backup-preview")).toContainText("valid-backup.json");
  await file.setInputFiles({ name: "broken-backup.json", mimeType: "application/json", buffer: Buffer.from("not JSON") });
  await expect(page.getByRole("button", { name: "Восстановить", exact: true })).toHaveCount(0);
  await expect(page.locator(".backup-preview")).toHaveCount(0);
  await expect(page.getByRole("log").locator(".error")).toHaveCount(1);
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("an empty server search stays above its dock and resets on reopen", async ({ page }) => {
  await page.evaluate(() => {
    const app = (window as any).__sbpTest;
    const sample = app.view().profiles[0];
    for (let i = 0; i < 8; i++) app.add({ ...sample, id: `extra-${i}`, server: `extra-${i}.example.test` });
  });
  await expect(page.locator('[data-protocol-id="extra-7"]')).toBeAttached({ timeout: 10000 });
  const picker = page.locator(".bottom-connection").getByRole("combobox", { name: "Сервер", exact: true });
  await picker.click();
  const popup = page.locator(".ui-select-popup:visible");
  await popup.getByLabel("Поиск вариантов").fill("no-such-server");
  await expect(popup.getByRole("status")).toHaveText("Ничего не найдено");
  const bounds = await popup.boundingBox();
  const anchor = await picker.boundingBox();
  expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(anchor!.y);
  await page.keyboard.press("Escape");
  await picker.click();
  await expect(popup.getByRole("status")).toBeHidden();
  await expect(popup.getByRole("option").first()).toBeVisible();
});

test("the add menu suggests editable groups only for composite profiles", async ({ page }) => {
  const menu = page.locator(".configuration-options");
  const dialog = page.getByRole("dialog");
  for (const [command, group] of [
    ["Цепочка прокси", "Chains"], ["Группа с автовыбором", "Policy Groups"],
    ["Конфигурация JSON", "Configs"], ["VLESS", "Без группы"],
  ]) {
    await page.locator(".configuration-menu summary").click();
    await menu.getByRole("button", { name: command, exact: true }).click();
    const input = dialog.locator('input[list="editor-groups"]');
    await expect(input).toHaveValue(group);
    await input.fill("Мои подключения");
    await expect(input).toHaveValue("Мои подключения");
    await dialog.getByRole("button", {name: "Закрыть редактор"}).click();
  }
  await expect(page.locator(".subscription-row .tree-toggle")).toHaveCount(3);
});

test("short windows keep menu entries and editor fields aligned as scrollbars appear", async ({page}) => {
  const resize = (height: number) => page.setViewportSize({ width: 900, height });
  const rect = async (selector: string) => {
    const { x, width } = (await page.locator(selector).first().boundingBox())!;
    return { x, width };
  };
  await resize(900);
  const add = page.locator(".configuration-menu summary");
  await add.click();
  const menu = page.locator(".configuration-options");
  const menuScroll = menu.getByRole("scrollbar");
  await expect(menuScroll).toHaveCount(0);
  const first = await rect(".configuration-options button");
  await resize(340);
  await expect(menuScroll).toBeVisible();
  expect(await rect(".configuration-options button")).toEqual(first);
  await page.keyboard.press("End");
  const last = menu.getByRole("button").last();
  await expect(last).toBeFocused();
  await expect(last).toBeInViewport({ ratio: .99 });
  await last.click({ trial: true, timeout: 2500 });
  await menu.getByRole("button", { name: "VLESS", exact: true }).click();
  const editor = page.locator(".connection-editor");
  const editorScroll = editor.getByRole("scrollbar", { name: "Прокрутка параметров профиля" });
  await expect(editorScroll).toBeVisible();
  const field = await rect(".connection-editor .editor-scroll input");
  await editorScroll.press("End");
  await expect(editor.getByRole("button", { name: /Редактировать JSON/ })).toBeInViewport({ ratio: .99 });
  await expect(editor.locator(".modal-actions")).toBeInViewport({ratio: .99});
  await resize(1100);
  await expect(editorScroll).toHaveCount(0);
  expect(await rect(".connection-editor .editor-scroll input")).toEqual(field);
});

test("creation menu remains reachable after the toolbar wraps", async ({ page }) => {
  await setRegularViewport(page, 640, 600);
  await page.locator(".configuration-menu summary").click();
  const menu = page.locator(".configuration-options");
  const bounds = await menu.boundingBox();
  expect(bounds!.x).toBeGreaterThanOrEqual(0);
  expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(640);
  await menu.getByRole("button", { name: "VMess", exact: true }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
});

test("errors stay in the log without switching panes or moving the layout", async ({ page }) => {
  const panel = page.getByRole("region", { name: "Логи подключения" });
  const separator = page.getByRole("separator", { name: "Высота логов" });
  const tab = page.getByRole("button", { name: "Логи", exact: true });
  const connections = page.getByRole("button", { name: "Соединения", exact: true });
  await connections.click();
  for (let i = 0; i < 8; i++) await separator.press("ArrowDown");
  await expect(separator).toHaveAttribute("aria-valuenow", "36");
  const box = await panel.boundingBox();
  const toolbar = await page.locator(".toolbar").boundingBox();
  await page.evaluate(() => (window as any).__sbpTest.fail());
  await expect(tab).toHaveAttribute("data-unread", "true");
  await expect(connections).toHaveClass(/active/);
  await expect(page.getByRole("alert")).toHaveCount(0);
  expect(await panel.boundingBox()).toEqual(box);
  expect(await page.locator(".toolbar").boundingBox()).toEqual(toolbar);
  await separator.press("ArrowUp");
  await expect(tab).toHaveAttribute("data-unread", "true");
  await tab.click();
  await expect(tab).not.toHaveAttribute("data-unread", "true");
  await expect(page.getByRole("log")).toContainText("Test connection failure");
});

test("pending connection names the requested profile before the native command resolves", async ({ page }) => {
  await page.evaluate(() => {
    const tauri = (window as any).__TAURI_INTERNALS__;
    const invoke = tauri.invoke;
    tauri.invoke = async (command: string, args: any) => {
      if (command === "connect_profile") {
        await new Promise<void>((done) => { (window as any).__sbpTest.resume = done; });
      }
      return invoke(command, args);
    };
  });
  const button = page.getByRole("button", { name: "Подключить", exact: true });
  await button.click();
  await expect(button).toBeDisabled();
  await expect(page.locator(".connection-name")).toContainText("Подключение");
  await expect(page.locator(".connection-name")).toContainText("Sofia");
  await expect(page.getByRole("log")).toContainText("Подключение: Sofia");
  await page.evaluate(() => (window as any).__sbpTest.resume());
  await expect(page.getByRole("log")).toContainText("Подключено: Sofia");
  await expect(page.locator(".connection-name")).not.toContainText("Подключение");
});

test("Windows runtime polling follows startup and switching without overlapping slow reads", async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(navigator, "userAgent", { value: "Windows NT 10.0" }));
  await page.clock.install({ time: new Date("2026-01-01T12:00:00Z") });
  await page.clock.pauseAt(new Date("2026-01-01T12:00:05Z"));
  await page.reload();
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const status = page.locator(".connection-name");
  await expect(button("Подключить")).toBeEnabled();
  await page.evaluate(() => {
    const api = (window as any).__TAURI_INTERNALS__;
    const fixture = (window as any).__sbpTest;
    const invoke = api.invoke;
    fixture.reads = 0;
    api.invoke = async (command: string, args: unknown) => {
      const result = await invoke(command, args);
      if (command !== "runtime_status" || !fixture.connections.length) return result;
      const read = ++fixture.reads;
      if (read === 1) return { ...result, state: "connecting" };
      if (read === 2) return { ...result, state: "switching" };
      if (read === 3) await new Promise<void>(resolve => { fixture.resume = resolve; });
      return result;
    };
  });
  const reads = () => page.evaluate(() => (window as any).__sbpTest.reads);
  await button("Подключить").dispatchEvent("click");
  await expect(button("Отключить")).toBeEnabled();
  await expect(status).toContainText("Подключение");
  await page.clock.runFor(150);
  await expect(status).toContainText("Переключение");
  await page.clock.runFor(150);
  expect(await reads()).toBe(3);
  await page.clock.runFor(400);
  expect(await reads()).toBe(3);
  await page.evaluate(() => (window as any).__sbpTest.resume());
  await expect(status).toContainText("Прокси включён");
  await page.clock.runFor(800);
  expect(await reads()).toBe(3);
  await page.clock.runFor(250);
  expect(await reads()).toBe(4);
});

test("automatic VPN conflict advice appears once in the log after Connect, without a dialog", async ({ page }) => {
  await page.evaluate(() => {
    const tauri = (window as any).__TAURI_INTERNALS__;
    const invoke = tauri.invoke;
    let started = false;
    const conflict = { id: 1, code: "vpn_route_amnezia", engine: "runtime", time: Math.floor(Date.now() / 1000), level: "warn" };
    tauri.invoke = async (command: string, args: any) => {
      if (command === "connect_profile") started = true;
      if (command === "engine_events" && started) return [conflict];
      return invoke(command, args);
    };
  });
  const logs = page.getByRole("log");
  await expect(logs).not.toContainText("Отключите VPN в Amnezia");
  await page.getByRole("button", { name: "Подключить", exact: true }).click();
  await expect(logs.locator(".warn").filter({ hasText: "Отключите VPN в Amnezia" })).toHaveCount(1);
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.getByRole("button", { name: "Скопировать логи", exact: true }).click();
  const copied = await page.evaluate(() => (window as any).__sbpTest.clipboard());
  expect(copied).toContain("Windows направляет трафик к серверу через Amnezia");
  expect(copied).not.toContain("vpn_route_amnezia");
});

test("engine warnings carry details and obey filters, copying and clearing", async ({ page }) => {
  await page.evaluate(() => {
    const tauri = (window as any).__TAURI_INTERNALS__;
    const invoke = tauri.invoke;
    tauri.invoke = async (command: string, args: any) => {
      if (command !== "engine_events") return invoke(command, args);
      const event = { engine: "Xray", time: 1735689600, protocol: "XHTTP" };
      return [
        { ...event, id: 1, code: "listener_ready", level: "info", port: 10808 },
        { ...event, id: 2, code: "probe_http_status", level: "warn", elapsed_ms: 52, http_status: 503 },
      ];
    };
  });
  const logs = page.getByRole("log");
  await expect(logs).toContainText("127.0.0.1:10808");
  await expect(logs).toContainText("HTTP 503, 52 мс");
  await page.getByRole("combobox", { name: "Уровень логов", exact: true }).click();
  await page.getByRole("option", { name: "Предупреждения", exact: true }).click();
  await expect(logs.locator(".warn")).toHaveCount(1);
  await page.getByRole("button", { name: "Скопировать логи", exact: true }).click();
  const copied = await page.evaluate(() => (window as any).__sbpTest.clipboard());
  expect(copied).toContain("WARN Xray (XHTTP)");
  expect(copied).not.toContain("INFO");
  await page.getByRole("button", { name: "Очистить логи", exact: true }).click();
  await expect(logs).toContainText("Событий пока нет");
  await page.evaluate(() => (window as any).__sbpTest.fail());
  await expect(logs).toContainText("Нет событий по фильтру");
  await expect(logs.locator(".warn")).toHaveCount(0);
});

test("settings remember their tab and start a different section at the top", async ({page}) => {
  await setRegularViewport(page, 640, 480);
  await page.getByRole("button", {name:"Настройки",exact:true}).click();
  await page.locator(".settings-tabs").getByRole("button",{name:"DNS",exact:true}).click();
  await page.locator("#settings-form").evaluate(el=>el.scrollTop=el.scrollHeight);
  expect(await page.locator("#settings-form").evaluate(el=>el.scrollTop)).toBeGreaterThan(0);
  await page.locator(".settings-tabs").getByRole("button",{name:"TUN",exact:true}).click();
  expect(await page.locator("#settings-form").evaluate(el=>el.scrollTop)).toBe(0);
  await page.getByRole("button",{name:"Профили",exact:true}).click();
  await page.getByRole("button",{name:"Настройки",exact:true}).click();
  await expect(page.locator('.settings-tabs [aria-current="page"]')).toHaveText("TUN");
  await expect(page.getByLabel("MTU",{exact:true})).toBeVisible();
  await page.setViewportSize({width:1220,height:780});
  const backupTab = page.locator(".settings-tabs").getByRole("button",{name:"Резервные копии",exact:true});
  await backupTab.click();
  await setRegularViewport(page, 480, 600);
  await expect.poll(async () => {
    const box = (await backupTab.boundingBox())!;
    return box.x >= 0 && box.x + box.width <= 480;
  }).toBe(true);
  await expect(page.getByRole("button",{name:"Создать резервную копию",exact:true})).toBeVisible();
});

for (const width of [360, 480, 701, 961]) test(`overflowing settings tabs show complete labels without changing the active page at ${width}px`, async ({ page }) => {
  await setRegularViewport(page, width, 600);
  await page.getByRole("button", { name: "Настройки", exact: true }).click();
  const next = page.getByRole("button", { name: "Следующие разделы настроек", exact: true });
  const previous = page.getByRole("button", { name: "Предыдущие разделы настроек", exact: true });
  await expect(previous).toBeDisabled();
  const tabs = page.locator(".settings-tabs-list .settings-tab");
  const visible = new Set<string>();
  for (let i = 0; i <= 6; i++) {
    const captions = await tabs.evaluateAll(items => {
      const box = items[0].closest(".settings-tabs-viewport")!.getBoundingClientRect();
      return items.flatMap(item => {
        const r = item.getBoundingClientRect();
        const left = Math.max(box.left, r.left), right = Math.min(box.right, r.right);
        if (right - left < 1 || !item.contains(document.elementFromPoint((left + right) / 2, r.top + r.height / 2))) return [];
        return [{ label: item.textContent!, clipped: r.width - (right - left) }];
      });
    });
    for (const {label, clipped} of captions) {
      expect(clipped, label).toBeLessThanOrEqual(1);
      visible.add(label);
    }
    if (await next.isDisabled()) break;
    await next.click();
  }
  expect([...visible]).toEqual(await tabs.allTextContents());
  await expect(next).toBeDisabled();
  const updates = page.locator(".settings-tabs").getByRole("button", { name: "Обновления", exact: true });
  await expect(updates).toBeInViewport({ ratio: 1 });
  await updates.click();
  for (let i = 0; i < 5 && await previous.isEnabled(); i++) await previous.click();
  await expect(previous).toBeDisabled();
  await expect(page.locator(".settings-tabs").getByRole("button", { name: "Основные", exact: true })).toBeInViewport({ ratio: 1 });
  await expect(updates).toHaveAttribute("aria-current", "page");
  await page.setViewportSize({ width: 1220, height: 780 });
  await expect(next).toHaveCount(0);
  await expect(updates).toBeInViewport({ ratio: 1 });
});

test("dialogs contain keyboard focus and Escape closes a popup before its editor", async ({page}) => {
  const add=page.locator(".configuration-menu summary");
  for(const name of ["VLESS","Добавить подписку","Ссылки или файл"]) {
    await add.click();
    await page.locator(".configuration-options").getByRole("button",{name,exact:name!=="Ссылки или файл"}).click();
    const dialog=page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    for(let i=0;i<20;i++) await page.keyboard.press("Tab");
    expect(await dialog.evaluate(el=>el.contains(document.activeElement))).toBe(true);
    if(name==="VLESS") {
      await dialog.locator(".ui-select-trigger").first().click();
      await expect(page.locator('.ui-select-popup:popover-open')).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(dialog).toBeVisible();
      await expect(page.locator('.ui-select-popup:popover-open')).toHaveCount(0);
    }
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(add).toBeFocused();
  }
});

test("an empty profile search has a direct reset action", async ({page}) => {
  await page.getByLabel("Поиск профилей").fill("no-such-profile");
  await expect(page.getByText("Профили не найдены",{exact:true})).toBeVisible();
  await page.getByRole("button",{name:"Сбросить поиск",exact:true}).click();
  await expect(page.getByLabel("Поиск профилей")).toHaveValue("");
  await expect(page.getByLabel("Поиск профилей")).toBeFocused();
  await expect(page.locator('[data-protocol-id="one"]')).toBeVisible();
});

test("settings keep one vertical flow, a full width tab strip and final fields clear of the log overlay", async ({ page }) => {
  for (const width of [1220, 800, 480]) {
    await setRegularViewport(page, width, 600);
    await page.getByRole("button", { name: "Настройки", exact: true }).click();
    await page.locator(".settings-tabs").getByRole("button", { name: "Основные", exact: true }).click();
    const rows = await page.locator(".settings-general > .setting-row").evaluateAll(elements => elements.map(element => {
      const { top, bottom, left, right } = element.getBoundingClientRect();
      return { top, bottom, left, right };
    }));
    expect(rows.length).toBeGreaterThan(1);
    for (let index = 1; index < rows.length; index++) {
      expect(rows[index].top).toBeGreaterThanOrEqual(rows[index - 1].bottom);
      expect(rows[index].left).toBe(rows[0].left);
      expect(rows[index].right).toBe(rows[0].right);
    }
    await page.locator(".settings-tabs").getByRole("button", { name: "DNS", exact: true }).click();
    const form = page.locator("#settings-form");
    await form.evaluate(el => { el.scrollTop = el.scrollHeight; });
    const bounds = await form.evaluate(el => {
      const last = el.querySelector("textarea")!.getBoundingClientRect();
      const dock = document.querySelector(".connection-log")!.getBoundingClientRect();
      const tabs = document.querySelector(".settings-tabs")!.getBoundingClientRect();
      return { bottom: last.bottom, dockTop: dock.top, right: tabs.right,
        horizontalOverflow: el.scrollWidth > el.clientWidth };
    });
    expect(bounds.bottom).toBeLessThanOrEqual(bounds.dockTop);
    expect(bounds.right).toBe(width);
    expect(bounds.horizontalOverflow).toBe(false);
    await page.screenshot({path:`artifacts/settings-final-field-${width}.png`});
    const save = await page.getByRole("button", { name: "Сохранить настройки", exact: true }).boundingBox();
    expect(save!.y + save!.height).toBeLessThanOrEqual(30);
  }
});

test("recovery keeps an error once and permits another identical failure", async ({ page }) => {
  const errors = page.getByRole("log").locator(".error");
  await page.evaluate(() => (window as any).__sbpTest.fail());
  await expect(errors).toContainText("Test connection failure");
  await page.evaluate(() => (window as any).__sbpTest.recover());
  await expect(page.getByRole("log")).toContainText("Подключено");
  await expect(errors).toHaveCount(1);
  await page.evaluate(() => (window as any).__sbpTest.fail());
  await expect(errors).toHaveCount(2);
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("filtered actions never target a hidden selection or change the connection picker", async ({ page }) => {
  const search = page.getByRole("searchbox", { name: "Поиск профилей" });
  const actions = page.getByRole("button", { name: "Действия", exact: true });
  const clone = page.getByRole("menuitem", { name: "Клонировать выбранные" });
  const first = page.locator('[data-profile-id="one"]');
  await first.locator(".server-cell").click();
  await search.fill("Amsterdam");
  await actions.click();
  await clone.click();
  await expect(page.locator('[data-protocol-id="twocopy"]')).toBeVisible();
  await search.fill("no-such-profile");
  await actions.click();
  await expect(page.getByRole("menu")).toBeVisible();
  await expect(clone).toHaveCount(0);
  await page.keyboard.press("Escape");
  await search.fill("");
  await expect(first).toHaveAttribute("aria-selected", "false");
  await expect(page.locator('[data-protocol-id="onecopy"]')).toHaveCount(0);
  await expect(page.locator("#connection-protocol")).toHaveValue("one");
});

test("folding groups removes only hidden targets from keyboard actions", async ({ page }) => {
  const first = page.locator('[data-profile-id="one"]');
  await first.locator(".server-cell").click();
  await page.locator('[data-profile-id="three"] .server-cell').click({ modifiers: ["Control"] });
  await page.getByRole("button", { name: "Свернуть SBP", exact: true }).click();
  await page.keyboard.press("Delete");
  const confirmation = page.getByRole("dialog", { name: "Удалить 1 профиль?" });
  await expect(confirmation.locator(".deletion-list li")).toHaveText(["Telemost"]);
  await confirmation.getByRole("button", { name: "Отмена", exact: true }).click();
  await page.getByRole("button", { name: "Развернуть SBP", exact: true }).click();
  await expect(first).toHaveAttribute("aria-selected", "false");
  await expect(page.locator('[data-profile-id="three"]')).toHaveAttribute("aria-selected", "true");
  await expect(page.locator("#connection-protocol")).toHaveValue("one");
});

test("context deletion confirms the selected profiles and cancellation preserves them", async ({ page }) => {
  await page.getByRole("searchbox", { name: "Поиск профилей" }).fill("sofia");
  await expect(page.locator("[data-profile-id]")).toHaveCount(1);
  const row = page.locator('[data-profile-id="one"]');
  await row.click();
  await row.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Удалить выбранные" }).click();
  const confirmation = page.getByRole("dialog", { name: "Удалить 1 профиль?" });
  await expect(confirmation).toBeVisible();
  await expect(confirmation.locator(".deletion-list li")).toHaveText(["Sofia · основной"]);
  expect(await page.evaluate(() => (window as any).__sbpTest.view().profiles.length)).toBe(3);
  await confirmation.getByRole("button", { name: "Отмена", exact: true }).click();
  await expect(confirmation).toHaveCount(0);
  await expect(row).toBeVisible();
  expect(await page.evaluate(() => (window as any).__sbpTest.view().profiles.length)).toBe(3);
  await row.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Удалить выбранные" }).click();
  await confirmation.getByRole("button", { name: "Удалить", exact: true }).click();
  await expect(confirmation).toHaveCount(0);
  await expect(row).toHaveCount(0);
  await page.getByRole("searchbox", { name: "Поиск профилей" }).fill("");
  await expect(page.locator("[data-profile-id]")).toHaveCount(2);
  await expect(page.locator('[data-profile-id="two"]')).toBeVisible();
  await expect(page.locator('[data-profile-id="three"]')).toBeVisible();
});

test("selecting servers keeps toolbar controls and geometry unchanged", async ({ page }) => {
  const toolbar = page.locator(".profiles-page .toolbar");
  const one = page.locator('[data-profile-id="one"]');
  const two = page.locator('[data-profile-id="two"]');
  const controls = () => toolbar.locator(":scope > *").evaluateAll(elements => elements.map(element => {
    const { x, y, width, height } = element.getBoundingClientRect();
    return { text: element.textContent, x, y, width, height };
  }));
  for (const width of [1220, 640]) {
    await setRegularViewport(page, width, 780);
    await page.getByLabel("Свободная область списка").click();
    const originalControls = await controls();
    const originalBounds = await toolbar.boundingBox();
    await one.locator(".server-cell").click();
    await expect(one).toHaveAttribute("aria-selected", "true");
    expect(await controls()).toEqual(originalControls);
    expect(await toolbar.boundingBox()).toEqual(originalBounds);
    await two.locator(".server-cell").click({ modifiers: ["Control"] });
    await expect(page.locator('.server-entry[aria-selected="true"]')).toHaveCount(2);
    expect(await controls()).toEqual(originalControls);
    expect(await toolbar.boundingBox()).toEqual(originalBounds);
    await expect(toolbar.getByRole("button", { name: /Удалить/ })).toHaveCount(0);
  }
});

test("import retains content and logs each failed attempt", async ({
  page,
}) => {
  await page.locator(".configuration-menu summary").click();
  await page
    .getByRole("button", { name: "Ссылки или файл", exact: false })
    .click();
  await page.getByLabel("Ссылки или конфигурация").fill("invalid://bad");
  await page
    .getByRole("button", { name: "Импортировать", exact: true })
    .click();
  const errors = page.locator(".log-lines .error");
  await expect(errors).toContainText("Неизвестный формат ссылки");
  await page.getByRole("button", { name: "Импортировать", exact: true }).click();
  await expect(errors).toHaveCount(2);
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(page.getByLabel("Ссылки или конфигурация")).toHaveValue(
    "invalid://bad",
  );
});

test("desktop layout is compact and connection remains truthful", async ({
  page,
}) => {
  expect(
    (await page.locator(".profiles-page .toolbar").boundingBox())!.height,
  ).toBeLessThanOrEqual(36);
  const search = page.locator(".search");
  const compact = await search.evaluate(el => getComputedStyle(el).getPropertyValue("--ui-compact-row").trim());
  await expect(search).toHaveCSS("height", compact);
  expect(parseFloat(compact)).toBeLessThanOrEqual(24);
  await page.setViewportSize({ width: 1220, height: 780 });
  await expect(page.getByText("Не подключено", { exact: true })).toBeVisible();
  const row = await page.locator("[data-profile-id]").first().boundingBox();
  expect(row!.height).toBeLessThanOrEqual(90);
  await page.screenshot({ path: "artifacts/sbp-app-desktop.png" });
});

test("mobile layout fits screen width", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth > innerWidth,
  );
  expect(overflow).toBe(false);
  await expect(
    page.getByRole("button", { name: "Подключить", exact: true }).first(),
  ).toBeVisible();
  await page.screenshot({ path: "artifacts/sbp-app-android-layout.png" });
});

test("context actions select without connecting, clone, move and test", async ({
  page,
}) => {
  const row = page.locator('[data-profile-id="one"]');
  await row.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Выбрать активным" }).click();
  await expect(page.getByText("Не подключено", { exact: true })).toBeVisible();
  await row.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Клонировать выбранные" }).click();
  await expect(page.locator("[data-protocol-id]")).toHaveCount(4);
  await page.locator('[data-protocol-id="onecopy"]').click({ button: "right" });
  const copy = page.locator('[data-profile-id="onecopy"]');
  await page.getByRole("menuitem", { name: "Перенести в группу" }).click();
  await page.getByRole("dialog").getByRole("combobox").fill("Personal");
  await page.getByRole("button", { name: "Перенести 1" }).click();
  await expect(
    copy.locator("xpath=preceding-sibling::tr[@data-section-key][1]"),
  ).toHaveAttribute("data-section-key", "group:Personal");
  await copy.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Реальная задержка" }).click();
  await expect(copy).toContainText("42 мс");
  await expect(page.getByText("Не подключено", { exact: true })).toBeVisible();
  await page.getByRole("radio", { name: "VPN устройства", exact: true }).click();
  await expect(page.getByRole("radio", { name: "VPN устройства", exact: true })).toBeChecked();
  await page.getByRole("radiogroup", { name: "Режим маршрутизации", exact: true })
    .getByRole("radio", { name: "Весь трафик", exact: true }).click();
  await expect(page.getByText("Не подключено", { exact: true })).toBeVisible();
});

test("automatic fallback keeps the main disconnect action available", async ({ page }) => {
  await page.getByRole("button", { name: "Подключить", exact: true }).click();
  await page.evaluate(() => (window as any).__sbpTest.failover("two"));
  await expect(page.locator(".connection-name strong")).toHaveText("Amsterdam · резерв");
  await expect(page.getByRole("button", { name: "Переключить", exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "Отключить", exact: true }).click();
  await expect(page.getByRole("button", { name: "Подключить", exact: true })).toBeVisible();
  expect(await page.evaluate(() => (window as any).__sbpTest.connections)).toEqual(["one"]);
});

test("tree navigation and explicit server switching replace removed pages", async ({
  page,
}) => {
  const nav = page.getByRole("navigation", { name: "Основная навигация" });
  await expect(nav.getByRole("button")).toHaveCount(2);
  for (const label of ["Подписки", "Журнал", "Группы", "Обновления"])
    await expect(
      nav.getByRole("button", { name: label, exact: true }),
    ).toHaveCount(0);
  for (const name of ["Порт", "Транспорт", "TLS"])
    await expect(
      page.getByRole("columnheader", { name, exact: true }),
    ).toBeVisible();
  await page
    .getByRole("button", {
      name: "Свернуть SBP",
      exact: true,
    })
    .click();
  await expect(page.locator('[data-protocol-id="one"]')).toHaveCount(0);
  await page.getByLabel("Поиск профилей").fill("Sofia");
  await expect(page.locator('[data-profile-id="one"]')).toBeVisible();
  await page.getByLabel("Поиск профилей").fill("");
  await expect(page.locator('[data-protocol-id="one"]')).toHaveCount(0);
  await page.getByRole("combobox", { name: "Сервер", exact: true }).click();
  await page
    .getByRole("option", { name: "nl.example.test", exact: true })
    .click();
  await expect(page.locator("#connection-protocol")).toHaveValue("two");
  expect(
    await page.evaluate(() => (window as any).__sbpTest.connections),
  ).toEqual([]);
  await page.getByRole("button", { name: "Подключить", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Отключить", exact: true }),
  ).toBeVisible();
  await page.getByRole("combobox", { name: "Сервер", exact: true }).click();
  await page
    .getByRole("option", { name: "bg.example.test", exact: true })
    .click();
  await page.getByRole("button", { name: "Переключить", exact: true }).click();
  await expect
    .poll(() => page.evaluate(() => (window as any).__sbpTest.connections))
    .toEqual(["two", "one"]);
  await page.getByRole("button", { name: "Настройки", exact: true }).click();
  await page.getByRole("button", { name: "Обновления", exact: true }).click();
  await page.getByLabel("Проверять автоматически").uncheck();
  await page.getByRole("button", { name: "Основные", exact: true }).click();
  await page
    .getByRole("button", { name: "Сохранить настройки", exact: true })
    .click();
  await expect
    .poll(() =>
      page.evaluate(
        () => (window as any).__sbpTest.view().settings.updates.automatic,
      ),
    )
    .toBe(false);
  await expect(page.locator("form form")).toHaveCount(0);
});

test("subscription actions live in Add and bottom logs stay available", async ({
  page,
}) => {
  await expect(
    page.getByRole("region", { name: "Логи подключения" }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: /^(Скрыть|Показать|Закрыть) логи$/ }),
  ).toHaveCount(0);
  await page.locator('[data-protocol-id="one"]').dblclick();
  await page.getByRole("button", { name: "Подключить", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Отключить", exact: true }),
  ).toBeVisible();
  await expect(page.getByRole("log")).toContainText("Sofia · основной");
  await expect(page.locator(".window-bar")).not.toContainText("SBP");
  await page.locator(".configuration-menu summary").click();
  await expect(page.getByRole("button", { name: "Добавить SBP", exact: true })).toHaveCount(0);
  await page
    .getByRole("button", { name: "Добавить подписку", exact: true })
    .click();
  await expect(
    page.getByRole("dialog", { name: "Добавить подписку", exact: true }),
  ).toBeVisible();
});

test("protocol blocks share a server row and change the correct profile metadata and context target", async ({
  page,
}) => {
  await page.evaluate(() =>
    localStorage.setItem(
      "sbp.connection-folds",
      JSON.stringify([JSON.stringify(["group:SBP", "bg.example.test"])]),
    ),
  );
  await page.reload();
  await expect(page.locator('[data-protocol-id="one"]')).toBeVisible();
  await page.evaluate(() => {
    const t = (window as any).__sbpTest;
    const p = t.view().profiles[0];
    t.add({
      ...p,
      id: "awg",
      name: "Sofia AWG",
      protocol: "amneziawg",
      port: 51820,
      transport: "udp",
      tls: "none",
    });
  });
  await expect(page.locator('[data-protocol-id="awg"]')).toBeVisible({
    timeout: 8000,
  });
  await expect(page.locator("[data-profile-id]")).toHaveCount(3);
  await page.locator('[data-protocol-id="awg"]').click();
  await expect(page.locator('[data-profile-id="awg"]')).toHaveCount(0);
  await expect(page.locator("#connection-protocol")).toHaveValue("one");
  await expect(page.locator('[data-protocol-id="awg"]')).toHaveAttribute(
    "aria-pressed",
    "false",
  );
  await page.locator('[data-protocol-id="awg"]').dblclick();
  await expect(page.locator("#connection-protocol")).toHaveValue("awg");
  await expect(page.locator('[data-profile-id="awg"]')).toContainText("51820");
  await expect(page.locator('[data-profile-id="awg"]')).toContainText("udp");
  expect(
    await page.evaluate(() => (window as any).__sbpTest.connections),
  ).toEqual([]);
  await page.locator('[data-protocol-id="one"]').dblclick();
  await page.getByRole("button", { name: "Подключить", exact: true }).click();
  await expect(page.locator('[data-protocol-id="one"]')).toHaveClass(/live/);
  await expect(page.locator('[data-protocol-id="one"]')).not.toContainText(
    "Подключён",
  );
  await page.locator('[data-protocol-id="awg"]').click();
  await expect(page.locator('[data-protocol-id="awg"]')).toHaveAttribute(
    "aria-description",
    "Не подключён",
  );
  await expect(page.locator('[data-protocol-id="awg"]')).not.toContainText(
    "Выбран",
  );
  await expect(page.locator('[data-protocol-id="one"]')).toHaveAttribute(
    "aria-description",
    "Выбран и подключён",
  );
  expect(
    await page.evaluate(() => (window as any).__sbpTest.connections),
  ).toEqual(["one"]);
  const serverRow = page.locator('[data-profile-id="one"]');
  expect((await serverRow.boundingBox())!.height).toBeLessThanOrEqual(36);
  await expect(
    page.getByRole("button", { name: /^(Свернуть|Развернуть) сервер / }),
  ).toHaveCount(0);
  await expect(serverRow.locator(".protocol-block.live")).toHaveCount(1);
  const titleBox = (await serverRow.locator(".server-title").boundingBox())!;
  const protocolsBox = (await serverRow
    .locator(".protocol-blocks")
    .boundingBox())!;
  expect(
    Math.abs(
      titleBox.y +
        titleBox.height / 2 -
        protocolsBox.y -
        protocolsBox.height / 2,
    ),
  ).toBeLessThanOrEqual(1);
  await serverRow.locator(".port-column").dblclick();
  const editor = page.getByRole("dialog", { name: "Изменить VLESS", exact: true });
  await expect(editor).toBeVisible();
  await expect(editor.getByLabel("Название", { exact: true })).toHaveValue("Sofia · основной");
  expect(
    await page.evaluate(() => (window as any).__sbpTest.connections),
  ).toEqual(["one"]);
  await editor.getByRole("button", { name: "Закрыть редактор" }).click();
  await page.locator('[data-protocol-id="awg"]').dblclick();
  await expect(page.locator('[data-protocol-id="awg"]')).toHaveClass(/live/);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.locator('[data-protocol-id="one"]')).not.toHaveClass(
    /live/,
  );
  expect(
    await page.evaluate(() => (window as any).__sbpTest.connections),
  ).toEqual(["one", "awg"]);
  await page.locator('[data-protocol-id="awg"]').dblclick();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(
    await page.evaluate(() => (window as any).__sbpTest.connections),
  ).toEqual(["one", "awg"]);
  await page.getByRole("button", { name: "Отключить", exact: true }).click();
  await expect(page.locator(".protocol-block.live")).toHaveCount(0);
  await page.locator('[data-protocol-id="one"]').click();
  await page.locator('[data-protocol-id="awg"]').click({ button: "right" });
  await page.getByRole("menuitem", { name: "Клонировать выбранные" }).click();
  await expect(page.locator('[data-protocol-id="awgcopy"]')).toBeVisible();
  await expect(page.locator('[data-protocol-id="onecopy"]')).toHaveCount(0);
});

test("bottom dock stays visible while logs resize on desktop and mobile", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1220, height: 780 });
  await expect(page.locator(".sidebar")).toHaveCount(0);
  const dock = await page
    .getByRole("region", { name: "Состояние подключения" })
    .boundingBox();
  expect(dock!.y + dock!.height).toBe(780);
  const panel = page.getByRole("region", { name: "Логи подключения" });
  const initial = (await panel.boundingBox())!;
  const grip = (await page
    .getByRole("separator", { name: "Высота логов" })
    .boundingBox())!;
  await page.mouse.move(grip.x + 200, grip.y + 3);
  await page.mouse.down();
  await page.mouse.move(grip.x + 200, grip.y - 57, { steps: 5 });
  await page.mouse.up();
  expect((await panel.boundingBox())!.height).toBeGreaterThan(
    initial.height + 40,
  );
  await expect(
    page.getByRole("button", { name: "Открепить логи", exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Свернуть логи", exact: true }),
  ).toHaveCount(0);
  await expect(panel).toHaveClass(/log-docked/);
  await expect(
    page.getByRole("button", { name: "Закрыть логи", exact: true }),
  ).toHaveCount(0);
  await page.setViewportSize({ width: 390, height: 844 });
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth > innerWidth,
    ),
  ).toBe(false);
  await expect(
    page.getByRole("button", { name: "Подключить", exact: true }),
  ).toBeVisible();
});

test("row clicks highlight, row double-click opens its editor, and protocol double-click selects without editing", async ({
  page,
}) => {
  const row = page.locator('[data-profile-id="two"]');
  await row.click();
  await expect(row).toHaveAttribute("aria-selected", "true");
  await row.click();
  await expect(row).toHaveAttribute("aria-selected", "false");
  await row.click();
  await expect(row).toHaveAttribute("aria-selected", "true");
  await expect(page.locator("#connection-protocol")).toHaveValue("one");
  expect(
    await page.evaluate(() => (window as any).__sbpTest.view().selected),
  ).toBe("one");
  await row.click({ button: "right" });
  await page
    .getByRole("menuitem", { name: "Выбрать активным", exact: true })
    .click();
  await expect(page.locator("#connection-protocol")).toHaveValue("two");
  expect(
    await page.evaluate(() => (window as any).__sbpTest.connections),
  ).toEqual([]);
  await page.locator('[data-profile-id="one"] .server-title').dblclick();
  const editor = page.getByRole("dialog", { name: "Изменить VLESS", exact: true });
  await expect(editor).toBeVisible();
  await expect(editor.getByLabel("Название", { exact: true })).toHaveValue("Sofia · основной");
  await expect(page.locator("#connection-protocol")).toHaveValue("two");
  expect(
    await page.evaluate(() => (window as any).__sbpTest.view().selected),
  ).toBe("two");
  expect(
    await page.evaluate(() => (window as any).__sbpTest.connections),
  ).toEqual([]);
  await editor.getByRole("button", { name: "Закрыть редактор" }).click();
  await page.locator('[data-protocol-id="one"]').dblclick();
  await expect(page.locator("#connection-protocol")).toHaveValue("one");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  const actions = page.getByRole("button", { name: "Действия", exact: true });
  await actions.click();
  await expect(page.getByRole("menu")).toBeVisible();
  await actions.click();
  await expect(page.getByRole("menu")).toHaveCount(0);
  const blank = page.getByLabel("Свободная область списка");
  await expect(blank).toBeVisible();
  await blank.click({ button: "right" });
  await expect(
    page.getByRole("menuitem", { name: "Добавить подписку", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("menuitem", { name: "Изменить", exact: true }),
  ).toHaveCount(0);
  await page
    .getByRole("menuitem", {
      name: "Импортировать ссылки или файл",
      exact: true,
    })
    .click();
  await expect(page.getByLabel("Группа", { exact: true })).toHaveValue(
    "Без группы",
  );
  await page.getByRole("button", { name: "Закрыть диалог" }).click();
  await expect(
    page.locator(".subscription-row").filter({ hasText: "Без группы" }),
  ).toBeVisible();
});
test("sort shows its direction and dragging logs down leaves an expandable strip", async ({
  page,
}) => {
  await expect(page.getByLabel("Сортировка", { exact: true })).toHaveCount(0);
  const header = page.getByRole("columnheader", {
    name: "Сервер",
    exact: true,
  });
  await header.getByRole("button").click();
  await expect(header).toHaveAttribute("aria-sort", "ascending");
  await expect(page.locator("[data-profile-id]").first()).toHaveAttribute(
    "data-profile-id",
    "one",
  );
  await header.getByRole("button").click();
  await expect(header).toHaveAttribute("aria-sort", "descending");
  await expect(page.locator("[data-profile-id]").first()).toHaveAttribute(
    "data-profile-id",
    "two",
  );
  await header.getByRole("button").click();
  await expect(header).toHaveAttribute("aria-sort", "none");
  await expect(page.locator("[data-profile-id]").first()).toHaveAttribute(
    "data-profile-id",
    "one",
  );
  for (const label of ["Порт", "Транспорт", "TLS", "TCP", "HTTPS", "Скорость"]) {
    const column = page.getByRole("columnheader", { name: label, exact: true });
    await column.getByRole("button").click();
    await expect(column).toHaveAttribute(
      "aria-sort",
      label === "Скорость" ? "descending" : "ascending",
    );
    await column.getByRole("button").click();
    await expect(column).toHaveAttribute(
      "aria-sort",
      label === "Скорость" ? "ascending" : "descending",
    );
    await column.getByRole("button").click();
    await expect(column).toHaveAttribute("aria-sort", "none");
  }
  await page
    .getByRole("columnheader", { name: "Порт", exact: true })
    .getByRole("button")
    .click();
  await expect(header).toHaveAttribute("aria-sort", "none");
  const panel = page.getByRole("region", { name: "Логи подключения" }),
    size = (await panel.boundingBox())!,
    grip = (await page
      .getByRole("separator", { name: "Высота логов" })
      .boundingBox())!;
  await page.mouse.move(grip.x + 160, grip.y + 3);
  await page.mouse.down();
  await page.mouse.move(grip.x + 160, grip.y + size.height - 20, { steps: 8 });
  await page.mouse.up();
  await expect(panel).toBeVisible();
  expect((await panel.boundingBox())!.height).toBe(36);
  const strip = (await page
    .getByRole("separator", { name: "Высота логов" })
    .boundingBox())!;
  await page.mouse.move(strip.x + 160, strip.y + 3);
  await page.mouse.down();
  await page.mouse.move(strip.x + 160, strip.y - 120, { steps: 8 });
  await page.mouse.up();
  expect((await panel.boundingBox())!.height).toBeGreaterThan(150);
  await expect(page.getByRole("log")).toContainText("Отключено");
});

test("logs filter by text and severity without discarding history", async ({
  page,
}) => {
  const logs = page.getByRole("log");
  await expect(logs).toContainText("Отключено");
  await page.getByRole("button", { name: "Подключить", exact: true }).click();
  await expect(logs).toContainText("Sofia");
  const search = page.getByRole("searchbox", { name: "Фильтр логов" });
  await search.fill("SOFIA");
  await expect(logs).toContainText("Sofia");
  await expect(logs).not.toContainText("Отключено");
  await page
    .getByRole("button", { name: "Скопировать логи", exact: true })
    .click();
  const copied = await page.evaluate(() =>
    (window as any).__sbpTest.clipboard(),
  );
  expect(copied).toContain("Sofia");
  expect(copied).toContain("INFO");
  expect(copied).not.toContain("Отключено");
  await expect(
    page.getByRole("button", { name: "Скопировать логи", exact: true }),
  ).toHaveAttribute("aria-description", "Скопировано");
  await page
    .getByRole("combobox", { name: "Уровень логов", exact: true })
    .click();
  await page.getByRole("option", { name: "Ошибки", exact: true }).click();
  await expect(logs).toContainText("Нет событий по фильтру");
  const separator = page.getByRole("separator", { name: "Высота логов" });
  for (let i = 0; i < 8; i++) await separator.press("ArrowDown");
  await expect(separator).toHaveAttribute("aria-valuenow", "36");
  await expect(page.locator(".log-content")).toBeHidden();
  expect(
    await page
      .locator(".log-lines")
      .evaluate((e) => getComputedStyle(e).overflow),
  ).toBe("hidden");
  const panel = (await page
    .getByRole("region", { name: "Логи подключения" })
    .boundingBox())!;
  const heading = (await page.locator(".log-heading").boundingBox())!;
  expect(heading.y + heading.height).toBeLessThanOrEqual(
    panel.y + panel.height,
  );
  for (let i = 0; i < 8; i++) await separator.press("ArrowUp");
  await expect(page.locator(".log-content")).toBeVisible();
  await expect(search).toHaveValue("SOFIA");
  await search.fill("");
  await page.evaluate(() => (window as any).__sbpTest.fail());
  await expect(logs).toContainText("Test connection failure");
  await expect(logs).not.toContainText("INFO");
  await expect(logs).not.toContainText("Отключено");
  await page
    .getByRole("combobox", { name: "Уровень логов", exact: true })
    .click();
  await page.getByRole("option", { name: "Все события", exact: true }).click();
  await search.fill("");
  await expect(logs).toContainText("Отключено");
  await expect(logs).toContainText("Sofia");
  await page
    .getByRole("button", { name: "Очистить логи", exact: true })
    .click();
  await expect(logs).toContainText("Событий пока нет");
  await expect(
    page.getByRole("button", { name: "Скопировать логи", exact: true }),
  ).toBeDisabled();
});

test("subscription usage, routing presets and diagnostics are exposed without outline focus", async ({
  page,
}) => {
  await page.evaluate(() =>
    (window as any).__sbpTest.subscription({
      id: "quota",
      name: "Quota",
      kind: "external",
      error: "subscription_refresh_failed",
      expires_at: "2030-01-01T00:00:00Z",
      active: true,
      refreshed_at: 1700000000,
      usage: {
        upload: 1073741824,
        download: 1073741824,
        total: 10 * 1073741824,
      },
      routing: [{ kind: "geosite", value: "ru", action: "direct" }],
    }),
  );
  await expect(page.locator(".subscription-usage")).toContainText(
    "8 из 10 ГБ",
    { timeout: 8000 },
  );
  await expect(page.locator(".subscription-error")).toHaveText(
    "Не удалось обновить подписку",
  );
  await expect(page.getByRole("log")).toContainText("Подписка Quota: Не удалось обновить подписку");
  await expect(page.locator(".subscription-expiry")).not.toContainText("!");
  await page
    .getByRole("button", { name: "Параметры Quota", exact: true })
    .click();
  const routing = page.getByLabel("Правила подписки (1)");
  await expect(routing).toBeChecked();
  await page.getByText("Правила подписки (1)", { exact: true }).click();
  await expect(routing).toBeChecked();
  await routing.click();
  await expect(routing).not.toBeChecked();
  await routing.click();
  await expect(routing).toBeChecked();
  await page.getByRole("button", { name: "Настройки", exact: true }).click();
  await page
    .getByRole("button", { name: "Маршрутизация", exact: true })
    .click();
  await page.getByLabel("Локальная сеть напрямую", { exact: true }).check();
  await page
    .getByLabel("Блокировать рекламу", {
      exact: true,
    })
    .check();
  await page.getByRole("combobox", { name: "Маршрут по умолчанию" }).click();
  await page
    .getByRole("option", { name: "Напрямую, VPN только по правилам" })
    .click();
  await page
    .getByRole("button", { name: "Сохранить настройки", exact: true })
    .click();
  const settings = await page.evaluate(
    () => (window as any).__sbpTest.view().settings.advanced,
  );
  expect(settings.bypass_lan).toBe(true);
  expect(settings.block_ads).toBe(true);
  expect(settings.default_route).toBe("direct");
  const nav = page.getByRole("button", { name: "Профили", exact: true });
  await nav.focus();
  expect(await nav.evaluate((e) => getComputedStyle(e).outlineStyle)).toBe(
    "none",
  );
  await nav.click();
  await page.getByRole("button", { name: "Подключить", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Диагностика подключения" }),
  ).toBeEnabled();
  await page.getByRole("button", { name: "Диагностика подключения" }).click();
  await expect(page.getByRole("log")).toContainText("DNS по UDP: OK, HTTPS: OK");
});

test("traffic graph uses live counters behind selectable log text", async ({
  page,
}) => {
  await page.getByRole("button", { name: "Подключить", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Отключить", exact: true }),
  ).toBeVisible();
  await page.waitForTimeout(1100);
  await page.evaluate(() => (window as any).__sbpTest.traffic(32768, 262144));
  const graph = page.getByRole("img", { name: /Трафик за 2 минуты/ });
  await expect(graph).toHaveAttribute("aria-label", /КБ в секунду/);
  expect(await graph.evaluate((e) => getComputedStyle(e).pointerEvents)).toBe(
    "none",
  );
  const area = page.locator(".log-content"),
    canvas = area.locator("canvas");
  expect((await canvas.boundingBox())!.width).toBe(
    (await area.boundingBox())!.width,
  );
  expect((await canvas.boundingBox())!.height).toBe(
    (await area.boundingBox())!.height,
  );
  const originalCanvas = await canvas.elementHandle();
  const separator = page.getByRole("separator", { name: "Высота логов" });
  for (let i = 0; i < 8; i++) await separator.press("ArrowDown");
  await expect(separator).toHaveAttribute("aria-valuenow", "36");
  for (let i = 0; i < 12; i++) await separator.press("ArrowUp");
  expect(
    await canvas.evaluate((e, original) => e === original, originalCanvas),
  ).toBe(true);
  await expect
    .poll(() =>
      canvas.evaluate((e) => {
        const c = e as HTMLCanvasElement;
        const pixels = c
          .getContext("2d")!
          .getImageData(0, 0, c.width, c.height).data;
        // Orange traffic pixels above the baseline prove that the prior spike survived.
        for (let y = 0; y < c.height - 15; y++) {
          for (let x = 0; x < c.width; x++) {
            const i = (y * c.width + x) * 4;
            if (pixels[i] > pixels[i + 2] + 40 && pixels[i + 3] > 0)
              return true;
          }
        }
        return false;
      }),
    )
    .toBe(true);
  expect((await canvas.boundingBox())!.height).toBe(
    (await area.boundingBox())!.height,
  );
  await expect(page.getByRole("log")).toContainText("Sofia");
  await page.getByRole("searchbox", { name: "Фильтр логов" }).fill("Sofia");
  await expect(graph).toBeVisible();
  await expect(page.getByRole("log")).toContainText("Sofia");
});

test("server multi-selection uses Ctrl, Shift and a mouse rectangle without checkboxes", async ({
  page,
}) => {
  await expect(page.locator('.table-wrap input[type="checkbox"]')).toHaveCount(
    0,
  );
  const one = page.locator('[data-profile-id="one"]');
  const two = page.locator('[data-profile-id="two"]');
  const three = page.locator('[data-profile-id="three"]');
  const selectedRows = page.locator('.server-entry[aria-selected="true"]');
  await one.click();
  await two.click({ modifiers: ["Control"] });
  await expect(selectedRows).toHaveCount(2);
  await one.click({ modifiers: ["Control"] });
  await expect(selectedRows).toHaveCount(1);
  await expect(two).toHaveAttribute("aria-selected", "true");
  await one.click();
  await three.click({ modifiers: ["Shift"] });
  await expect(selectedRows).toHaveCount(3);
  expect(
    await page.evaluate(() => (window as any).__sbpTest.connections),
  ).toEqual([]);
  const blank = page.getByLabel("Свободная область списка");
  await blank.click();
  await expect(selectedRows).toHaveCount(0);
  const from = (await blank.boundingBox())!,
    to = (await one.boundingBox())!;
  await page.mouse.move(from.x + 700, from.y + 25);
  await page.mouse.down();
  await page.mouse.move(to.x + 30, to.y + 3, { steps: 15 });
  await expect(page.locator(".selection-marquee")).toBeVisible();
  await expect(selectedRows).toHaveCount(3);
  await page.mouse.up();
  await expect(page.locator(".selection-marquee")).toHaveCount(0);
  await expect(selectedRows).toHaveCount(3);
  await one.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Клонировать выбранные" }).click();
  for (const id of ["onecopy", "twocopy", "threecopy"])
    await expect(page.locator(`[data-protocol-id="${id}"]`)).toBeVisible();
});

test("only group handles reorder complete sections and preserve order on restart", async ({
  page,
}) => {
  const order = () =>
    page
      .locator("[data-section-key]")
      .evaluateAll((rows) =>
        rows.map((r) => r.getAttribute("data-section-key")),
      );
  const before = await order();
  const handle = page.getByRole("button", {
    name: "Переместить SBP",
    exact: true,
  });
  const target = page.locator('[data-section-key="group:Whitelist"]');
  await expect(page.locator(".server-entry [data-drag-handle]")).toHaveCount(0);
  const a = (await handle.boundingBox())!,
    b = (await target.boundingBox())!;
  await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
  await page.mouse.down();
  await page.mouse.move(b.x + 50, b.y + b.height - 3, { steps: 12 });
  await expect(target).toHaveClass(/drop-after/);
  await page.mouse.up();
  await expect
    .poll(order)
    .toEqual(["group:ungrouped", "group:Whitelist", "group:SBP"]);
  await expect(page.locator("[data-profile-id]")).toHaveCount(3);
  expect(
    await page.evaluate(() => (window as any).__sbpTest.connections),
  ).toEqual([]);
  await page.reload();
  await expect
    .poll(order)
    .toEqual(["group:ungrouped", "group:Whitelist", "group:SBP"]);
  await page
    .getByRole("button", { name: "Переместить SBP", exact: true })
    .press("Alt+ArrowUp");
  await expect.poll(order).toEqual(before);
});

test("logs compress without inherited padding and expand over the whole list; settings stay compact", async ({
  page,
}) => {
  const separator = page.getByRole("separator", { name: "Высота логов" });
  for (let i = 0; i < 8; i++) await separator.press("ArrowDown");
  const panel = page.getByRole("region", { name: "Логи подключения" });
  await expect(separator).toHaveAttribute("aria-valuenow", "36");
  const content = page.locator(".log-content");
  expect(await content.evaluate((e) => getComputedStyle(e).padding)).toBe(
    "0px",
  );
  await expect(content).toBeHidden();
  expect(await content.boundingBox()).toBeNull();
  await page.screenshot({ path: "artifacts/log-strip-fixed.png" });
  const workspace = (await page.locator(".profiles-page").boundingBox())!;
  const grip = (await separator.boundingBox())!;
  await page.mouse.move(grip.x + 600, grip.y + 3);
  await page.mouse.down();
  await page.mouse.move(grip.x + 600, workspace.y + 5, { steps: 15 });
  await page.mouse.up();
  expect((await panel.boundingBox())!.height).toBeGreaterThan(600);
  expect((await panel.boundingBox())!.y).toBeCloseTo(workspace.y, 0);
  expect(await page.locator(".profiles-page").boundingBox()).toEqual(workspace);
  await expect(
    page.getByRole("button", { name: "Подключить", exact: true }),
  ).toBeVisible();
  const connection = (await page
    .getByRole("region", { name: "Состояние подключения" })
    .boundingBox())!;
  expect(connection.y + connection.height).toBeLessThanOrEqual(
    page.viewportSize()!.height,
  );
  await page.screenshot({ path: "artifacts/log-full-height.png" });
  for (let i = 0; i < 30; i++) await separator.press("ArrowDown");
  await page.getByRole("button", { name: "Настройки", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Настройки", exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("switch", { name: "Локальный прокси вручную", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Сохранить настройки", exact: true }),
  ).toBeDisabled();
  await page.screenshot({ path: "artifacts/settings-compact.png" });
});

test("profile list omits redundant counters and group column; logs snap instead of showing partial rows", async ({
  page,
}) => {
  await expect(page.locator(".table-footer")).toHaveCount(0);
  await expect(
    page.getByRole("columnheader", { name: "Группа", exact: true }),
  ).toHaveCount(0);
  await expect(page.locator(".profiles-page thead th")).toHaveCount(9);
  await expect(
    page.getByRole("columnheader", { name: "Протоколы", exact: true }),
  ).toBeVisible();
  await expect(page.locator(".tree-toggle small")).toHaveCount(0);
  await expect(page.locator(".subscription-row")).toHaveCount(3);
  const separator = page.getByRole("separator", { name: "Высота логов" });
  const panel = page.getByRole("region", { name: "Логи подключения" });
  const start = (await separator.boundingBox())!;
  const initial = (await panel.boundingBox())!.height;
  const x = start.x + 500,
    y = start.y + 3;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y + initial - 100, { steps: 8 });
  await expect(separator).toHaveAttribute("aria-valuenow", "112");
  await page.mouse.move(x, y + initial - 94, { steps: 3 });
  await expect(separator).toHaveAttribute("aria-valuenow", "36");
  await expect(page.locator(".log-content")).toBeHidden();
  expect(await page.locator(".log-content").boundingBox()).toBeNull();
  await page.mouse.move(x, y + initial - 98, { steps: 3 });
  await expect(separator).toHaveAttribute("aria-valuenow", "112");
  await expect(page.getByRole("log")).toContainText("Отключено");
  await page.mouse.up();
  await separator.press("ArrowDown");
  await expect(separator).toHaveAttribute("aria-valuenow", "36");
  await separator.press("ArrowUp");
  await expect(separator).toHaveAttribute("aria-valuenow", "112");
  expect(
    await page
      .locator("html")
      .evaluate((e) => getComputedStyle(e).getPropertyValue("--accent").trim()),
  ).toBe("#f3a34b");
  await page.screenshot({ path: "artifacts/sbp-palette-dark.png" });
  await page.evaluate(() => {
    document.documentElement.dataset.theme = "light";
  });
  expect(
    await page
      .locator("html")
      .evaluate((e) =>
        getComputedStyle(e).getPropertyValue("--accent-ink").trim(),
      ),
  ).toBe("#91440d");
  await page.screenshot({ path: "artifacts/sbp-palette-light.png" });
});

test("log resizing keeps server position while its scroll viewport ends above the dock", async ({
  page,
}) => {
  await page.evaluate(() => {
    const t = (window as any).__sbpTest;
    const profile = t.view().profiles[0];
    for (let i = 0; i < 70; i++)
      t.add({
        ...profile,
        id: `scroll-${i}`,
        name: `Server ${i}`,
        server: `scroll-${i}.example.test`,
      });
  });
  await expect(page.locator("[data-profile-id]")).toHaveCount(73, {
    timeout: 8000,
  });
  const list = page.locator(".table-wrap");
  const outer = page.locator(".profiles-page");
  const outerBefore = await outer.boundingBox();
  const panel = page.getByRole("region", { name: "Логи подключения" });
  await list.evaluate((e) => {
    e.scrollTop = 460;
  });
  const snapshot = () =>
    list.evaluate((e) => {
      const r = e.getBoundingClientRect();
      return {
        top: r.top,
        height: r.height,
        scroll: e.scrollTop,
        total: e.scrollHeight,
        rowTop: e.querySelector('[data-profile-id="scroll-10"]')!.getBoundingClientRect().top,
      };
    });
  const initial = await snapshot();
  expect(initial.scroll).toBe(460);
  const expectStationaryRows = async () => {
    const current = await snapshot();
    expect(current).toMatchObject({
      top: initial.top,
      scroll: initial.scroll,
      total: initial.total,
      rowTop: initial.rowTop,
    });
    expect(await outer.boundingBox()).toEqual(outerBefore);
    if (current.height > 0) {
      const dock = (await panel.boundingBox())!;
      expect(Math.abs(current.top + current.height - dock.y)).toBeLessThanOrEqual(1);
    }
  };
  await expectStationaryRows();
  const separator = page.getByRole("separator", { name: "Высота логов" });
  for (let i = 0; i < 8; i++) await separator.press("ArrowDown");
  await expectStationaryRows();
  expect((await snapshot()).height).toBeGreaterThan(initial.height);
  const grip = (await separator.boundingBox())!;
  await page.mouse.move(grip.x + 600, grip.y + 3);
  await page.mouse.down();
  await page.mouse.move(grip.x + 600, 30, { steps: 15 });
  await page.mouse.up();
  await expectStationaryRows();
  expect((await snapshot()).height).toBe(0);
  await expect(
    page.getByRole("region", { name: "Логи подключения" }),
  ).toHaveCSS("position", "absolute");
  await page.screenshot({ path: "artifacts/log-overlay-scroll.png" });
  for (let i = 0; i < 40; i++) await separator.press("ArrowDown");
  await expectStationaryRows();
  await expect(page.locator(".protocol-block[title]")).toHaveCount(0);
  await expect(
    page.locator(".protocol-state").filter({ hasText: "Выбран" }),
  ).toHaveCount(0);
  const protocol = page.locator('[data-protocol-id="scroll-10"]');
  await protocol.dblclick();
  await expect(protocol).toHaveAttribute("aria-pressed", "true");
  await expect(protocol).not.toContainText("Выбран");
  expect(
    await page.evaluate(() => (window as any).__sbpTest.connections),
  ).toEqual([]);
});

test("wheel scrolling reaches the final server above expanded logs on desktop and narrow windows", async ({ page }) => {
  await page.evaluate(() => {
    const library = (window as any).__sbpTest;
    const profile = library.view().profiles[0];
    for (let i = 0; i < 70; i++) library.add({
      ...profile,
      id: `wheel-${i}`,
      name: `Wheel server ${i}`,
      server: `wheel-${i}.example.test`,
    });
  });
  await expect(page.locator("[data-profile-id]")).toHaveCount(73, { timeout: 8000 });
  const list = page.locator(".table-wrap");
  const panel = page.getByRole("region", { name: "Логи подключения" });
  const separator = page.getByRole("separator", { name: "Высота логов" });
  const last = list.locator(".server-entry").last();
  async function scrollToLastServer() {
    const bounds = (await list.boundingBox())!;
    expect(bounds.height).toBeGreaterThan(100);
    await page.mouse.move(bounds.x + 50, bounds.y + bounds.height / 2);
    await page.mouse.wheel(0, 100000);
    await expect.poll(() => list.evaluate(e => e.scrollHeight - e.clientHeight - e.scrollTop)).toBeLessThanOrEqual(1);
    const dock = (await panel.boundingBox())!;
    const row = (await last.boundingBox())!;
    const header = (await list.locator("thead").boundingBox())!;
    expect(Math.abs(bounds.y + bounds.height - dock.y)).toBeLessThanOrEqual(1);
    expect(row.y).toBeGreaterThanOrEqual(header.y + header.height);
    expect(row.y + row.height).toBeLessThanOrEqual(dock.y);
    const id = await last.getAttribute("data-profile-id");
    expect(await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.closest("[data-profile-id]")?.getAttribute("data-profile-id"), {
      x: row.x + 50,
      y: row.y + row.height / 2,
    })).toBe(id);
  }
  await page.setViewportSize({ width: 1220, height: 780 });
  await scrollToLastServer();
  const before = (await panel.boundingBox())!.height;
  for (let i = 0; i < 4; i++) await separator.press("ArrowUp");
  expect((await panel.boundingBox())!.height).toBeGreaterThan(before);
  await scrollToLastServer();
  await setRegularViewport(page, 480, 600);
  await scrollToLastServer();
});

test("sorting keeps header labels anchored to the corresponding cell padding", async ({ page }) => {
  const table = page.locator(".table-wrap table");
  await expect(table.locator(".server-entry").first()).toBeVisible();
  for (const width of [1220, 950, 701]) {
    await page.setViewportSize({ width, height: 680 });
    const port = table.locator("th.port-column");
    const positions = () => table.evaluate(element => {
      const cells = element.querySelector(".server-entry")!.children;
      return [...element.querySelectorAll("th")].flatMap((header, i) => {
        const label = header.querySelector("button > span");
        if (!label || !header.clientWidth) return [];
        const bounds = cells[i].getBoundingClientRect();
        const css = getComputedStyle(cells[i]);
        const end = css.textAlign === "right";
        const paddingEdge = end ? bounds.right - parseFloat(css.paddingRight) - parseFloat(css.borderRightWidth)
          : bounds.left + parseFloat(css.paddingLeft) + parseFloat(css.borderLeftWidth);
        const text = label.getBoundingClientRect();
        const anchor = end ? text.right : text.left;
        const button = header.querySelector("button")!;
        return [{ name: label.textContent, anchor, offset: Math.abs(paddingEdge - anchor),
          overflow: button.scrollWidth - button.clientWidth }];
      });
    });
    const original = await positions();
    expect(original.length).toBe(7);
    for (const column of original) {
      expect(column.offset, width + " " + column.name).toBeLessThanOrEqual(1);
      expect(column.overflow, width + " " + column.name).toBeLessThanOrEqual(1);
    }
    for (const direction of ["ascending", "descending", "none"]) {
      await port.locator("button").click();
      await expect(port).toHaveAttribute("aria-sort", direction);
      expect(await positions()).toEqual(original);
    }
  }
});

test("connection ring resumes at full scale after a canvas context restore", async ({ page }) => {
  const ring = page.locator("canvas.traffic-spectrum:visible").first();
  await expect(ring).toBeVisible();
  const scale = () => ring.evaluate((canvas: HTMLCanvasElement) => canvas.getContext("2d")!.getTransform().a);
  await expect.poll(scale).toBeCloseTo(2, 1);
  await ring.evaluate((canvas: HTMLCanvasElement) => {
    canvas.getContext("2d")!.resetTransform();
    canvas.dispatchEvent(new Event("contextrestored"));
  });
  await expect.poll(scale).toBeCloseTo(2, 1);
});

test("overlay scrollbar preserves full-width server rows and columns when logs introduce overflow", async ({ page }) => {
  await page.setViewportSize({ width: 1220, height: 780 });
  await page.evaluate(() => {
    const library = (window as any).__sbpTest;
    const profile = library.view().profiles[0];
    for (let i = 0; i < 8; i++) library.add({
      ...profile,
      id: `edge-${i}`,
      name: `Edge server ${i}`,
      server: `edge-${i}.example.test`,
    });
  });
  await expect(page.locator("[data-profile-id]")).toHaveCount(11, { timeout: 8000 });
  const list = page.locator(".table-wrap");
  const scrollbar = page.getByRole("scrollbar", { name: "Прокрутка серверов" });
  const separator = page.getByRole("separator", { name: "Высота логов" });
  for (let i = 0; i < 8; i++) await separator.press("ArrowDown");
  await expect.poll(() => list.evaluate(e => e.scrollHeight - e.clientHeight)).toBeLessThanOrEqual(1);
  await expect(scrollbar).toBeHidden();
  await expect(list).toHaveCSS("scrollbar-width", "none");
  const columns = () => list.locator("thead th").evaluateAll(cells => cells.map(cell => {
    const { x, width } = cell.getBoundingClientRect();
    return { x, width };
  }));
  const initialColumns = await columns();
  const initialWidth = (await list.locator("table").boundingBox())!.width;
  const row = list.locator('[data-profile-id="one"]');
  async function expectFullWidthRow() {
    const bounds = (await list.boundingBox())!;
    const table = (await list.locator("table").boundingBox())!;
    const server = (await row.boundingBox())!;
    const cell = (await row.locator(".actions-cell").boundingBox())!;
    const action = (await row.locator(".actions-cell button").boundingBox())!;
    expect(Math.abs(table.x + table.width - bounds.x - bounds.width)).toBeLessThanOrEqual(1);
    expect(Math.abs(server.x + server.width - bounds.x - bounds.width)).toBeLessThanOrEqual(1);
    expect(action.x).toBeGreaterThanOrEqual(cell.x);
    expect(action.x + action.width).toBeLessThanOrEqual(cell.x + cell.width);
    expect(action.x + action.width).toBeLessThanOrEqual(bounds.x + bounds.width - 8);
    await row.hover();
    expect(await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.closest(".server-entry")?.getAttribute("data-profile-id"), {
      x: bounds.x + bounds.width - 10,
      y: server.y + server.height / 2,
    })).toBe("one");
  }
  await expectFullWidthRow();
  // Compact rows leave more room. Resize until the list actually overflows.
  let steps = 0;
  while (steps < 20 && await list.evaluate(e => e.scrollHeight <= e.clientHeight + 1)) {
    await separator.press("ArrowUp");
    steps++;
  }
  await expect.poll(() => list.evaluate(e => e.scrollHeight - e.clientHeight)).toBeGreaterThan(1);
  await expect(scrollbar).toBeVisible();
  await expect(scrollbar.locator(".overlay-scrollbar-thumb")).toBeVisible();
  const track = (await scrollbar.boundingBox())!;
  const header = (await list.locator("thead").boundingBox())!;
  const viewport = (await list.boundingBox())!;
  expect(track.y).toBeCloseTo(header.y + header.height, 0);
  expect(track.y + track.height).toBeCloseTo(viewport.y + viewport.height, 0);
  expect(track.x + track.width).toBeCloseTo(viewport.x + viewport.width, 0);
  expect(await columns()).toEqual(initialColumns);
  expect((await list.locator("table").boundingBox())!.width).toBe(initialWidth);
  await expectFullWidthRow();
  for (let i = 0; i < steps; i++) await separator.press("ArrowDown");
  await expect(scrollbar).toBeHidden();
  expect(await columns()).toEqual(initialColumns);
  expect((await list.locator("table").boundingBox())!.width).toBe(initialWidth);
});

test("overlay scrollbar supports drag and keyboard navigation without changing profile selection", async ({ page }) => {
  await page.setViewportSize({ width: 1220, height: 780 });
  await page.evaluate(() => {
    const library = (window as any).__sbpTest;
    const profile = library.view().profiles[0];
    for (let i = 0; i < 70; i++) library.add({
      ...profile,
      id: `thumb-${i}`,
      name: `Thumb server ${i}`,
      server: `thumb-${i}.example.test`,
    });
  });
  await expect(page.locator("[data-profile-id]")).toHaveCount(73, { timeout: 8000 });
  const list = page.locator(".table-wrap");
  const scrollbar = page.getByRole("scrollbar", { name: "Прокрутка серверов" });
  const thumb = scrollbar.locator(".overlay-scrollbar-thumb");
  await list.locator('[data-profile-id="one"]').click();
  await list.locator('[data-profile-id="two"]').click({ modifiers: ["Control"] });
  const selection = () => page.evaluate(() => ({
    checked: [...document.querySelectorAll('.server-entry[aria-selected="true"]')].map(e => e.getAttribute("data-profile-id")),
    protocols: [...document.querySelectorAll('.protocol-block[aria-pressed="true"]')].map(e => e.getAttribute("data-protocol-id")),
    profile: (window as any).__sbpTest.view().selected,
    connections: (window as any).__sbpTest.connections,
  }));
  const originalSelection = await selection();
  expect(originalSelection.checked).toEqual(["one", "two"]);
  const scrollTop = () => list.evaluate(e => e.scrollTop);
  const remaining = () => list.evaluate(e => e.scrollHeight - e.clientHeight - e.scrollTop);
  await expect(scrollbar).toBeVisible();
  await expect(scrollbar).toHaveAttribute("aria-orientation", "vertical");
  await scrollbar.press("Home");
  await expect.poll(scrollTop).toBe(0);
  await scrollbar.press("PageDown");
  await expect.poll(scrollTop).toBeGreaterThan(0);
  const firstPage = await scrollTop();
  await scrollbar.press("PageDown");
  await expect.poll(scrollTop).toBeGreaterThan(firstPage);
  const secondPage = await scrollTop();
  await scrollbar.press("PageUp");
  await expect.poll(scrollTop).toBeLessThan(secondPage);
  await scrollbar.press("End");
  await expect.poll(remaining).toBeLessThanOrEqual(1);
  await scrollbar.press("Home");
  await expect.poll(scrollTop).toBe(0);
  await expect(scrollbar).toHaveAttribute("aria-valuenow", "0");
  const track = (await scrollbar.boundingBox())!;
  const handle = (await thumb.boundingBox())!;
  await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
  await page.mouse.down();
  await page.mouse.move(track.x + track.width / 2, track.y + track.height - 1, { steps: 15 });
  await page.mouse.up();
  await expect.poll(remaining).toBeLessThanOrEqual(1);
  await expect(page.locator(".selection-marquee")).toHaveCount(0);
  expect(await selection()).toEqual(originalSelection);
  const last = list.locator(".server-entry").last();
  const row = (await last.boundingBox())!;
  const dock = (await page.getByRole("region", { name: "Логи подключения" }).boundingBox())!;
  const header = (await list.locator("thead").boundingBox())!;
  expect(row.y).toBeGreaterThanOrEqual(header.y + header.height);
  expect(row.y + row.height).toBeLessThanOrEqual(dock.y);
  expect(await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.closest(".server-entry")?.getAttribute("data-profile-id"), {
    x: row.x + 50,
    y: row.y + row.height / 2,
  })).toBe(await last.getAttribute("data-profile-id"));
});

test("server settings controls preserve drafts, keyboard selection and popup lifecycle", async ({
  page,
}) => {
  await page.getByRole("button", { name: "Настройки", exact: true }).click();
  const theme = page.getByRole("combobox", {
    name: "Тема",
    exact: true,
  });
  await theme.click();
  await expect(theme).toHaveAttribute("aria-expanded", "true");
  await expect(
    page.locator(".ui-select-popup:popover-open .search-field"),
  ).toBeHidden();
  await theme.click();
  await expect(theme).toHaveAttribute("aria-expanded", "false");
  await theme.press("ArrowDown");
  await theme.press("End");
  await theme.press("Enter");
  await expect(theme).toContainText("Системная");
  await page.getByLabel("Порт локального прокси").fill("11080");
  await page.getByRole("button", { name: "DNS", exact: true }).click();
  await page.getByRole("button", { name: "Основные", exact: true }).click();
  await expect(theme).toContainText("Системная");
  await expect(page.getByLabel("Порт локального прокси")).toHaveValue("11080");
  await page
    .getByRole("button", { name: "Сохранить настройки", exact: true })
    .click();
  expect(
    await page.evaluate(
      () => (window as any).__sbpTest.view().settings.proxy_port,
    ),
  ).toBe(11080);
  expect(
    await page.evaluate(
      () => (window as any).__sbpTest.view().settings.theme,
    ),
  ).toBe("system");
  await theme.click();
  await theme.press("Escape");
  await expect(theme).toHaveAttribute("aria-expanded", "false");
  for (const label of [
    "Маршрутизация",
    "DNS",
    "Шаблоны",
    "Клавиши",
    "Резервные копии",
    "Windows",
    "Обновления",
    "Основные",
  ]) {
    await page
      .getByRole("navigation", { name: "Разделы настроек" })
      .getByRole("button", { name: label, exact: true })
      .click();
    await expect(page.locator(".settings-tabs .active")).toHaveAttribute(
      "aria-current",
      "page",
    );
    await expect(page.locator(".ui-select-popup:popover-open")).toHaveCount(0);
  }
  await page
    .getByRole("button", { name: "Маршрутизация", exact: true })
    .click();
  await page.getByRole("button", { name: "Правило", exact: true }).click();
  const kind = page.getByRole("combobox", {
    name: "Условие 1",
    exact: true,
  });
  await kind.click();
  await page.getByRole("combobox", { name: "Поиск вариантов" }).fill("GeoIP");
  await expect(
    page.locator(".ui-select-popup:popover-open").getByRole("option"),
  ).toHaveCount(1);
  await page.getByRole("option", { name: "GeoIP", exact: true }).click();
  await expect(kind).toContainText("GeoIP");
  await page
    .getByRole("button", { name: "Закрыть правило", exact: true })
    .click();
  await expect(kind).toHaveCount(0);
});

test("connection mode radios are exclusive and repeated selection does not reconnect", async ({ page }) => {
  const modes = page.getByRole("radiogroup", { name: "Способ подключения", exact: true });
  const vpn = modes.getByRole("radio", { name: "VPN устройства", exact: true });
  const proxy = modes.getByRole("radio", { name: "Системный прокси", exact: true });
  const routing = page.getByRole("radiogroup", { name: "Режим маршрутизации", exact: true });
  const rules = routing.getByRole("radio", { name: "По правилам", exact: true });
  const global = routing.getByRole("radio", { name: "Весь трафик", exact: true });
  const lastConnection = () => page.evaluate(() => (window as any).__sbpTest.connectionSettings.at(-1));
  const connectionCount = () => page.evaluate(() => (window as any).__sbpTest.connectionSettings.length);
  const saved = () => page.evaluate(() => (window as any).__sbpTest.view().settings);
  const save = page.getByRole("button", { name: "Сохранить настройки", exact: true });
  const cancel = page.getByRole("button", { name: "Отменить изменения настроек", exact: true });
  await expect(vpn).not.toBeChecked();
  await expect(proxy).toBeChecked();
  await expect(vpn).toBeEnabled();
  await expect(proxy).toBeEnabled();
  await expect(modes.getByRole("radio")).toHaveCount(2);
  await expect(routing.getByRole("radio")).toHaveCount(2);
  await expect(rules).toBeChecked();
  await vpn.click();
  await expect(vpn).toBeChecked();
  await expect.poll(saved).toMatchObject({ connection_mode: "vpn", system_proxy: false });
  await expect(save).toBeDisabled();
  await expect(cancel).toBeDisabled();
  await expect(proxy).toBeEnabled();
  await page.getByRole("button", { name: "Подключить", exact: true }).click();
  await expect.poll(lastConnection).toMatchObject({ connection_mode: "vpn", system_proxy: false });
  await proxy.click();
  await expect(proxy).toBeChecked();
  await expect(vpn).not.toBeChecked();
  await expect.poll(lastConnection).toMatchObject({ connection_mode: "proxy", system_proxy: true });
  await expect.poll(saved).toMatchObject({ connection_mode: "proxy", system_proxy: true });
  await expect(save).toBeDisabled();
  await expect(cancel).toBeDisabled();
  await vpn.click();
  await expect(vpn).toBeChecked();
  await expect(proxy).not.toBeChecked();
  await expect.poll(lastConnection).toMatchObject({ connection_mode: "vpn", system_proxy: false });
  await expect(vpn).toBeEnabled();
  const beforeRepeatedMode = await connectionCount();
  await vpn.click();
  await expect(vpn).toBeChecked();
  await expect(proxy).not.toBeChecked();
  expect(await connectionCount()).toBe(beforeRepeatedMode);
  await expect.poll(saved).toMatchObject({ connection_mode: "vpn", system_proxy: false });
  await global.click();
  await expect(global).toBeChecked();
  await expect(rules).not.toBeChecked();
  await expect.poll(saved).toMatchObject({ advanced: { routing_mode: "global" } });
  await expect.poll(lastConnection).toMatchObject({ advanced: { routing_mode: "global" } });
  await expect(global).toBeEnabled();
  const beforeRepeatedRouting = await connectionCount();
  await global.click();
  expect(await connectionCount()).toBe(beforeRepeatedRouting);
  await global.press("ArrowLeft");
  await expect(rules).toBeChecked();
  await expect(global).not.toBeChecked();
  await expect.poll(saved).toMatchObject({ advanced: { routing_mode: "rules" } });
  await expect.poll(lastConnection).toMatchObject({ advanced: { routing_mode: "rules" } });
  await expect(save).toBeDisabled();
  await expect(cancel).toBeDisabled();

  // A configuration saved by an older version must not silently become rules/global.
  await page.evaluate(async () => {
    const settings = (window as any).__sbpTest.view().settings;
    await (window as any).__TAURI_INTERNALS__.invoke("save_settings", {
      settings: { ...settings, advanced: { ...settings.advanced, routing_mode: "direct" } },
    });
  });
  await expect(page.getByRole("region", { name: "Состояние подключения" })
    .getByText("Трафик напрямую", { exact: true })).toBeVisible({ timeout: 8000 });
  await expect(rules).not.toBeChecked();
  await expect(global).not.toBeChecked();
  await expect(routing.getByRole("radio")).toHaveCount(2);
  expect((await saved()).advanced.routing_mode).toBe("direct");
  await rules.click();
  await expect(rules).toBeChecked();
  await expect.poll(saved).toMatchObject({ advanced: { routing_mode: "rules" } });
  await expect(page.getByText("Трафик напрямую", { exact: true })).toHaveCount(0);
});

test("saving manual proxy reconnects an active automatic session and restores its previous mode", async ({ page }) => {
  const modes = page.getByRole("radiogroup", { name: "Способ подключения", exact: true });
  const vpn = modes.getByRole("radio", { name: "VPN устройства", exact: true });
  const proxy = modes.getByRole("radio", { name: "Системный прокси", exact: true });
  const manual = page.getByRole("switch", { name: "Локальный прокси вручную", exact: true });
  const save = page.getByRole("button", { name: "Сохранить настройки", exact: true });
  const cancel = page.getByRole("button", { name: "Отменить изменения настроек", exact: true });
  const connections = () => page.evaluate(() => (window as any).__sbpTest.connectionSettings);
  for (const previousMode of ["vpn", "system"] as const) {
    const automatic = previousMode === "vpn"
      ? { connection_mode: "vpn", system_proxy: false }
      : { connection_mode: "proxy", system_proxy: true };
    const radio = previousMode === "vpn" ? vpn : proxy;
    await radio.click();
    if (previousMode === "vpn")
      await page.getByRole("button", { name: "Подключить", exact: true }).click();
    await expect.poll(async () => (await connections()).at(-1)).toMatchObject(automatic);
    await expect(radio).toBeEnabled();
    const before = (await connections()).length;
    await page.getByRole("button", { name: "Настройки", exact: true }).click();
    await manual.check();
    expect((await connections()).length).toBe(before);
    await save.click();
    await expect.poll(async () => (await connections()).length).toBe(before + 1);
    expect((await connections()).at(-1)).toMatchObject({ connection_mode: "proxy", system_proxy: false });
    await expect(page.getByRole("button", { name: "Отключить", exact: true })).toBeVisible();
    await expect(vpn).toBeDisabled();
    await expect(proxy).toBeDisabled();
    await expect(save).toBeDisabled();
    await expect(cancel).toBeDisabled();
    await manual.uncheck();
    await expect(vpn).toBeDisabled();
    await expect(proxy).toBeDisabled();
    expect((await connections()).length).toBe(before + 1);
    await save.click();
    await expect.poll(async () => (await connections()).length).toBe(before + 2);
    expect((await connections()).at(-1)).toMatchObject(automatic);
    await expect(radio).toBeChecked();
    await expect(vpn).toBeEnabled();
    await expect(proxy).toBeEnabled();
    await expect(save).toBeDisabled();
    await expect(cancel).toBeDisabled();
  }
});

test("manual proxy drafts lock quick modes, preserve routing and restore the previous mode across remount and reload", async ({ page }) => {
  const modes = page.getByRole("radiogroup", { name: "Способ подключения", exact: true });
  const vpn = modes.getByRole("radio", { name: "VPN устройства", exact: true });
  const proxy = modes.getByRole("radio", { name: "Системный прокси", exact: true });
  const global = page.getByRole("radiogroup", { name: "Режим маршрутизации", exact: true })
    .getByRole("radio", { name: "Весь трафик", exact: true });
  const manual = page.getByRole("switch", { name: "Локальный прокси вручную", exact: true });
  const save = page.getByRole("button", { name: "Сохранить настройки", exact: true });
  const cancel = page.getByRole("button", { name: "Отменить изменения настроек", exact: true });
  const saved = () => page.evaluate(() => (window as any).__sbpTest.view().settings);
  const lastConnection = () => page.evaluate(() => (window as any).__sbpTest.connectionSettings.at(-1));
  async function expectManualLock() {
    await expect(vpn).toBeDisabled();
    await expect(proxy).toBeDisabled();
    await expect(vpn).not.toBeChecked();
    await expect(proxy).not.toBeChecked();
    await expect(global).toBeEnabled();
    await expect(page.getByRole("region", { name: "Состояние подключения" })
      .getByText("Локальный прокси", { exact: true })).toBeVisible();
  }
  for (const previousMode of ["vpn", "system"] as const) {
    const previousRadio = previousMode === "vpn" ? vpn : proxy;
    const previousSettings = previousMode === "vpn"
      ? { connection_mode: "vpn", system_proxy: false }
      : { connection_mode: "proxy", system_proxy: true };
    await previousRadio.click();
    await expect.poll(saved).toMatchObject(previousSettings);
    await page.getByRole("button", { name: "Настройки", exact: true }).click();
    await expect(page.getByRole("combobox", { name: "Режим подключения", exact: true })).toHaveCount(0);
    await expect(manual).not.toBeChecked();
    await manual.check();
    await expectManualLock();
    expect(await saved()).toMatchObject(previousSettings);
    await expect(save).toBeEnabled();
    await cancel.click();
    await expect(manual).not.toBeChecked();
    await expect(previousRadio).toBeEnabled();
    await expect(previousRadio).toBeChecked();
    await expect(save).toBeDisabled();

    await manual.check();
    await page.getByRole("button", { name: "Профили", exact: true }).click();
    await expectManualLock();
    await page.getByRole("button", { name: "Подключить", exact: true }).click();
    await expect.poll(lastConnection).toMatchObject({ connection_mode: "proxy", system_proxy: false });
    expect(await saved()).toMatchObject(previousSettings);
    await global.click();
    await expect(global).toBeChecked();
    await expect.poll(saved).toMatchObject({ ...previousSettings, advanced: { routing_mode: "global" } });
    await expectManualLock();
    await page.getByRole("button", { name: "Отключить", exact: true }).click();
    await page.getByRole("button", { name: "Настройки", exact: true }).click();
    await expect(manual).toBeChecked();
    await save.click();
    await expect.poll(saved).toMatchObject({ connection_mode: "proxy", system_proxy: false });
    await expect(save).toBeDisabled();
    await expectManualLock();

    await page.getByRole("button", { name: "Профили", exact: true }).click();
    await page.getByRole("button", { name: "Настройки", exact: true }).click();
    await manual.uncheck();
    await expect(previousRadio).toBeChecked();
    await expect(vpn).toBeDisabled();
    await expect(proxy).toBeDisabled();
    expect(await saved()).toMatchObject({ connection_mode: "proxy", system_proxy: false });
    await cancel.click();
    await expect(manual).toBeChecked();
    await expectManualLock();

    // Keep the backend fixture's saved manual setting when restarting the page.
    await page.evaluate(() => sessionStorage.setItem("sbp-test-settings", JSON.stringify((window as any).__sbpTest.view().settings)));
    await page.reload();
    await expect(page.locator('[data-protocol-id="one"]')).toBeVisible();
    await expectManualLock();
    await page.getByRole("button", { name: "Настройки", exact: true }).click();
    await expect(manual).toBeChecked();
    await manual.uncheck();
    await expect(previousRadio).toBeChecked();
    await expect(vpn).toBeDisabled();
    await expect(proxy).toBeDisabled();
    await save.click();
    await expect.poll(saved).toMatchObject(previousSettings);
    await expect(vpn).toBeEnabled();
    await expect(proxy).toBeEnabled();
    await page.getByRole("button", { name: "Профили", exact: true }).click();
  }
});

test("saved manual proxy without a remembered mode restores system proxy when disabled", async ({ page }) => {
  await page.evaluate(() => {
    localStorage.clear();
    sessionStorage.setItem("sbp-test-settings", JSON.stringify({ connection_mode: "proxy", system_proxy: false }));
  });
  await page.reload();
  const modes = page.getByRole("radiogroup", { name: "Способ подключения", exact: true });
  const vpn = modes.getByRole("radio", { name: "VPN устройства", exact: true });
  const proxy = modes.getByRole("radio", { name: "Системный прокси", exact: true });
  await expect(vpn).toBeDisabled();
  await expect(proxy).toBeDisabled();
  await page.getByRole("button", { name: "Настройки", exact: true }).click();
  const manual = page.getByRole("switch", { name: "Локальный прокси вручную", exact: true });
  await expect(manual).toBeChecked();
  await manual.uncheck();
  await expect(proxy).toBeDisabled();
  await expect(vpn).toBeDisabled();
  await expect(proxy).toBeChecked();
  await expect(vpn).not.toBeChecked();
  await page.getByRole("button", { name: "Сохранить настройки", exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__sbpTest.view().settings))
    .toMatchObject({ connection_mode: "proxy", system_proxy: true });
  await expect(proxy).toBeEnabled();
  await expect(vpn).toBeEnabled();
});

test("quick controls preserve an unsaved network preview and survive cancelling its draft", async ({ page }) => {
  const tabs = page.getByRole("navigation", { name: "Разделы настроек" });
  const saved = () => page.evaluate(() => (window as any).__sbpTest.view().settings);
  const lastConnection = () => page.evaluate(() => (window as any).__sbpTest.connectionSettings.at(-1));
  await page.getByRole("radio", { name: "VPN устройства", exact: true }).click();
  await expect.poll(saved).toMatchObject({ connection_mode: "vpn", system_proxy: false });
  await page.getByRole("button", { name: "Настройки", exact: true }).click();
  await page.getByLabel("Порт локального прокси", { exact: true }).fill("11080");
  await tabs.getByRole("button", { name: "DNS", exact: true }).click();
  await page.getByLabel("DNS для VPN и прокси", { exact: true }).fill("https://dns.example.test/dns-query");
  await tabs.getByRole("button", { name: "Маршрутизация", exact: true }).click();
  await page.getByRole("combobox", { name: "Региональный шаблон", exact: true }).click();
  await page.getByRole("option", { name: "Локальные сети напрямую", exact: true }).click();
  await expect(page.locator(".routing-table tbody tr")).toHaveCount(5);
  await page.getByRole("button", { name: "Профили", exact: true }).click();
  await page.getByRole("button", { name: "Подключить", exact: true }).click();
  await expect.poll(lastConnection).toMatchObject({ proxy_port: 11080 });
  await page.getByRole("radio", { name: "Системный прокси", exact: true }).click();
  await expect(page.getByRole("radio", { name: "Системный прокси", exact: true })).toBeChecked();
  await page.getByRole("radiogroup", { name: "Режим маршрутизации", exact: true })
    .getByRole("radio", { name: "Весь трафик", exact: true }).click();
  await expect.poll(saved).toMatchObject({
    proxy_port: 10808, connection_mode: "proxy", system_proxy: true,
    advanced: { routing_mode: "global" },
  });
  const persisted = await saved();
  expect(persisted.advanced?.network?.dns_remote || "").toBe("");
  expect(persisted.advanced?.rules || []).toEqual([]);
  await expect.poll(lastConnection).toMatchObject({
    proxy_port: 11080, connection_mode: "proxy", system_proxy: true,
    advanced: { routing_mode: "global", network: { dns_remote: "https://dns.example.test/dns-query" } },
  });
  expect((await lastConnection()).advanced.rules).toHaveLength(5);
  await expect(page.getByRole("button", { name: "Сохранить настройки", exact: true })).toBeEnabled();
  await page.getByRole("button", { name: "Настройки", exact: true }).click();
  await expect(page.locator(".routing-table tbody tr")).toHaveCount(5);
  await tabs.getByRole("button", { name: "DNS", exact: true }).click();
  await expect(page.getByLabel("DNS для VPN и прокси", { exact: true })).toHaveValue("https://dns.example.test/dns-query");
  await tabs.getByRole("button", { name: "Основные", exact: true }).click();
  await expect(page.getByLabel("Порт локального прокси", { exact: true })).toHaveValue("11080");
  await page.getByRole("button", { name: "Отменить изменения настроек", exact: true }).click();
  await expect.poll(lastConnection).toMatchObject({
    proxy_port: 10808, connection_mode: "proxy", system_proxy: true,
    advanced: { routing_mode: "global" },
  });
  expect((await lastConnection()).advanced?.rules || []).toEqual([]);
  await expect(page.getByLabel("Порт локального прокси", { exact: true })).toHaveValue("10808");
  await expect(page.getByRole("radio", { name: "Системный прокси", exact: true })).toBeChecked();
  await expect(page.getByRole("radiogroup", { name: "Режим маршрутизации", exact: true })
    .getByRole("radio", { name: "Весь трафик", exact: true })).toBeChecked();
  await expect(page.getByRole("button", { name: "Сохранить настройки", exact: true })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Отменить изменения настроек", exact: true })).toBeDisabled();
});

test("quick switches ignore untested drafts, then saving applies network changes to the running profile", async ({ page }) => {
  const history = () => page.evaluate(() => (window as any).__sbpTest.connectionSettings);
  await page.getByRole("button", { name: "Подключить", exact: true }).click();
  await page.getByRole("button", { name: "Настройки", exact: true }).click();
  const port = page.getByLabel("Порт локального прокси", { exact: true });
  await port.fill("11080");
  await page.getByRole("radio", { name: "VPN устройства", exact: true }).click();
  await expect.poll(history).toHaveLength(2);
  expect((await history()).at(-1)).toMatchObject({ proxy_port: 10808, connection_mode: "vpn" });
  await expect(port).toHaveValue("11080");
  await page.getByRole("button", { name: "Сохранить настройки", exact: true }).click();
  await expect.poll(history).toHaveLength(3);
  expect((await history()).at(-1)).toMatchObject({ proxy_port: 11080, connection_mode: "vpn" });
});

test("failed quick persistence keeps the existing connection and unrelated settings draft", async ({ page }) => {
  await page.getByRole("button", { name: "Подключить", exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__sbpTest.connections.length)).toBe(1);
  await page.getByRole("button", { name: "Настройки", exact: true }).click();
  await page.getByLabel("Порт локального прокси", { exact: true }).fill("11080");
  await page.evaluate(() => {
    const bridge = (window as any).__TAURI_INTERNALS__;
    const original = bridge.invoke;
    bridge.invoke = async (command: string, args: any) => {
      if (command === "save_settings") throw new Error("quick-save-rejected");
      return original(command, args);
    };
  });
  await page.getByRole("radio", { name: "VPN устройства", exact: true }).click();
  await expect(page.getByRole("log").getByText("quick-save-rejected", { exact: true })).toBeVisible();
  await expect(page.getByRole("radio", { name: "VPN устройства", exact: true })).not.toBeChecked();
  await expect(page.getByLabel("Порт локального прокси", { exact: true })).toHaveValue("11080");
  expect(await page.evaluate(() => (window as any).__sbpTest.connections.length)).toBe(1);
  const persisted = await page.evaluate(() => (window as any).__sbpTest.view().settings);
  expect(persisted.proxy_port).toBe(10808);
  expect(persisted.connection_mode ?? "proxy").toBe("proxy");
  await expect(page.getByRole("button", { name: "Сохранить настройки", exact: true })).toBeEnabled();
});

test("failed quick reconnect keeps the saved choice without creating a settings draft", async ({ page }) => {
  await page.getByRole("button", { name: "Подключить", exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__sbpTest.connections.length)).toBe(1);
  await page.evaluate(() => {
    const bridge = (window as any).__TAURI_INTERNALS__;
    const original = bridge.invoke;
    bridge.invoke = async (command: string, args: any) => {
      if (command === "connect_profile") throw new Error("quick-connect-rejected");
      return original(command, args);
    };
  });
  await page.getByRole("radio", { name: "VPN устройства", exact: true }).click();
  await expect(page.getByRole("log").getByText("quick-connect-rejected", { exact: true })).toBeVisible();
  await expect.poll(() => page.evaluate(() => (window as any).__sbpTest.view().settings)).toMatchObject({ connection_mode: "vpn", system_proxy: false });
  await expect(page.getByRole("radio", { name: "VPN устройства", exact: true })).toBeChecked();
  await expect(page.getByRole("button", { name: "Сохранить настройки", exact: true })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Отменить изменения настроек", exact: true })).toBeDisabled();
});

test("a delayed library refresh cannot undo an automatically saved quick choice", async ({ page }) => {
  await page.evaluate(() => {
    const bridge = (window as any).__TAURI_INTERNALS__;
    const original = bridge.invoke;
    const delayed: any = { captured: false, returned: false };
    (window as any).__sbpDelayedLibrary = delayed;
    bridge.invoke = async (command: string, args: any) => {
      if (command === "library" && !delayed.captured) {
        delayed.captured = true;
        const snapshot = await original(command, args);
        await new Promise<void>(resolve => { delayed.release = resolve; });
        delayed.returned = true;
        return snapshot;
      }
      return original(command, args);
    };
  });
  await expect.poll(() => page.evaluate(() => !!(window as any).__sbpDelayedLibrary.release), { timeout: 10000 }).toBe(true);
  await page.getByRole("radio", { name: "VPN устройства", exact: true }).click();
  await expect(page.getByRole("radio", { name: "VPN устройства", exact: true })).toBeChecked();
  await expect.poll(() => page.evaluate(() => (window as any).__sbpTest.view().settings)).toMatchObject({ connection_mode: "vpn", system_proxy: false });
  await page.evaluate(() => (window as any).__sbpDelayedLibrary.release());
  await expect.poll(() => page.evaluate(() => (window as any).__sbpDelayedLibrary.returned)).toBe(true);
  // Flush the frame that could render the stale reply, without sleeping.
  await page.evaluate(() => new Promise(requestAnimationFrame));
  await expect(page.getByRole("radio", { name: "VPN устройства", exact: true })).toBeChecked();
  await expect(page.getByRole("button", { name: "Сохранить настройки", exact: true })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Отменить изменения настроек", exact: true })).toBeDisabled();
});

test("network settings retain TUN, DNS and proxy options across tabs and save", async ({
  page,
}) => {
  await page.getByRole("button", { name: "Настройки", exact: true }).click();
  await page.getByRole("button", { name: "TUN", exact: true }).click();
  await page.getByLabel("MTU", { exact: true }).fill("1500");
  await page.getByRole("combobox", { name: "Сетевой стек" }).click();
  await page.getByRole("option", { name: "System", exact: true }).click();
  await page.getByLabel("IPv6 в TUN", { exact: true }).uncheck();
  await page.getByRole("button", { name: "DNS", exact: true }).click();
  await page
    .getByLabel("DNS для VPN и прокси", { exact: true })
    .fill("https://dns.example/dns-query");
  await page
    .getByLabel("Локальные имена DNS", { exact: true })
    .fill("service.test 192.0.2.1");
  await page.getByLabel("Отключить DNS-кэш", { exact: true }).check();
  await page.getByRole("button", { name: "Прокси", exact: true }).click();
  await page.getByLabel("Прокси для локальной сети").check();
  await page.getByLabel("Порт LAN-прокси", { exact: true }).fill("18090");
  await page.getByLabel("Логин LAN-прокси", { exact: true }).fill("lan-test");
  await page
    .getByLabel("Пароль LAN-прокси", { exact: true })
    .fill("test-password");
  await page
    .getByLabel("Исключения системного прокси", { exact: true })
    .fill("localhost;*.example.org");
  await page.getByRole("button", { name: "Основные", exact: true }).click();
  await page.getByLabel("Объём теста скорости, МиБ", { exact: true }).fill("2");
  await page
    .getByRole("button", { name: "Сохранить настройки", exact: true })
    .click();
  const n = await page.evaluate(
    () => (window as any).__sbpTest.view().settings.advanced.network,
  );
  expect(n.tun_mtu).toBe(1500);
  expect(n.tun_stack).toBe("system");
  expect(n.tun_ipv6).toBe(false);
  expect(n.dns_remote).toBe("https://dns.example/dns-query");
  expect(n.dns_hosts).toBe("service.test 192.0.2.1");
  expect(n.dns_disable_cache).toBe(true);
  expect(n.proxy_bypass).toBe("localhost;*.example.org");
  expect(n.lan_enabled).toBe(true);
  expect(n.lan_port).toBe(18090);
  expect(n.lan_username).toBe("lan-test");
  expect(n.lan_password).toBe("test-password");
  expect(n.speed_test_mib).toBe(2);
  await page.getByRole("button", { name: "TUN", exact: true }).click();
  await expect(page.getByLabel("MTU", { exact: true })).toHaveValue("1500");
  await expect(
    page.getByRole("combobox", { name: "Сетевой стек" }),
  ).toContainText("System");
});

test("compound rules retain conditions and choose a real profile id", async ({
  page,
}) => {
  await page.getByRole("button", { name: "Настройки", exact: true }).click();
  await page
    .getByRole("button", { name: "Маршрутизация", exact: true })
    .click();
  await page.getByRole("button", { name: "Правило", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Правило маршрутизации" });
  await dialog
    .getByLabel("Название правила", { exact: true })
    .fill("Рабочий браузер");
  await dialog
    .getByRole("combobox", { name: "Условие 1", exact: true })
    .click();
  await page
    .getByRole("option", { name: "Приложение по имени", exact: true })
    .click();
  await dialog
    .getByLabel("Значения условия 1", { exact: true })
    .fill("browser.exe; app*.exe");
  await dialog.getByRole("button", { name: "Условие", exact: true }).click();
  await dialog
    .getByLabel("Значения условия 2", { exact: true })
    .fill("443;8000-8100");
  await dialog
    .getByRole("combobox", { name: "Действие правила", exact: true })
    .click();
  await page
    .getByRole("option", { name: "Другой сервер или цепочка", exact: true })
    .click();
  await dialog
    .getByRole("combobox", { name: "Выход правила", exact: true })
    .click();
  await page.getByRole("option", { name: /Amsterdam/ }).click();
  await dialog.getByRole("button", { name: "Готово", exact: true }).click();
  await page
    .getByRole("button", { name: "Сохранить настройки", exact: true })
    .click();
  const r = await page.evaluate(
    () => (window as any).__sbpTest.view().settings.advanced.rules[0],
  );
  expect(r.conditions).toEqual([
    { kind: "process_name", values: ["browser.exe", "app*.exe"] },
    { kind: "port", values: ["443", "8000-8100"] },
  ]);
  expect(r.target).toBe("two");
  expect(r.action).toBe("profile");
  await setRegularViewport(page, 640, 600);
  const outputHeader = page.locator(".routing-table").getByRole("columnheader", { name: "Выход", exact: true });
  await expect(outputHeader).toBeVisible();
  const outputBounds = await outputHeader.boundingBox();
  expect(outputBounds!.x + outputBounds!.width).toBeLessThanOrEqual(640);
  await expect(page.locator(".routing-table tbody tr").first().locator("td").nth(3)).toContainText("Amsterdam");
  await page.getByLabel("Включить правило 1").uncheck();
  await page
    .getByRole("button", { name: "Сохранить настройки", exact: true })
    .click();
  expect(
    await page.evaluate(
      () =>
        (window as any).__sbpTest.view().settings.advanced.rules[0].disabled,
    ),
  ).toBe(true);
});

test("connections create a compound exception from engine metadata and close the actual id", async ({
  page,
}) => {
  await page.evaluate(() =>
    (window as any).__sbpTest.liveConnections([
      {
        id: "live-1",
        process: "C:\\Apps\\browser.exe",
        host: "office.example",
        ip: "192.0.2.1",
        port: 443,
        network: "tcp",
        upload: 100,
        download: 200,
        rule: "Работа",
        rule_id: "r1",
        action: "profile",
        target: "two",
      },
    ]),
  );
  await page.getByRole("button", { name: "Соединения", exact: true }).click();
  await expect(page.locator(".connection-table")).toContainText(
    "office.example:443",
  );
  await page.screenshot({path:"artifacts/ui-audit-dec01/connections-populated.png"});
  await page.getByLabel("Создать исключение live-1", { exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Правило маршрутизации" });
  await expect(
    dialog.getByLabel("Значения условия 1", { exact: true }),
  ).toHaveValue("C:\\Apps\\browser.exe");
  await expect(
    dialog.getByLabel("Значения условия 2", { exact: true }),
  ).toHaveValue("office.example");
  await page.screenshot({path:"artifacts/ui-audit-dec01/connection-rule.png"});
  await dialog.getByRole("button", { name: "Сохранить", exact: true }).click();
  const rule = await page.evaluate(
    () => (window as any).__sbpTest.view().settings.advanced.rules[0],
  );
  expect(rule.conditions.map((c: any) => c.kind)).toEqual([
    "process_path",
    "domain",
    "port",
    "network",
  ]);
  await page.getByLabel("Закрыть соединение live-1", { exact: true }).click();
  await expect(page.locator(".connection-table tbody tr")).toHaveCount(0);
});

test("dock tabs preserve expanded and collapsed geometry and server scroll", async ({
  page,
}) => {
  for (const width of [1220, 390]) {
    await setRegularViewport(page, width, 780);
    const panel = page.getByRole("region", { name: "Логи подключения" });
    const grip = page.getByRole("separator", { name: "Высота логов" });
    for (const mode of ["expanded", "collapsed", "maximized"]) {
      if (mode === "collapsed") {
        for (let i = 0; i < 60; i++) await grip.press("ArrowDown");
        await expect(grip).toHaveAttribute("aria-valuenow", "36");
      }
      if (mode === "maximized")
        for (let i = 0; i < 40; i++) await grip.press("ArrowUp");
      const before = await panel.boundingBox();
      const tableBefore = await page.locator(".profiles-page").boundingBox();
      for (let n = 0; n < 3; n++) {
        await page
          .getByRole("button", { name: "Соединения", exact: true })
          .click();
        expect(await panel.boundingBox()).toEqual(before);
        if (mode === "collapsed")
          await expect(page.locator(".dock-content")).toBeHidden();
        await page.getByRole("button", { name: "Логи", exact: true }).click();
        expect(await panel.boundingBox()).toEqual(before);
        expect(await page.locator(".profiles-page").boundingBox()).toEqual(
          tableBefore,
        );
      }
    }
  }
});

test("hover preserves typography and shared select supports keyboard", async ({
  page,
}) => {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("DOM.enable");
  await cdp.send("CSS.enable");
  async function checkHover() {
    const { root } = await cdp.send("DOM.getDocument");
    const { nodeIds } = await cdp.send("DOM.querySelectorAll", {
      nodeId: root.nodeId,
      selector: "button, summary, .server-row, .protocol-block",
    });
    const typography = (styles: { name: string; value: string }[]) =>
      styles.filter((s) =>
        [
          "font-weight",
          "font-size",
          "font-family",
          "letter-spacing",
          "text-shadow",
          "filter",
          "opacity",
        ].includes(s.name),
      );
    for (const nodeId of nodeIds) {
      const before = await cdp.send("CSS.getComputedStyleForNode", { nodeId });
      await cdp.send("CSS.forcePseudoState", {
        nodeId,
        forcedPseudoClasses: ["hover"],
      });
      const after = await cdp.send("CSS.getComputedStyleForNode", { nodeId });
      expect(typography(after.computedStyle)).toEqual(
        typography(before.computedStyle),
      );
      await cdp.send("CSS.forcePseudoState", {
        nodeId,
        forcedPseudoClasses: [],
      });
    }
  }
  await checkHover();
  const select = page.getByRole("combobox", {
    name: "Сервер",
    exact: true,
  });
  await expect(select.locator("svg path")).toHaveAttribute("d", "m4 6 4 4 4-4");
  const compactFont = await select.evaluate(element => getComputedStyle(element).fontSize);
  await select.click();
  await expect(page.locator(".ui-select-popup:popover-open").getByRole("option").first())
    .toHaveCSS("font-size", compactFont);
  await select.press("End");
  await select.press("Enter");
  await expect(select).toHaveText("telemost.example.test");
  await expect(page.locator("#connection-protocol")).toHaveValue("three");
  await expect(
    page.getByRole("button", { name: "Подключить", exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Настройки", exact: true }).click();
  const theme = page.getByRole("combobox", { name: "Тема", exact: true });
  const port = page.getByLabel("Порт локального прокси", { exact: true });
  // The round power control has its own hit target. Fields still use the desktop control tokens.
  const connect = page.getByRole("button", { name: "Подключить", exact: true });
  await expect(connect).toHaveClass(/connection-orb/);
  const powerTarget = (await connect.boundingBox())!;
  expect(powerTarget.width).toBeCloseTo(powerTarget.height, 0);
  expect(powerTarget.width).toBeGreaterThanOrEqual(40);
  expect(powerTarget.width).toBeLessThanOrEqual(48);
  const mainFont = await theme.evaluate(element => getComputedStyle(element).getPropertyValue("--ui-font-size").trim());
  await expect(theme).toHaveCSS("font-size", mainFont);
  await expect(port).toHaveCSS("font-size", mainFont);
  await expect(port.locator("xpath=ancestor::label[1]").locator(".setting-label")).toHaveCSS("font-size", mainFont);
  const height = await theme.evaluate(el => getComputedStyle(el).getPropertyValue("--ui-control-height").trim());
  expect(parseFloat(height)).toBeLessThanOrEqual(26);
  await expect(theme).toHaveCSS("height", height);
  await expect(port).toHaveCSS("height", height);
  await theme.click();
  await expect(page.locator(".ui-select-popup:popover-open").getByRole("option").first())
    .toHaveCSS("font-size", mainFont);
  await theme.press("Escape");
  await checkHover();
  await cdp.detach();
});

test("protocol forms share fields and select popups stay inside their frame", async ({
  page,
}) => {
  for (const protocol of [
    "VLESS",
    "AmneziaWG",
    "Конфигурация JSON",
    "Группа с автовыбором",
    "Цепочка прокси",
  ]) {
    await page.locator(".configuration-menu summary").click();
    await page
      .locator(".configuration-options")
      .getByRole("button", { name: protocol, exact: true })
      .click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    const controls = await dialog
      .locator(
        "input:not([type=checkbox],[type=radio],[type=file]), .ui-select-trigger",
      )
      .evaluateAll((es) =>
        es
          .filter((e) => e.getBoundingClientRect().width)
          .map((e) => ({
            height: e.getBoundingClientRect().height,
            weight: getComputedStyle(e).fontWeight,
          })),
      );
    const fieldHeight = await dialog.evaluate(el => parseFloat(getComputedStyle(el).getPropertyValue("--ui-field-height")));
    expect(controls.length).toBeGreaterThan(0);
    for (const control of controls) {
      expect(control, protocol).toEqual({ height: fieldHeight, weight: "400" });
    }
    const combo = dialog
      .getByRole("combobox")
      .filter({ has: page.locator("svg") })
      .first();
    if (await combo.count()) {
      await combo.click();
      await expect(page.locator(".ui-select-popup:popover-open")).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(dialog).toBeVisible();
      await expect(page.locator(".ui-select-popup:popover-open")).toHaveCount(
        0,
      );
    }
    await page
      .getByRole("button", { name: "Закрыть редактор", exact: true })
      .click();
  }
});

test("save only enables for changed settings and clears after save or revert", async ({
  page,
}) => {
  await page.getByRole("button", { name: "Настройки", exact: true }).click();
  const save = page.getByRole("button", {
    name: "Сохранить настройки",
    exact: true,
  });
  await expect(save).toBeDisabled();
  const port = page.getByLabel("Порт локального прокси", { exact: true });
  await port.fill("11080");
  await expect(save).toBeEnabled();
  await port.fill("10808");
  await expect(save).toBeDisabled();
  await page.getByRole("button", { name: "TUN", exact: true }).click();
  await page.getByLabel("MTU", { exact: true }).fill("1500");
  await expect(save).toBeEnabled();
  await page.getByRole("button", { name: "Основные", exact: true }).click();
  await expect(save).toBeEnabled();
  await page.getByRole("button", { name: "TUN", exact: true }).click();
  await page.getByLabel("MTU", { exact: true }).fill("1280");
  await expect(save).toBeDisabled();
  await page.getByLabel("MTU", { exact: true }).fill("1400");
  await save.click();
  await expect(save).toBeDisabled();
  await page.getByLabel("MTU", { exact: true }).fill("1500");
  await expect(save).toBeEnabled();
  await page.getByLabel("MTU", { exact: true }).fill("1400");
  await expect(save).toBeDisabled();
});

test("clearing routing presets is reversible even when the saved list was empty", async ({page}) => {
  const button = (name: string) => page.getByRole("button", {name, exact: true});
  await button("Настройки").click();
  await button("Маршрутизация").click();
  const preset = page.getByRole("combobox", { name: "Региональный шаблон" });
  await preset.click();
  await page.getByRole("option", {name: "Локальные сети напрямую"}).click();
  const rows = page.locator(".routing-table tbody tr");
  await expect(rows).toHaveCount(5);
  await preset.click();
  await page.getByRole("option", {name: "Очистить личные правила"}).click();
  await expect(page.locator(".rule-undo")).toContainText("Правила очищены");
  await button("Вернуть").click();
  await expect(rows).toHaveCount(5);
  await expect(page.locator(".rule-undo")).toHaveCount(0);
});

test("settings search jumps to a control and keeps unsaved changes", async ({ page }) => {
  await page.getByRole("button", {name: "Настройки", exact: true}).click();
  const port = page.getByLabel("Порт локального прокси", {exact: true});
  await port.fill("11888");
  const find = page.getByRole("combobox", { name: "Поиск по настройкам" });
  await page.keyboard.press("Control+f");
  await expect(find).toBeFocused();
  await find.fill("mtu");
  await find.press("Enter");
  await expect(page.getByLabel("MTU", {exact: true})).toBeFocused();
  const trigger = page.getByRole("button", {name: "Найти настройку"});
  await trigger.click();
  await find.fill("zzzzzz");
  await expect(page.locator("#settings-results [role=option]")).toHaveCount(0);
  await find.press("Escape");
  await expect(trigger).toBeFocused();
  await expect(find).toBeHidden();
  await page.getByRole("button", {name:"Основные", exact:true}).click();
  await expect(port).toHaveValue("11888");
  await expect(page.getByRole("button", {name: "Сохранить настройки", exact:true})).toBeEnabled();
});

test("settings help follows actions and search across the narrow breakpoint", async ({page}) => {
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const panel = page.getByRole("complementary", {name: "Описание настройки"});
  await page.setViewportSize({width: 1220, height: 720});
  await button("Настройки").click();
  await button("Резервные копии").click();
  await expect(panel).toContainText("ключи доступа");
  await button("Выбрать копию для восстановления").focus();
  await expect(panel).toContainText("подтверждения");
  await page.keyboard.press("Control+f");
  const search = page.getByRole("combobox", { name: "Поиск по настройкам" });
  await search.fill("личные правила");
  await search.press("Enter");
  await expect(page.getByRole("searchbox", {name: "Поиск правил"})).toBeFocused();
  await expect(panel).toContainText("первое подходящее правило");
  await page.setViewportSize({width: 960, height: 720});
  const info = page.locator(".routing-heading .setting-info");
  await expect(panel).toBeHidden();
  await info.focus();
  await info.press("Enter");
  await expect(page.locator(".routing-heading .setting-description")).toBeVisible();
  await page.setViewportSize({width: 961, height: 720});
  await expect(info).toBeHidden();
  await expect(page.locator(".routing-heading .setting-description")).toBeHidden();
  await expect(panel).toContainText("первое подходящее правило");
});

test("empty log filter clears text and severity without losing entries", async ({ page }) => {
  const input = page.getByRole("searchbox", {name: "Фильтр логов"});
  await expect(page.getByRole("log")).toContainText("Отключено");
  await input.fill("zzzzzz");
  await page.getByRole("combobox", {name: "Уровень логов", exact:true}).click();
  await page.getByRole("option", {name:"Ошибки", exact:true}).click();
  await page.getByRole("button", { name: "Сбросить фильтры", exact:true }).click();
  await expect(input).toHaveValue("");
  await expect(page.getByRole("log")).toContainText("Отключено");
});

test("static setting descriptions replace hover hints without changing the controls", async ({
  page,
}) => {
  await page.getByRole("button", { name: "Настройки", exact: true }).click();
  await expect(page.getByRole("switch", { name: "Автопереключение", exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "Прокси", exact: true }).click();
  const row = page
    .locator(".setting-row")
    .filter({
      has: page.getByRole("switch", {
        name: "Локальные имена напрямую",
        exact: true,
      }),
    });
  const hint = page.locator("aside.settings-help-panel");
  const toggle = page.getByRole("switch", {
    name: "Локальные имена напрямую",
    exact: true,
  });
  await expect(
    page.locator(
      ".advanced-settings .editor-note, .advanced-settings .setting-row small",
    ),
  ).toHaveCount(0);
  await row.getByText("Локальные имена напрямую", { exact: true }).click();
  await expect(toggle).toBeChecked();
  await toggle.click();
  await expect(toggle).not.toBeChecked();
  await row.getByText("Локальные имена напрямую", { exact: true }).click();
  await expect(toggle).not.toBeChecked();
  await toggle.click();
  await expect(toggle).toBeChecked();
  await toggle.focus();
  await toggle.press("Space");
  await expect(toggle).not.toBeChecked();
  await toggle.press("Space");
  await expect(toggle).toBeChecked();
  await expect(hint).toBeVisible();
  await expect(hint).toContainText("<local>");
  await hint.hover();
  await expect(page.locator('[title]:visible, [role=tooltip]')).toHaveCount(0);
  await expect(hint).not.toContainText(/[—·]/);
  await page.setViewportSize({ width: 900, height: 720 });
  await expect(hint).toBeHidden();
  const info = row.getByRole("button", { name: "Справка", exact: true });
  await info.hover();
  await expect(row.locator(".setting-description")).toBeHidden();
  await info.click();
  await expect(toggle).toBeChecked();
  await expect(row.locator(".setting-description")).toBeVisible();
  await expect(row.locator(".setting-description")).toContainText("<local>");
  await info.click();
  await expect(row.locator(".setting-description")).toBeHidden();
  await expect(toggle).toBeChecked();
});

test("draft follows both pages, previews without saving and cancels the real connection parameters", async ({
  page,
}) => {
  await page.getByRole("button", { name: "Настройки", exact: true }).click();
  await page
    .getByLabel("Порт локального прокси", { exact: true })
    .fill("11080");
  const actions = page.getByRole("toolbar", {
    name: "Несохранённые настройки",
  });
  await expect(actions).toBeVisible();
  const bounds = await actions.boundingBox();
  await page.getByRole("button", { name: "Профили", exact: true }).click();
  expect(await actions.boundingBox()).toEqual(bounds);
  await page.getByRole("button", { name: "Подключить", exact: true }).click();
  await expect
    .poll(() =>
      page.evaluate(
        () => (window as any).__sbpTest.connectionSettings.at(-1)?.proxy_port,
      ),
    )
    .toBe(11080);
  expect(
    await page.evaluate(
      () => (window as any).__sbpTest.view().settings.proxy_port,
    ),
  ).toBe(10808);
  // Periodic library refresh must not replace the draft.
  await page.waitForTimeout(5100);
  await page.getByRole("button", { name: "Настройки", exact: true }).click();
  await expect(
    page.getByLabel("Порт локального прокси", { exact: true }),
  ).toHaveValue("11080");
  await page.getByRole("button", { name: "Профили", exact: true }).click();
  await page
    .getByRole("button", { name: "Отменить изменения настроек", exact: true })
    .click();
  await expect(actions.getByRole("button")).toHaveCount(2);
  await expect(actions.getByRole("button", {name:"Отменить изменения настроек",exact:true})).toBeDisabled();
  expect(
    await page.evaluate(
      () => (window as any).__sbpTest.connectionSettings.at(-1).proxy_port,
    ),
  ).toBe(10808);
  await page.getByRole("button", { name: "Настройки", exact: true }).click();
  await expect(
    page.getByLabel("Порт локального прокси", { exact: true }),
  ).toHaveValue("10808");
  await page
    .getByLabel("Порт локального прокси", { exact: true })
    .fill("12080");
  await page.getByRole("button", { name: "Профили", exact: true }).click();
  await page
    .getByRole("button", { name: "Сохранить настройки", exact: true })
    .click();
  await expect(actions.getByRole("button")).toHaveCount(2);
  await expect(actions.getByRole("button", {name:"Отменить изменения настроек",exact:true})).toBeDisabled();
  expect(
    await page.evaluate(
      () => (window as any).__sbpTest.view().settings.proxy_port,
    ),
  ).toBe(12080);
});

test("the journal holds its reading position, follows the end and respects explicit off", async ({page}) => {
  await page.setViewportSize({width:980,height:590});
  await page.evaluate(() => {
    const tauri = (window as any).__TAURI_INTERNALS__;
    const invoke = tauri.invoke;
    let sent = 0;
    (window as any).feedRows = 35;
    tauri.invoke = async (command: string, args: any) => {
      if (command !== "traffic_events") return invoke(command, args);
      const traffic = [];
      while (sent < (window as any).feedRows) {
        const seq = ++sent;
        traffic.push({ seq, at_ms: Date.now(), port: 443, protocol: "CONNECT", state: "connected",
          reason: "", target: "", rule: "", route: "direct", host: "row-" + seq + ".example" });
      }
      return traffic;
    };
  });
  await page.getByRole("button", {name:"Подключить",exact:true}).click();
  const log = page.getByRole("log");
  const follow = page.getByLabel("Автопрокрутка логов");
  const bar = page.getByRole("scrollbar",{name:"Прокрутка логов"});
  const atBottom = () => log.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight);
  await expect(log).toContainText("row-35.example");
  await expect.poll(atBottom).toBeLessThanOrEqual(1);
  await bar.press("PageUp");
  await expect(follow).not.toBeChecked();
  const y = await log.evaluate(el => el.scrollTop);
  await page.evaluate(() => { (window as any).feedRows = 40; });
  await expect(log).toContainText("row-40.example");
  expect(await log.evaluate(el => el.scrollTop)).toBeCloseTo(y, 0);
  await bar.press("End");
  await expect(follow).toBeChecked();
  await page.evaluate(() => { (window as any).feedRows = 48; });
  await expect(log).toContainText("row-48.example");
  await expect.poll(atBottom).toBeLessThanOrEqual(1);
  await follow.click();
  await bar.press("Home");
  await bar.press("End");
  await expect(follow).not.toBeChecked();
});

test("expanded traffic shows a long endpoint once and retains hidden fields in compact layouts", async ({page}) => {
  await page.evaluate(() => {
    const tauri = (window as any).__TAURI_INTERNALS__;
    const invoke = tauri.invoke;
    const traffic = {seq:1, at_ms: Date.now(), port:443, host:"example".repeat(18)+".test",
      protocol:"CONNECT", state:"failed", reason:"timeout", route:"profile", rule:"Рабочие приложения",target:"one"};
    tauri.invoke = async (command: string, args: any) => command === "traffic_events"
      ? [traffic, {...traffic,seq:2}] : invoke(command,args);
  });
  await page.getByRole("button", {name:"Подключить", exact:true}).click();
  const log = page.getByRole("log");
  const row = log.locator("details").last();
  await row.locator("summary").click();
  await expect(row).toHaveAttribute("open","");
  await expect(page.getByLabel("Автопрокрутка логов")).not.toBeChecked();
  for (const width of [1220,701,520,390]) {
    await setRegularViewport(page, width, 640);
    await expect(row.locator(".flow-address")).toHaveCount(1);
    await expect(row.getByLabel("Соединений: 2", {exact:true})).toBeVisible();
    for (const part of ["CONNECT","Рабочие приложения","Истекло время ожидания"])
      expect((await row.innerText()).split(part)).toHaveLength(2);
    expect(await row.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    expect(await row.locator(".flow-address").evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  }
});

test("route filters fit at the minimum window width and show only matching connections", async ({ page }) => {
  await setRegularViewport(page, 360, 580);
  await page.evaluate(() => {
    const tauri = (window as any).__TAURI_INTERNALS__;
    const invoke = tauri.invoke;
    let cleared = false;
    tauri.invoke = async (command: string, args: any) => {
      if (command === "clear_traffic_events") { cleared = true; return; }
      if (command !== "traffic_events") return invoke(command, args);
      const event = { at_ms: Date.now(), port: 443, protocol: "CONNECT", state: "connected", reason: "", target: "", rule: "" };
      return cleared ? [] : [
        { ...event, seq: 1, route: "proxy", host: "cloud.example" },
        { ...event, seq: 2, route: "direct", host: "local.example" },
        { ...event, seq: 3, route: "direct", host: "local.example" },
      ];
    };
  });
  await page.getByRole("button", { name: "Подключить", exact: true }).click();
  const logs = page.getByRole("log");
  await expect(logs).toContainText("cloud.example:443");
  await expect(logs).toContainText("local.example:443");
  await expect(logs.locator("summary")).toHaveCount(2);
  await logs.getByLabel("Соединений: 2", { exact: true }).click();
  await expect(logs.locator("details[open]").getByText("CONNECT", {exact: true})).toBeVisible();
  await logs.getByLabel("Соединений: 2", { exact: true }).click();
  const select = page.getByRole("combobox", { name: "Уровень логов", exact: true });
  for (const width of [360, 390, 520, 530, 680, 1220]) {
    await setRegularViewport(page, width, 580);
    const bounds = (await select.boundingBox())!;
    expect(bounds.width).toBeGreaterThanOrEqual(100);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(width);
  }
  await select.click();
  await page.getByRole("option", { name: "Через сервер", exact: true }).click();
  await expect(logs).not.toContainText("local.example:443");
  await expect(logs).toContainText("cloud.example:443");
  await page.getByRole("button", { name: "Очистить логи" }).click();
  await expect(logs).not.toContainText("cloud.example:443");
});

test("an occupied preferred port is detected without changing it or dirtying settings", async ({ page }) => {
  await page.evaluate(() => {
    const tauri = (window as any).__TAURI_INTERNALS__;
    const invoke = tauri.invoke;
    tauri.invoke = async (command: string, args: any) =>
      command === "check_proxy_port"
        ? { status: args.port === 10808 ? "busy" : "free", active_port: 41234, auto_select: true }
        : invoke(command, args);
  });
  await page.getByRole("button", { name: "Настройки", exact: true }).click();
  const field = page.getByRole("spinbutton", { name: "Порт локального прокси" });
  await expect(field).toHaveValue("10808");
  await expect(page.locator(".proxy-port-status")).toContainText("Порт занят");
  await expect(page.locator(".proxy-port-status")).toContainText("41234");
  await expect(page.getByRole("button", { name: "Сохранить настройки", exact: true })).toBeDisabled();
  await field.fill("20200");
  await expect(page.locator(".proxy-port-status")).toContainText("Порт свободен");
  await expect(page.getByRole("button", { name: "Сохранить настройки", exact: true })).toBeEnabled();
});

test("SBP link uses one subscription form without a manual fingerprint and requires explicit first trust", async ({ page }) => {
  await page.evaluate(() => {
    const tauri = (window as any).__TAURI_INTERNALS__;
    const invoke = tauri.invoke;
    tauri.invoke = async (command: string, args: any) => {
      if (command === "probe_subscription_certificate")
        return { origin: "https://panel.example", pin: "a".repeat(64) };
      if (command === "add_subscription") {
        if (args.pin !== "a".repeat(64)) throw "subscription_certificate_required";
        return invoke("library");
      }
      return invoke(command, args);
    };
  });
  await page.locator(".configuration-menu summary").click();
  await page.getByRole("button", { name: "Добавить подписку", exact: true }).click();
  const url = "https://panel.example/linker/s/" + "q".repeat(43) + "/manifest.json";
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Ссылка подписки").fill(url);
  await expect(dialog).not.toContainText("SHA");
  await dialog.getByRole("button", { name: "Добавить подписку", exact: true }).click();
  await expect(dialog).toContainText("https://panel.example");
  await expect(dialog).not.toContainText("q".repeat(43));
  await page.keyboard.press("Escape");
  await expect(dialog.getByLabel("Ссылка подписки")).toHaveValue(url);
  await dialog.getByRole("button", { name: "Добавить подписку", exact: true }).click();
  await dialog.getByRole("button", { name: "Доверять и добавить" }).click();
  await expect(dialog).toHaveCount(0);
});

test("Discord subscription keeps both pins and reports the active panel without logging the link", async ({ page }) => {
  const token = "z".repeat(43);
  const link = "https://panel.example/linker/s/" + token + "/manifest.json#sha256=" +
    "a".repeat(64) + "&mirror=backup.example:9443," + "b".repeat(64);
  await page.evaluate((link) => {
    const tauri = (window as any).__TAURI_INTERNALS__;
    const invoke = tauri.invoke;
    tauri.invoke = async (command: string, args: any) => {
      if (command !== "add_subscription") return invoke(command, args);
      if (args.url !== link || args.pin) throw "invalid_subscription_mirror";
      (window as any).__sbpTest.subscription({
        id: "replica", name: "Replicated", kind: "sbp", server: "panel.example",
        active: true, error: null, refreshed_at: 1700000000, expires_at: "2030-01-01T00:00:00Z",
        preferences: { name: "", refresh_seconds: 0, use_proxy: false, ignore_routing: false },
        usage: {}, routing: [], mirror_count: 1, using_mirror: true, last_authority: "backup.example:9443",
      });
      return invoke("library");
    };
  }, link);
  await page.locator(".configuration-menu summary").click();
  await page.getByRole("button", { name: "Добавить подписку", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Ссылка подписки").fill("<" + link + ">");
  await expect(dialog).toContainText("резервные адреса");
  await dialog.getByRole("button", { name: "Добавить подписку", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  const log = page.getByRole("log");
  await expect(log).toContainText("Резервная панель backup.example:9443");
  await expect(log).not.toContainText(token);
  await expect(log).not.toContainText("sha256=");
  await page.getByRole("button", { name: "Параметры Replicated", exact: true }).click();
  await expect(page.locator(".subscription-options").getByText("backup.example:9443", {exact: true})).toBeVisible();
});

test.describe("SBP file workflow", () => {
  const contents = JSON.stringify({ panel: "panel.example", marker: "private-fixture-only" });
  const link = "https://panel.example/linker/s/" + "q".repeat(43) + "/manifest.json";
  const calls = (page: Page) => page.evaluate(() => (window as any).__sbpTest.fileCalls);

  test.beforeEach(async ({ page }) => {
    await page.evaluate(({ contents, link }) => {
      const { __TAURI_INTERNALS__: tauri, __sbpTest: mock } = window as any;
      const invoke = tauri.invoke;
      mock.fileCalls = [];
      tauri.invoke = async (command: string, args: any) => {
        if (command === "read_clipboard") return link;
        if (command === "import_subscription_file") {
          mock.fileCalls.push(["import", args.replaceId]);
          if (args.text !== contents) throw "unrecognised-private-payload";
          if (!args.replaceId) mock.subscription({
            id: "local", name: "Offline", kind: "sbp", server: "panel.example",
            active: true, error: "subscription_network_failed", refreshed_at: 0,
            expires_at: "1970-01-01T00:00:00Z",
          });
          return invoke("library");
        }
        if (command === "export_subscription_file") {
          mock.fileCalls.push(["export", args.id]);
          return contents;
        }
        if (command === "probe_subscription_certificate")
          return { origin: "https://panel.example", pin: "a".repeat(64) };
        if (command === "add_subscription") {
          mock.fileCalls.push(["replace", args.replaceId, args.url === link, !!args.pin]);
          if (args.pin !== "a".repeat(64)) throw "subscription_certificate_required";
          return invoke("library");
        }
        return invoke(command, args);
      };
    }, { contents, link });
  });

  async function choose(page: Page, name: string, buffer = Buffer.from(contents)) {
    const [picker] = await Promise.all([
      page.waitForEvent("filechooser"),
      page.getByRole("button", { name, exact: true }).click(),
    ]);
    await picker.setFiles({ name: "sample.SBP", mimeType: "application/octet-stream", buffer });
  }

  async function openSubscription(page: Page) {
    await page.locator(".configuration-menu summary").click();
    await page.getByRole("button", { name: "Добавить подписку", exact: true }).click();
    await expect(page.getByRole("dialog")).toBeVisible();
  }

  test("rejects oversized or invalid files and retries in place without exposing data or a false expiry", async ({ page }) => {
    await openSubscription(page);
    const dialog = page.getByRole("dialog");
    const pick = "Открыть файл .sbp";
    await choose(page, pick, Buffer.alloc(8 * 1024 * 1024 + 1));
    await expect(dialog.getByRole("alert")).toContainText("8 МиБ");
    expect(await calls(page)).toEqual([]);
    await choose(page, pick, Buffer.from("invalid"));
    await expect(dialog.getByRole("alert")).toContainText("Не удалось открыть");
    await expect(page.locator("body")).not.toContainText("unrecognised-private-payload");
    await choose(page, pick);
    await expect(dialog).toHaveCount(0);
    const expiry = page.locator(".subscription-expiry");
    await expect(expiry).toHaveText("Срок уточнится после подключения");
    await expect(expiry).not.toHaveAttribute("title", /1970/);
    await expect(page.locator(".subscription-error")).toHaveCount(0);
    await page.getByRole("button", { name: "Параметры Offline" }).click();
    await choose(page, "Обновить из файла");
    await expect.poll(() => calls(page)).toEqual([
      ["import", null], ["import", null], ["import", "local"],
    ]);
    await expect(page.locator("body")).not.toContainText("private-fixture-only");
    await expect(page.getByRole("log")).not.toContainText("unrecognised-private-payload");
  });

  test("generic importer handles .sbp locally and only exports the selected subscription after confirmation", async ({ page }) => {
    await page.locator(".configuration-menu summary").click();
    await page.locator(".configuration-options").getByRole("button", { name: /^Ссылки/ }).click();
    await choose(page, "Из файла");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await page.getByRole("button", { name: "Параметры Offline" }).click();
    const save = page.getByRole("button", { name: "Сохранить .sbp", exact: true });
    page.once("dialog", (dialog) => dialog.dismiss());
    await save.click();
    expect(await calls(page)).toEqual([["import", null]]);
    page.once("dialog", (dialog) => dialog.accept());
    const [download] = await Promise.all([page.waitForEvent("download"), save.click()]);
    try {
      expect(download.suggestedFilename()).toMatch(/\.sbp$/i);
      const chunks = [];
      for await (const chunk of await download.createReadStream()) chunks.push(chunk);
      expect(Buffer.concat(chunks).toString("utf8")).toEqual(contents);
      expect(await calls(page)).toEqual([["import", null], ["export", "local"]]);
      await expect(page.locator("body")).not.toContainText("private-fixture-only");
    } finally {
      await download.delete();
    }
  });

  test("clipboard still opens the link form and certificate confirmation preserves the replacement ID", async ({ page }) => {
    const dialog = page.getByRole("dialog");
    await page.keyboard.press("Control+v");
    await expect(dialog.getByLabel("Ссылка подписки")).toHaveValue(link);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await openSubscription(page);
    await choose(page, "Открыть файл .sbp");
    await page.getByRole("button", { name: "Параметры Offline" }).click();
    await page.getByRole("button", { name: "Заменить ссылку", exact: true }).click();
    const input = dialog.getByLabel("Ссылка подписки");
    await expect(input).toBeFocused();
    await input.fill(link);
    await input.press("Enter");
    await expect(dialog).toContainText("https://panel.example");
    await expect(dialog).not.toContainText(link);
    await dialog.getByRole("button", { name: "Доверять и заменить" }).click();
    await expect(dialog).toHaveCount(0);
    expect(await calls(page)).toEqual([
      ["import", null], ["replace", "local", true, false], ["replace", "local", true, true],
    ]);
    await expect(page.getByRole("log")).not.toContainText(link);
  });
});

test("a confirmed SBP withdrawal is explained once without a profile lookup error", async ({ page }) => {
  await page.evaluate(() => (window as any).__sbpTest.subscription({
    id: "inactive", kind: "sbp", name: "Disabled", error: null, active: false,
    refreshed_at: 1700000000, expires_at: "2020-01-01T00:00:00Z",
  }));
  const log = page.getByRole("log");
  await expect(log).toContainText("Подписка «Disabled» отключена на сервере", { timeout: 9000 });
  await expect(log).not.toContainText("Профиль больше недоступен");
  await expect(log.getByText(/отключена на сервере/)).toHaveCount(1);
});

test("a fast connection shows engine startup before the final status", async ({ page }) => {
  await page.evaluate(() => {
    const tauri = (window as any).__TAURI_INTERNALS__;
    const invoke = tauri.invoke;
    let connected = false;
    tauri.invoke = async (command: string, args: any) => {
      if (command === "connect_profile") connected = true;
      if (connected && command === "engine_events")
        return [{ id: 1, code: "engine_starting", time: Math.floor(Date.now()/1000), engine: "Xray", level: "info" }];
      return invoke(command, args);
    };
  });
  await page.getByRole("button", { name: "Подключить", exact: true }).click();
  const logs = page.getByRole("log");
  await expect(logs).toContainText("Подключено: Sofia");
  const content = await logs.innerText();
  expect(content.indexOf("Запуск движка")).toBeGreaterThan(-1);
  expect(content.indexOf("Запуск движка")).toBeLessThan(content.indexOf("Подключено: Sofia"));
});

test("an invalid proxy port cannot be saved from settings or the profile list", async ({ page }) => {
  const save = page.getByRole("button", { name: "Сохранить настройки", exact: true });
  const settings = page.getByRole("button", { name: "Настройки", exact: true });
  await settings.click();
  const port = page.getByLabel("Порт локального прокси", { exact: true });
  await port.fill("2");
  await expect(page.getByText("Укажите целое число от 1024 до 65535")).toBeVisible();
  await expect(save).toBeDisabled();
  await page.getByRole("button", { name: /^Профили/ }).first().click();
  await expect(save).toBeDisabled();
  await settings.click();
  await port.fill("11080");
  await expect(save).toBeEnabled();
});

test("connections use the executable name when the engine did not provide a path", async ({ page }) => {
  await page.evaluate(() => (window as any).__sbpTest.liveConnections([{
    id: "bare", process: "browser.exe", host: "media.example", ip: "192.0.2.2",
    port: 443, network: "tcp", upload: 25, download: 72, action: "direct", rule_id: "", rule: "", target: "",
  }]));
  await page.getByRole("button", { name: "Соединения", exact: true }).click();
  const filter = page.getByLabel("Фильтр соединений");
  await filter.fill("audio.example");
  await expect(page.locator(".connection-table tbody tr")).toHaveCount(0);
  await page.getByRole("button", {name: "Сбросить фильтр", exact:true}).click();
  await expect(filter).toHaveValue("");
  await expect(page.locator(".connection-table tbody tr")).toHaveCount(1);
  await filter.fill("browser.exe");
  await page.getByLabel("Создать исключение bare", { exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Правило маршрутизации" });
  await expect(dialog.getByLabel("Значения условия 1", { exact: true })).toHaveValue("browser.exe");
  await dialog.getByRole("button", { name: "Сохранить", exact: true }).click();
  await expect.poll(() => page.evaluate(() =>
    (window as any).__sbpTest.view().settings.advanced.rules[0]?.conditions[0],
  )).toMatchObject({ kind: "process_name", values: ["browser.exe"] });
});

test("feedback originates at the pointer, leaves layout in place and respects reduced motion", async ({ page }) => {
  const button = page.getByRole("button", { name: "Настройки", exact: true });
  // Focusing the next button blurs the previous one during the same pointerdown.
  await page.getByRole("button", { name: "Профили", exact: true }).focus();
  const box = (await button.boundingBox())!;
  await page.mouse.move(box.x + 12, box.y + 10);
  await page.mouse.down();
  const response = await page.evaluate(() => {
    const layer = document.querySelector<HTMLElement>(".press-feedback")!;
    const circle = layer.children[0].getBoundingClientRect();
    return { top: layer.offsetTop, left: layer.offsetLeft, width: layer.offsetWidth,
      x: Math.round(circle.x + circle.width / 2), y: Math.round(circle.y + circle.height / 2),
      interactive: getComputedStyle(layer).pointerEvents, animations: layer.children[0].getAnimations().length };
  });
  expect(response).toEqual({ top: Math.round(box.y), left: Math.round(box.x), width: Math.round(box.width),
    x: Math.round(box.x + 12), y: Math.round(box.y + 10), interactive: "none", animations: 2 });
  await page.mouse.up();
  await expect(page.locator(".press-feedback")).toHaveCount(0);
  await expect(button).toHaveAttribute("aria-current","page");
  await page.emulateMedia({ reducedMotion: "reduce" });
  expect(await button.evaluate(el => {
    el.dispatchEvent(new PointerEvent("pointerdown", {isPrimary:true, button:0, bubbles:true}));
    return document.querySelector(".press-feedback span")?.getAnimations().length;
  })).toBe(1);
  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  await expect(page.locator(".press-feedback")).toHaveCount(0);
});

test("Zapret checks offer local repair only for edited files, even when offline", async ({ page }) => {
  const button = (name:string) => page.getByRole("button", { name, exact:true });
  await button("Настройки").click();
  await button("Zapret").click();
  await button("Загрузить").click();
  const panel = page.locator(".zapret-settings");
  const repair = button("Починить");
  await expect(repair).toHaveCount(0);
  await page.evaluate(() => (window as any).__sbpTest.zapretFiles({
    rules_changed: ["Discord.txt", "general-ALT12.txt"], update_error: "zapret_update_failed"
  }));
  await button("Проверить обновления").click();
  await expect(panel).toContainText("Не удалось проверить обновления Zapret");
  await expect(panel).toContainText("Установка приостановлена");
  await expect(panel.getByRole("listitem")).toHaveText(["Discord.txt", "general-ALT12.txt"]);
  await button("Проверить обновления").click();
  await expect(page.getByRole("log").getByText(/Файлы Zapret отличаются/)).toHaveCount(1);
  await repair.click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(panel).toContainText("rules-backup");
  await button("Отмена").click();
  await expect(repair).toBeEnabled();
  await repair.click();
  await button("Вернуть оригиналы").click();
  await expect(repair).toHaveCount(0);
  await expect(panel.getByRole("listitem")).toHaveCount(0);
  await expect(page.getByRole("log")).toContainText("Исходные правила Zapret восстановлены");
  await expect(panel).not.toContainText("Установка приостановлена");
  await expect(panel).toContainText("2.0.0");
});

test("Zapret keeps local rules until a stopped session and explicit update", async ({ page }) => {
  const button = (name:string) => page.getByRole("button", { name, exact:true });
  await button("Настройки").click();
  await button("Zapret").click();
  await button("Загрузить").click();
  await page.getByRole("switch", { name: "Discord", exact: true }).click();
  await button("Запустить Zapret").click();
  await page.evaluate(() => (window as any).__sbpTest.zapretFiles({
    rules_changed: ["Discord.txt"], rules_restart: true, latest: "2.0.1"
  }));
  const panel = page.locator(".zapret-settings");
  const update = button("Обновить до 2.0.1");
  await button("Проверить обновления").click();
  await expect(panel).toContainText("перезапустите Zapret");
  await expect(update).toBeDisabled();
  await expect(button("Починить")).toBeDisabled();
  await button("Остановить Zapret").click();
  await update.click();
  await expect(panel).toContainText("папке прежней версии");
  await button("Отмена").click();
  await expect(panel).toContainText("Discord.txt");
  await expect(button("Запустить Zapret")).toBeEnabled();
  await update.click();
  await button("Установить обновление").click();
  await expect(update).toHaveCount(0);
  await expect(button("Починить")).toHaveCount(0);
  await expect(panel).toContainText("2.0.1");
  await expect(panel).not.toContainText("Discord.txt");
});

test("Zapret appears only after installation, records changes and resets separately", async ({ page }) => {
  const button = (name:string) => page.getByRole("button", { name, exact:true });
  await expect(page.locator(".component-indicators")).toHaveCount(0);
  await button("Настройки").click();
  await button("Zapret").click();
  await button("Загрузить").click();
  await expect(page.locator(".bottom-connection .zapret-indicator")).toBeVisible();
  await expect(button("Восстановить")).toHaveCount(0);
  await expect(page.getByRole("log")).toContainText("Zapret установлен");
  const auto = page.getByRole("switch", {name:"Автообновление Zapret", exact:true});
  await auto.click();
  await button("Отменить изменения настроек").click();
  await expect(auto).toBeChecked();
  await auto.click();
  await button("Сохранить настройки").click();
  await expect(page.getByRole("log")).toContainText("Автообновление Zapret выключено");
  await button("Сбросить раздел").click();
  await expect(auto).toBeChecked();
  await button("Сохранить настройки").click();
  await expect(page.getByRole("log")).toContainText("Автообновление Zapret включено");
  await page.getByRole("switch", { name: "Discord", exact: true }).click();
  await button("Запустить Zapret").click();
  await expect(page.getByRole("log")).toContainText("Zapret запущен, стратегия ALT12");
  await button("Остановить Zapret").click();
  await expect(page.getByRole("log")).toContainText("Zapret остановлен");
  await page.locator(".log-heading .ui-select-trigger").click();
  await page.getByRole("option", {name:"Zapret", exact:true}).click();
  await expect(page.getByRole("log")).not.toContainText("Отключено");
  await expect(page.getByRole("log")).toContainText("Zapret остановлен");
  await expect(page.locator("[title]:visible")).toHaveCount(0);
});

test("selection deletion follows the context and Escape closes one layer at a time", async ({ page }) => {
  const a = page.locator('[data-profile-id="one"] .server-cell');
  const b = page.locator('[data-profile-id="two"] .server-cell');
  const selected = page.locator('.server-entry[aria-selected="true"]');
  await a.click();
  await b.click({ modifiers: ["Control"] });
  await a.click({ button: "right" });
  await expect(page.locator(".context-scope")).toContainText("2 профиля");
  await page.keyboard.press("Escape");
  await expect(page.locator(".profile-context")).toHaveCount(0);
  await expect(selected).toHaveCount(2);
  await page.locator('[data-protocol-id="one"]').click({ button: "right" });
  await page.getByRole("menuitem", { name: "Удалить выбранные" }).click();
  await expect(page.getByRole("dialog", { name: "Удалить 1 профиль?" })).toBeVisible();
  await expect(page.locator(".deletion-list li")).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(selected).toHaveCount(2);
  await page.keyboard.press("Delete");
  await expect(page.getByRole("dialog", { name: "Удалить 2 профиля?" })).toBeVisible();
  await expect(page.locator(".deletion-list li")).toHaveCount(2);
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await expect(selected).toHaveCount(0);
  await page.keyboard.press("Delete");
  await expect(page.locator(".deletion-list")).toHaveCount(0);
  await expect(page.locator(".server-entry")).toHaveCount(3);
});

test("cancelling a column drag restores widths without losing selection or breaking layout on resize", async ({page}) => {
  await page.setViewportSize({width:1080,height:670});
  const row = page.locator(".server-entry").first();
  const grip = page.locator(".table-wrap th .column-grip").first();
  const width = async () => (await row.locator("td").first().boundingBox())!.width;
  await row.locator(".server-cell").click();
  const initial = await width();
  for(const action of ["cancel","return","resize"]) {
    const bounds = (await grip.boundingBox())!;
    const x = bounds.x + bounds.width/2, y = bounds.y + 8;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x+72, y, {steps:4});
    expect(await width()).toBeCloseTo(initial+72, 0);
    if(action === "cancel") await page.keyboard.press("Escape");
    else if(action === "return") {
      await page.mouse.move(x, y, {steps: 3});
      await page.mouse.up();
      await expect.poll(() => grip.evaluate(node => (node.closest("th") as HTMLElement).style.width)).toBe("");
    } else await page.setViewportSize({width:740,height:610});
    await expect(grip).not.toHaveAttribute("data-drag","true");
    if (action !== "return") await page.mouse.up();
    await expect(row).toHaveAttribute("aria-selected","true");
    expect(await page.locator(".table-wrap").evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
    await page.setViewportSize({width:1080,height:670});
    await expect.poll(width).toBeCloseTo(initial,0);
  }
});

test("column resizing stays aligned, survives reload and resets independently", async ({ page }) => {
  await page.setViewportSize({ width: 1220, height: 740 });
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const profiles = ".profiles-page th";
  const logs = ".journal-rows header > span";
  const connections = ".connection-table th";
  const width = async (selector: string) => (await page.locator(selector).first().boundingBox())!.width;
  const drag = async (selector: string) => {
    const handle = page.locator(selector).first().locator(".column-grip");
    const grip = (await handle.boundingBox())!;
    const original = await width(selector);
    const x = grip.x + grip.width / 2, y = grip.y + grip.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 36, y, { steps: 4 });
    await page.mouse.up();
    expect(await width(selector)).toBeCloseTo(original + 36, 0);
    return original;
  };
  await expect(page.locator(".server-entry").first()).toBeVisible();
  const base = await drag(profiles);
  await expect(page.locator(profiles).first()).toHaveAttribute("aria-sort", "none");
  expect(await width(".server-entry > td")).toBeCloseTo(base + 36, 0);
  const time = await drag(logs);
  expect(await width(".journal-service time")).toBeCloseTo(time + 36, 0);
  await button("Соединения").click();
  const flow = await drag(connections);
  await button("Логи").click();
  expect(await width(logs)).toBeCloseTo(time + 36, 0);
  await page.reload();
  await expect(page.locator(".server-entry").first()).toBeVisible();
  expect(await width(profiles)).toBeCloseTo(base + 36, 0);
  await setRegularViewport(page, 420, 650);
  await expect(page.locator(".profiles-page .column-grip:visible")).toHaveCount(1);
  await page.setViewportSize({ width: 1220, height: 740 });
  await expect.poll(() => width(profiles)).toBeCloseTo(base + 36, 0);
  await page.locator(profiles).first().locator(".column-grip").dblclick();
  expect(await width(profiles)).toBeCloseTo(base, 0);
  expect(await width(logs)).toBeCloseTo(time + 36, 0);
  await button("Соединения").click();
  expect(await width(connections)).toBeCloseTo(flow + 36, 0);
  const handle = page.locator(connections).first().locator(".column-grip");
  await handle.press("ArrowLeft");
  expect(await width(connections)).toBeCloseTo(flow + 28, 0);
  await handle.press("Home");
  expect(await width(connections)).toBeCloseTo(flow, 0);
});

test("automatic compact layout follows the viewport without resizing or switching the session", async ({ page }) => {
  await mockLayoutWindow(page);
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const resize = (width: number) => page.setViewportSize({ width, height: 680 });
  const home = page.locator(".compact-home");
  const saved = () => page.evaluate(() => localStorage.getItem("sbp.desktop.layout"));
  const original = await saved();
  await button("Подключить").click();
  await expect(button("Отключить")).toBeVisible();
  await resize(701);
  await expect(home).toHaveCount(0);
  for (const w of [700, 599, 420, 360]) {
    await resize(w);
    await expect(home).toBeVisible();
    await expect(button("Отключить")).toBeVisible();
    await expect(button("Профили")).toHaveAttribute("aria-expanded", "false");
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(w);
  }
  await button("Журнал").click();
  await button("Соединения").click();
  await resize(701);
  await expect(button("Компактный вид")).toBeVisible();
  await expect(page.locator(".profiles-page")).toBeVisible();
  await expect(page.locator(".connection-log.connections-mode")).toBeVisible();
  await expect(button("Отключить")).toBeVisible();
  expect(await saved()).toBe(original);
  expect(await page.evaluate(() => (window as any).__sbpTest.frames)).toEqual([]);
  expect(await page.evaluate(() => (window as any).__sbpTest.connections)).toEqual(["one"]);
});

test("automatic compact mode preserves a draft, services tab, search and selection", async ({ page }) => {
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const resize = (width: number) => page.setViewportSize({ width, height: 700 });
  const field = page.getByLabel("Порт локального прокси", { exact: true });
  await button("Настройки").click();
  await field.fill("11083");
  await resize(420);
  await expect(button("Обычный вид")).toBeVisible();
  await expect(field).toHaveValue("11083");
  await resize(900);
  await expect(button("Компактный вид")).toBeVisible();
  await expect(field).toHaveValue("11083");
  await button("Zapret").click();
  await resize(500);
  await expect(button("Сервисы")).toHaveAttribute("aria-current", "page");
  await expect(button("Zapret")).toHaveAttribute("aria-current", "page");
  await resize(900);
  await expect(button("Настройки")).toHaveAttribute("aria-current", "page");
  await expect(button("Zapret")).toHaveAttribute("aria-current", "page");
  await button("Основные").click();
  await expect(field).toHaveValue("11083");
  await button("Профили").click();
  const search = page.getByRole("searchbox", { name: "Поиск профилей" });
  await search.fill("sofia");
  const row = page.locator('[data-profile-id="one"]');
  await row.locator(".server-cell").click();
  for (const w of [440, 900]) {
    await resize(w);
    await expect(button(w === 440 ? "Обычный вид" : "Компактный вид")).toBeVisible();
    await expect(search).toBeVisible();
    await expect(search).toHaveValue("sofia");
    await expect(row).toHaveAttribute("aria-selected", "true");
  }
});

test("manual compact layout releases on widening and next resize follows the viewport", async ({ page }) => {
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const resize = (width: number) => page.setViewportSize({ width, height: 690 });
  const home = page.locator(".compact-home");
  await page.evaluate(() => localStorage.setItem("sbp.desktop.layout", "regular"));
  await resize(450);
  await page.reload();
  await expect(home).toBeVisible();
  await mockLayoutWindow(page);
  await button("Обычный вид").click();
  await resize(500);
  await expect(page.locator(".profiles-page")).toBeVisible();
  await expect(button("Компактный вид")).toBeVisible();
  await resize(900);
  await page.waitForFunction(() => window.innerWidth === 900);
  await resize(600);
  await expect(home).toBeVisible();
  await resize(900);
  await expect(button("Компактный вид")).toBeVisible();
  expect(await page.evaluate(() => (window as any).__sbpTest.frames)).toEqual([]);
  expect(await page.evaluate(() => localStorage.getItem("sbp.desktop.layout"))).toBe("regular");
  await button("Компактный вид").click();
  await expect(button("Обычный вид")).toBeEnabled();
  await resize(420);
  await expect(home).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem("sbp.desktop.layout"))).toBe("compact");
  await resize(960);
  await expect(home).toHaveCount(0);
  await expect(button("Компактный вид")).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem("sbp.desktop.layout"))).toBe("regular");
  for (const width of [700, 701, 420, 1200, 660, 760]) {
    await resize(width);
    await expect(button(width <= 700 ? "Обычный вид" : "Компактный вид")).toBeVisible();
  }
  expect(await page.evaluate(() => (window as any).__sbpTest.frames)).toHaveLength(2);
  await page.reload();
  await expect(home).toHaveCount(0);
  await expect(button("Компактный вид")).toBeVisible();
});

test("editing a server preserves its selection, and modified double clicks only select rows", async ({ page }) => {
  const first = page.locator('[data-profile-id="one"]');
  const second = page.locator('[data-profile-id="two"]');
  await page.locator('[data-protocol-id="two"]').dblclick();
  await expect(page.locator("#connection-protocol")).toHaveValue("two");
  await first.locator(".server-title").dblclick();
  const editor = page.getByRole("dialog", { name: "Изменить VLESS", exact: true });
  await editor.getByRole("button", { name: "Закрыть редактор" }).click();
  await expect(first).toHaveAttribute("aria-selected", "true");
  await expect(second).toHaveAttribute("aria-selected", "false");
  await second.locator(".server-cell").dblclick({ modifiers: ["Shift"] });
  await expect(second).toHaveAttribute("aria-selected", "true");
  await expect(first).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.locator("#connection-protocol")).toHaveValue("two");
  expect(await page.evaluate(() => (window as any).__sbpTest.connections)).toEqual([]);
});

test("clearing a protocol filter keeps the original Shift selection target on a multi-protocol server", async ({ page }) => {
  await page.evaluate(() => {
    const fixture = (window as any).__sbpTest;
    const base = fixture.view().profiles[1];
    fixture.add({ ...base, id: "x", name: "Alternate", protocol: "vless", transport: "xhttp", port: 446 });
  });
  const search = page.getByRole("searchbox", { name: "Поиск профилей" });
  await expect(page.locator('[data-profile-id="x"]')).toBeVisible({ timeout: 10000 });
  await search.fill("amneziawg");
  await page.locator('[data-profile-id="two"] .server-cell').click();
  await search.fill("");
  await expect(page.locator('[data-profile-id="x"]')).toHaveAttribute("aria-selected", "true");
  await page.locator('[data-profile-id="three"] .server-cell').click({ modifiers: ["Shift"] });
  await page.keyboard.press("Delete");
  const dialog = page.getByRole("dialog", { name: "Удалить 2 профиля?" });
  await expect(dialog.locator(".deletion-list li")).toHaveText(["Amsterdam · резерв", "Telemost"]);
  await page.keyboard.press("Escape");
  await expect(page.locator("#connection-protocol")).toHaveValue("one");
});

test("choosing a server in Settings preserves the hidden profile search and row selection", async ({ page }) => {
  const search = page.getByRole("searchbox", { name: "Поиск профилей" });
  await search.fill("Sofia");
  await page.locator('[data-profile-id="one"] .server-cell').click();
  await page.getByRole("button", { name: "Настройки", exact: true }).click();
  await page.getByRole("combobox", { name: "Сервер", exact: true }).click();
  await page.getByRole("option", { name: "nl.example.test", exact: true }).click();
  await expect(page.locator("#connection-protocol")).toHaveValue("two");
  await page.getByRole("button", { name: "Профили", exact: true }).click();
  await expect(search).toHaveValue("Sofia");
  await expect(page.locator('[data-profile-id="one"]')).toHaveAttribute("aria-selected", "true");
  await expect(page.locator("#connection-protocol")).toHaveValue("two");
  expect(await page.evaluate(() => (window as any).__sbpTest.connections)).toEqual([]);
});

test("profile selection respects the sticky header, editor gutter and controls", async ({ page }) => {
  const list = page.locator("#server-list-scroll");
  const rows = list.locator(".server-entry");
  const selected = rows.and(page.locator('[aria-selected="true"]'));
  const box = page.locator(".selection-marquee");
  const first = rows.first().locator(".server-cell");
  const last = (await rows.last().locator(".server-cell").boundingBox())!;
  const end = { x: last.x + 12, y: last.y + last.height / 2 };
  for (const selector of ["th.protocols-column", ".subscription-row", ".protocol-block", "td.actions-cell"]) {
    const b = (await list.locator(selector).first().boundingBox())!;
    await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
    await page.mouse.down();
    await page.mouse.move(end.x, end.y, { steps: 4 });
    await expect(box).toHaveCount(0);
    await page.mouse.up();
    await expect(selected).toHaveCount(0);
  }
  for (const selector of [".protocol-block", ".actions-cell button"]) {
    const b = (await rows.last().locator(selector).first().boundingBox())!;
    await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
    await page.mouse.down();
    await page.mouse.move(end.x, end.y, { steps: 4 });
    await page.mouse.up();
    await expect(selected).toHaveCount(0);
    await expect(page.getByRole("dialog")).toHaveCount(0);
  }
  await first.click();
  const gutter = (await rows.last().locator(".actions-cell").boundingBox())!;
  await page.mouse.click(gutter.x + 1, gutter.y + 1);
  await expect(rows.first()).toHaveAttribute("aria-selected", "true");
  await expect(selected).toHaveCount(1);

  const header = (await list.locator("thead").boundingBox())!;
  const actions = (await list.locator("th.actions-cell").boundingBox())!;
  await page.mouse.move(end.x, end.y);
  await page.mouse.down();
  await page.mouse.move(header.x + header.width - 1, header.y - 20, { steps: 5 });
  await expect(selected).toHaveCount(3);
  const rect = (await box.boundingBox())!;
  expect(rect.y).toBeGreaterThanOrEqual(header.y + header.height - 1);
  expect(rect.x + rect.width).toBeLessThanOrEqual(actions.x + 1);
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await expect(box).toHaveCount(0);
  await expect(selected).toHaveCount(0);
  await first.click();
  await expect(selected).toHaveCount(1);
});

test("profile selection keeps its original rows when dragged beyond the scrolling list", async ({ page }) => {
  await page.setViewportSize({ width: 1080, height: 620 });
  await page.evaluate(() => {
    const library = (window as any).__sbpTest;
    const template = library.view().profiles[0];
    for (let i = 0; i < 24; i++) library.add({
      ...template, id: `drag-${i}`, server: `drag-${i}.example.test`,
    });
  });
  const list = page.locator("#server-list-scroll");
  const rows = list.locator(".server-entry");
  await expect(rows).toHaveCount(27, { timeout: 10000 });
  const viewport = (await list.boundingBox())!;
  const first = (await rows.first().boundingBox())!;
  await page.mouse.move(first.x + 40, first.y + first.height / 2);
  await page.mouse.down();
  await page.mouse.move(first.x + 110, viewport.y + viewport.height + 16, { steps: 6 });
  await expect.poll(() => list.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight), { timeout: 10000 })
    .toBeLessThanOrEqual(1);
  const rect = (await page.locator(".selection-marquee").boundingBox())!;
  expect(rect.y + rect.height).toBeLessThanOrEqual(viewport.y + viewport.height + 1);
  await page.mouse.up();
  await expect(rows.first()).toHaveAttribute("aria-selected", "true");
  await expect(list.locator('.server-entry[aria-selected="true"]')).toHaveCount(27);
  await expect(page.locator(".selection-marquee")).toHaveCount(0);
  await expect(page.locator("#connection-protocol")).toHaveValue("one");
});

test("profile keyboard navigation extends and shrinks a range across groups without activating a profile", async ({ page }) => {
  const rows = page.locator(".server-entry");
  const selected = page.locator('.server-entry[aria-selected="true"]');
  await rows.first().focus();
  await page.keyboard.press("Shift+ArrowDown");
  await expect(selected).toHaveCount(2);
  await page.keyboard.press("Shift+End");
  await expect(selected).toHaveCount(3);
  await page.keyboard.press("Shift+ArrowUp");
  await expect(selected).toHaveCount(2);
  await page.keyboard.press("Control+ArrowDown");
  await expect(rows.last()).toBeFocused();
  await expect(selected).toHaveCount(2);
  await page.keyboard.press("Control+Space");
  await expect(selected).toHaveCount(3);
  await page.keyboard.press("ArrowUp");
  await expect(selected).toHaveCount(1);
  await expect(rows.nth(1)).toHaveAttribute("aria-selected", "true");
  await expect(page.locator("#connection-protocol")).toHaveValue("one");
  await page.keyboard.press("Escape");
  await expect(selected).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).__sbpTest.connections)).toEqual([]);
});

test("compact sheet follows a change of direction, including at the end of its travel", async ({ page }) => {
  await page.setViewportSize({ width: 420, height: 720 });
  const strip = page.locator(".profile-strip");
  const sheet = page.locator(".profile-sheet");
  const settled = async (open: boolean) => {
    await expect(strip).toHaveAttribute("aria-expanded", String(open));
    await expect(sheet).not.toHaveAttribute("data-sliding", "true");
    await expect(page.locator("#profile-drawer")).toBeVisible({ visible: open });
  };
  const grab = async () => {
    await page.mouse.move(210, (await strip.boundingBox())!.y + 8);
    await page.mouse.down();
  };
  await settled(false);
  await grab();
  await page.mouse.move(210, 200);
  await page.mouse.move(210, 370);
  await page.mouse.up();
  await settled(false);
  await strip.press("Space");
  await settled(true);
  await grab();
  await page.mouse.move(210, 560);
  await page.mouse.move(210, 390);
  await page.mouse.up();
  await settled(true);

  await grab();
  await page.mouse.move(210, 10);
  const top = (await strip.boundingBox())!.y;
  await page.mouse.move(210, 110);
  expect((await strip.boundingBox())!.y).toBeCloseTo(top + 100, 0);
  await page.mouse.up();
  await settled(false);

  await strip.focus();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await settled(false);
  await expect(strip).toBeFocused();
});

test("compact journal uses the room between tabs and actions for the follow label", async ({ page }) => {
  await mockLayoutWindow(page);
  const resize = (width: number) => page.setViewportSize({ width, height: 640 });
  await resize(390);
  await page.getByRole("button", { name: "Журнал", exact: true }).click();
  const heading = page.locator(".connection-log .log-heading");
  const label = heading.getByText("Автопрокрутка", { exact: true });
  for (const width of [390, 360, 500, 700]) {
    await resize(width);
    if (width >= 390) await expect(label).toBeVisible();
    const layout = await heading.evaluate(node => {
      const bounds = node.getBoundingClientRect();
      const items = Array.from(node.querySelectorAll(".dock-tab, .follow-log, :scope > .icon-button"));
      const rects = items.map(el => el.getBoundingClientRect());
      return {
        fits: rects.every(r => r.left >= bounds.left && r.right <= bounds.right),
        sameRow: rects.every(r => Math.abs(r.y + r.height / 2 - rects[0].y - rects[0].height / 2) <= 1),
        nonOverlapping: rects.every((r, i) => !i || r.left >= rects[i-1].right),
      };
    });
    expect(layout).toEqual({ fits: true, sameRow: true, nonOverlapping: true });
  }
  const follow = page.getByLabel("Автопрокрутка логов");
  await expect(follow).toBeChecked();
  await label.click();
  await expect(follow).toBeChecked();
  await follow.click();
  await expect(follow).not.toBeChecked();
  await follow.press("Space");
  await expect(follow).toBeChecked();
});

test("subscription preview aligns compound conditions and translates process exclusions", async ({ page }) => {
  await page.evaluate(() => (window as any).__sbpTest.subscription({
    id: "rules", name: "Работа", active: true, kind: "external", refreshed_at: 1700000000,
    routing: [
      { kind: "geoip", value: "us", action: "direct" },
      { kind: "", value: "", action: "proxy", conditions: [
        { kind: "domain_suffix", values: ["extremelylong".repeat(7) + ".example.org"] },
        { kind: "process_name", values: ["Browser.exe"], negate: true },
        { kind: "port", values: ["443"] },
      ] },
    ],
  }));
  await page.getByRole("button", { name: "Параметры Работа", exact: true }).click();
  await page.getByText("Просмотреть правила", { exact: true }).click();
  const preview = page.locator(".subscription-routing");
  await expect(preview).toContainText("Приложение по имени");
  await expect(preview).toContainText("кроме Browser.exe");
  await expect(preview).not.toContainText("process_name");
  for (const width of [1030, 701, 510, 360]) {
    await setRegularViewport(page, width, 640);
    await expect(preview).toBeVisible();
    const cells = preview.locator(".subscription-value");
    const left = await cells.evaluateAll(nodes => nodes.map(n => n.getBoundingClientRect().left));
    expect(left).toHaveLength(4);
    expect(Math.max(...left) - Math.min(...left)).toBeLessThan(1);
    expect(await preview.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  }
});

test("settings switches and dropdowns only activate inside the control", async ({ page }) => {
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await button("Настройки").click();
  const toggle = page.getByRole("switch", { name: "Локальный прокси вручную" });
  const row = page.locator(".setting-row").filter({ has: toggle });
  const initial = await toggle.isChecked();
  const clickBlank = async () => {
    const box = (await row.boundingBox())!;
    const knob = (await toggle.boundingBox())!;
    await page.mouse.click(knob.x + knob.width + 12, box.y + box.height / 2);
  };
  await row.locator(".setting-label > span").first().click();
  await expect(toggle).toBeChecked({ checked: initial });
  await clickBlank();
  await expect(toggle).toBeChecked({ checked: initial });
  await expect(button("Сохранить настройки")).toBeDisabled();
  await toggle.click();
  await expect(toggle).toBeChecked({ checked: !initial });
  await row.locator(".setting-label > span").first().click();
  await expect(toggle).toBeChecked({ checked: !initial });
  await toggle.press("Space");
  await expect(toggle).toBeChecked({ checked: initial });
  const theme = page.getByRole("combobox", { name: "Тема", exact: true });
  await page.locator(".setting-row").filter({ has: theme }).locator(".setting-label > span").first().click();
  await expect(theme).toHaveAttribute("aria-expanded", "false");
  await theme.click();
  await expect(theme).toHaveAttribute("aria-expanded", "true");
  await page.keyboard.press("Escape");
  for (const section of ["Основные", "Прокси", "TUN", "Движки", "Маршрутизация", "Zapret", "DNS", "Обновления"]) {
    await button(section).click();
    await expect(page.locator("label .ui-switch, label .ui-select-trigger")).toHaveCount(0);
    for (const input of await page.locator(".settings-page .ui-switch").all())
      await expect(input).toHaveAccessibleName(/\S/);
  }
});

test("passive captions and gaps do not activate profiles, lists or chain members", async ({ page }) => {
  const server = page.getByRole("combobox", { name: "Сервер", exact: true });
  await page.locator(".connection-picker .picker-caption").first().click();
  await expect(server).toHaveAttribute("aria-expanded", "false");
  const heading = page.locator(".subscription-band .section-heading").first();
  const group = heading.locator(".tree-toggle");
  const bounds = (await heading.boundingBox())!;
  const toggle = (await group.boundingBox())!;
  expect(toggle.x + toggle.width).toBeLessThan(bounds.x + bounds.width - 10);
  await page.mouse.click(bounds.x + bounds.width - 5, bounds.y + bounds.height / 2);
  await expect(group).toHaveAttribute("aria-expanded", "true");
  await page.locator(".configuration-menu summary").click();
  await page.locator(".configuration-options").getByRole("button", {name: "Цепочка прокси"}).click();
  const item = page.locator(".member-option").first();
  const checkbox = item.getByRole("checkbox");
  await expect(checkbox).toHaveAccessibleName(/\S/);
  await item.locator("span").first().click();
  await expect(checkbox).not.toBeChecked();
  await checkbox.click();
  await expect(checkbox).toBeChecked();
  await checkbox.press("Space");
  await expect(checkbox).not.toBeChecked();
});

test("search field icons keep focus and do not close settings search", async ({page}) => {
  await page.locator(".toolbar .search svg").first().click();
  await expect(page.locator("#profile-search")).toBeFocused();
  await page.getByRole("button", { name: "Настройки", exact: true }).click();
  await page.getByRole("button", { name: "Найти настройку", exact: true }).click();
  const search = page.getByRole("combobox", { name: "Поиск по настройкам" });
  await search.fill("порт");
  await page.locator(".settings-find-bar > svg").click();
  await expect(search).toBeFocused();
  await expect(search).toHaveValue("порт");
  await page.getByRole("button", {name: "Закрыть поиск"}).click();
  await expect(search).toBeHidden();
});

test("Zapret removal is confirmed, can be cancelled and permits a fresh install", async ({page}) => {
  const button = (name:string) => page.getByRole("button", {name, exact:true});
  await button("Настройки").click();
  await button("Zapret").click();
  const remove = button("Удалить Zapret");
  await expect(remove).toHaveCount(0);
  await button("Загрузить").click();
  await remove.click();
  const confirmation = page.getByRole("group", {name: "Удаление Zapret"});
  await expect(confirmation).toContainText("резервной копии");
  await expect(button("Отмена")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(confirmation).toBeHidden();
  await expect(remove).toBeFocused();
  await remove.click();
  await button("Удалить").click();
  await expect(button("Загрузить")).toBeEnabled();
  await expect(remove).toHaveCount(0);
  await expect(page.getByRole("log")).toContainText("Zapret удалён");
  await expect(page.locator(".zapret-indicator")).toHaveCount(0);
  await button("Загрузить").click();
  await expect(remove).toBeEnabled();
});

test("Zapret removal in compact mode stops only an owned session", async ({page}) => {
  const button = (name:string) => page.getByRole("button", {name, exact:true});
  await button("Настройки").click();
  await button("Zapret").click();
  await button("Загрузить").click();
  await page.getByRole("switch", { name: "Discord", exact: true }).click();
  await button("Запустить Zapret").click();
  await expect(button("Остановить Zapret")).toBeEnabled();
  await page.setViewportSize({width:700,height:620});
  await expect(button("Сервисы")).toHaveAttribute("aria-current", "page");
  const rail = page.locator(".zapret-settings .zapret-options").first();
  await expect.poll(async () => (await rail.boundingBox())!.x).toBeLessThan(245);
  await page.setViewportSize({width:360,height:620});
  await button("Удалить Zapret").click();
  const stop = button("Остановить и удалить");
  await expect(stop).toBeEnabled();
  const box = (await stop.boundingBox())!;
  expect(box.x + box.width).toBeLessThanOrEqual(360);
  await stop.click();
  await expect(button("Загрузить")).toBeEnabled();
  await button("Загрузить").click();
  await button("Удалить Zapret").click();
  await page.evaluate(() => (window as any).__sbpTest.zapretFiles({running:true,owned:false}));
  await button("Удалить").click();
  await expect(button("Удалить Zapret")).toBeDisabled();
  await expect(page.locator(".zapret-settings")).toContainText("которая его запустила");
  await expect(button("Загрузить")).toHaveCount(0);
});

async function observeChecks(page: Page) {
  await page.evaluate(() => {
    const api = (window as any).__TAURI_INTERNALS__;
    const invoke = api.invoke;
    const model = (window as any).__sbpTest;
    model.checks = [];
    api.invoke = async (command: string, args: any) => {
      if (command === "cancel_profile_tests") {
        model.resume?.();
        return;
      }
      if (command !== "test_profile") return invoke(command, args);
      model.checks.push(args);
      if (model.hold && args.background) {
        await new Promise(resolve => { model.resume = resolve; });
        model.hold = false;
      }
      if (args.id === "two" && model.expired) throw "subscription_expired";
      const result = await invoke(command, args);
      if (args.id === "bitrix") return { ...result, ok: false, latency_ms: null, error: "bitrix_call_inactive" };
      return args.id === "three" ? { ...result, latency_ms: 2298 } : result;
    };
  });
  return () => page.evaluate(() => (window as any).__sbpTest.checks as {id: string; kind: string; background?: boolean}[]);
}

test("check all ignores search and selection, keeps the session and survives an expired item", async ({ page }) => {
  const checks = await observeChecks(page);
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await button("Подключить").click();
  await expect(button("Отключить")).toBeVisible();
  await page.evaluate(() => { (window as any).__sbpTest.expired = true; });
  await page.getByRole("searchbox", {name: "Поиск профилей"}).fill("Sofia");
  await page.locator('[data-profile-id="one"] .server-cell').click();
  await button("Действия").click();
  await page.getByRole("menuitem", {name: "Проверить все подключения"}).click();
  await expect.poll(checks).toEqual(["one","two","three"].map(id => ({id,kind:"delay"})));
  await expect(page.getByRole("log")).toContainText("пропущено 1");
  await expect(page.locator('[data-profile-id="one"]')).toHaveAttribute("aria-selected","true");
  await expect(page.locator('[data-profile-id="one"]')).toContainText("20 мс");
  await page.getByRole("searchbox", {name:"Поиск профилей"}).clear();
  await expect(page.locator('[data-profile-id="three"]')).toContainText("2298 мс");
  await expect(button("Отключить")).toBeVisible();
  expect(await page.evaluate(() => (window as any).__sbpTest.connections)).toEqual(["one"]);
});

test("automatic HTTPS uses only the saved interval, stops on disable and cannot overlap itself", async ({page}) => {
  await page.clock.install();
  const checks = await observeChecks(page);
  const button = (name:string) => page.getByRole("button", { name, exact:true });
  const interval = page.getByRole("combobox",{name:"Автопроверка профилей",exact:true});
  await button("Настройки").click();
  await expect(interval).toContainText("Выключена");
  await interval.click();
  await page.getByRole("option",{name:"Каждые 5 минут",exact:true}).click();
  await page.clock.fastForward(2500);
  expect(await checks()).toHaveLength(0);
  await button("Сохранить настройки").click();
  await expect(button("Сохранить настройки")).toBeDisabled();
  await page.clock.fastForward(2500);
  const batch = ["one","two","three"].map(id => ({id,kind:"delay",background:true}));
  await expect.poll(checks).toEqual(batch);
  await page.clock.fastForward(280000);
  expect(await checks()).toHaveLength(3);
  await page.evaluate(() => { (window as any).__sbpTest.hold = true; });
  await page.clock.fastForward(25000);
  await expect.poll(checks).toHaveLength(4);
  await page.clock.fastForward(600000);
  expect(await checks()).toHaveLength(4);
  await interval.click();
  await page.getByRole("option",{name:"Выключена",exact:true}).click();
  await button("Сохранить настройки").click();
  await page.waitForFunction(() => (window as any).__sbpTest.hold === false);
  await page.clock.fastForward(600000);
  expect(await checks()).toHaveLength(4);
  expect(await page.evaluate(() => (window as any).__sbpTest.connections)).toEqual([]);
});

test("protocol HTTPS readings show the failing call and slow protocol without changing the selection", async ({page}) => {
  await page.setViewportSize({width:1220,height:740});
  await observeChecks(page);
  const button = (name:string) => page.getByRole("button",{name,exact:true});
  await page.evaluate(() => {
    const model = (window as any).__sbpTest;
    const telemost = model.view().profiles[2];
    model.add({...telemost, id:"bitrix", name:"Bitrix", protocol:"bypass-bitrix"});
  });
  await expect(page.locator('[data-protocol-id="bitrix"]')).toBeVisible({timeout:8000});
  await button("Действия").click();
  await page.getByRole("menuitem",{name:"Проверить все подключения"}).click();
  await expect(page.locator('[data-protocol-id="bitrix"]')).toHaveAttribute("data-https","failed");
  await expect(page.locator('[data-protocol-id="three"]')).toHaveAttribute("data-https","slow");
  const results = "Результаты HTTPS для telemost.example.test";
  const summary = page.getByRole("dialog",{name:results});
  const inspect = async () => {
    await button(results).click();
    await expect(summary).toContainText("2298 мс");
    await expect(summary).toContainText("Битрикс не видит активного звонка");
    const bounds = (await summary.boundingBox())!;
    expect(bounds.x).toBeGreaterThanOrEqual(0);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(page.viewportSize()!.width);
    await page.keyboard.press("Escape");
    await expect(summary).toHaveCount(0);
    await expect(page.locator('.server-entry[aria-selected="true"]')).toHaveCount(0);
  };
  await inspect();
  await page.setViewportSize({width:360,height:640});
  await button("Профили").click();
  await inspect();
  expect(await page.evaluate(() => (window as any).__sbpTest.connections)).toEqual([]);
});

test("manual checks preempt a background sweep and the stop button skips remaining profiles", async ({page}) => {
  await page.clock.install();
  const checks = await observeChecks(page);
  const button = (name:string) => page.getByRole("button", {name,exact:true});
  await button("Настройки").click();
  await page.getByRole("combobox",{name:"Автопроверка профилей"}).click();
  await page.getByRole("option",{name:"Каждые 15 минут"}).click();
  await page.evaluate(() => { (window as any).__sbpTest.hold = true; });
  await button("Сохранить настройки").click();
  await button("Профили").click();
  await page.clock.fastForward(2500);
  const stop = button("Остановить проверки");
  await expect(stop).toBeVisible();
  await page.locator('[data-protocol-id="two"]').click({button:"right"});
  await page.getByRole("menuitem",{name:"Реальная задержка"}).click();
  await expect.poll(checks).toEqual([{id:"one",kind:"delay",background:true},{id:"two",kind:"delay"}]);
  await expect(page.locator('[data-profile-id="two"]')).toContainText("42 мс");
  await page.evaluate(() => { (window as any).__sbpTest.hold = true; });
  await page.clock.fastForward(905000);
  await expect(stop).toBeVisible();
  await stop.click();
  await expect(stop).toHaveCount(0);
  expect(await checks()).toHaveLength(3);
  await expect(page.locator('[data-profile-id="one"]')).not.toContainText("42 мс");
});

test("protocol HTTPS readings cannot follow an id when its endpoint changes", async ({ page }) => {
  const button = (name:string) => page.getByRole("button",{name,exact:true});
  await button("Действия").click();
  await page.getByRole("menuitem", {name:"Проверить все подключения"}).click();
  const row = page.locator('[data-profile-id="one"]');
  await expect(row).toContainText("42 мс");
  await page.evaluate(() => {
    const api = (window as any).__TAURI_INTERNALS__;
    const invoke = api.invoke;
    api.invoke = async (command: string, args: any) => {
      const result = await invoke(command, args);
      if (command === "library") result.profiles[0].server = "replaced.example.test";
      return result;
    };
  });
  await expect(row).toContainText("replaced.example.test",{timeout:8000});
  await expect(row).not.toContainText("42 мс");
  await expect(page.locator('[data-profile-id="two"]')).toContainText("42 мс");
});
