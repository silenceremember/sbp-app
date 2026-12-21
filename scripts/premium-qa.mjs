// Exercise the real dialogs without using a subscription or a live account.
import { chromium, expect } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import { createServer } from "vite";
import assert from "node:assert/strict";

const output = "artifacts/premium-qa";
await mkdir(output, { recursive: true });
process.env.VITE_SBP_DEMO = "0";
const server = await createServer({
  server: { host: "127.0.0.1", port: 0, strictPort: false, hmr: false, watch: null },
  plugins: [{
    name: "test-premium-bridge",
    enforce: "pre",
    transform(source, id) {
      if (!id.replaceAll("\\", "/").endsWith("/src/main.tsx")) return;
      return `
        import { mockIPC, mockWindows } from "@tauri-apps/api/mocks";
        import { demo } from "./demo";
        window.isTauri = true;
        window.actions = [];
        window.clipboardReads = 0;
        window.libraryReads = 0;
        window.screenScans = [];
        window.countrySweeps = [];
        window.externalFormats = [];
        // Never read or write the host clipboard, including on accidental Web API fallback.
        Object.defineProperty(navigator, "clipboard", { value: new Proxy({}, {
          get() { window.clipboardTouched = true; throw Error("Unexpected clipboard API"); },
        }) });
        const qrFrame = index => {
          const canvas = document.createElement("canvas");
          canvas.width = canvas.height = 444;
          const ctx = canvas.getContext("2d");
          ctx.fillStyle = "white";
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          ctx.fillStyle = "black";
          // Synthetic PNGs for sizing and frame navigation. No subscription data.
          for (let y = 4; y < 107; y++) for (let x = 4; x < 107; x++) {
            if (Math.sin(x * 13 + y * 137 + x * y + index) > 0) ctx.fillRect(x * 4, y * 4, 4, 4);
          }
          return canvas.toDataURL();
        };
        const validKey = key => key === "vpn://qa-native" || key === "vpn://qa-native" + "A".repeat(850);
        mockWindows("main");
        const profile = { id: "qa-device", server: "de.example.invalid", port: 443 };
        const empty = { saved: false, native: false, countries: [], devices: [] };
        const countries = (sessionStorage.getItem("qa-account") === "dual" || /Android/.test(navigator.userAgent)) ? [
          { code: "GL", name: "Greenland", protocols: ["vless"] },
          { code: "nl", name: "Netherlands", protocols: ["awg", "vless"] },
        ] : [
          { code: "de", name: "Германия", protocols: ["awg", "OpenVPN"] },
          { code: "nl", name: "Нидерланды", protocols: ["AWG"] },
          { code: "fr", name: "Франция", protocols: ["OpenVPN"] },
          { code: "bg", name: "Болгария", protocols: [] },
          { code: "us", name: "Соединённые Штаты Америки", protocols: ["awg"] },
          { code: "ca", name: "Канада", protocols: ["awg"] },
          { code: "fi", name: "Финляндия", protocols: ["awg"] },
          ...Array.from({ length: 50 }, (_, index) => ({
            code: "region" + index, name: "Тестовая страна " + index, protocols: ["awg"],
          })),
          { code: "jp", name: "Japan", protocols: ["awg"] },
        ];
        const devices = [
          { id: "local-opaque", name: "Ноутбук", location: "Германия", last_seen: "", current: true },
          { id: "remote-opaque", name: "Планшет", location: "Нидерланды", last_seen: "2026-03-16T13:50:00Z", current: false },
          { id: "old-opaque", name: "9ed31d8a-5e3a-4840-9e45-f4845d3f00f7", location: "Болгария", last_seen: "", current: false },
          { id: "file-opaque", name: "Файл AmneziaWG", file: true, location: "Japan", current: false, last_seen: "" },
        ];
        const fixture = (cache_id = "qa-account-a") => ({
          cache_id, saved: true, native: true, countries, devices,
          active: devices.length, limit: 7, expires: "2027-01-30",
        });
        const restore = sessionStorage.getItem("qa-account");
        let account = restore ? fixture(restore) : empty;
        const libraryView = async () => {
          const library = await demo.call("library");
          const installed = library.profiles.find(p => p.id === account.profile_id);
          if (installed && account.protocol === "vless") {
            Object.assign(installed, { protocol: "vless", engine: "xray", tls: "reality", transport: "tcp" });
          }
          return library;
        };
        mockIPC(async (command, args) => {
          if (command === "premium_share") {
            if (!account.saved || Object.keys(args ?? {}).length !== 1 || !["copy", "qr", "file"].includes(args?.format)) {
              window.invalidShare = true;
              throw "premium_invalid_share";
            }
            window.actions.push(command + ":" + args.format);
            if (window.cancelShare) return { done: false, frames: [] };
            if (window.failShare) throw "vpn://qa-unexpected";
            return { done: true, frames: args.format === "qr" ? [qrFrame(0), qrFrame(1)] : [] };
          }
          if (command.includes("premium") || command === "connect_profile" || command === "disconnect") {
            const detail = {
              open_premium: args?.useSaved,
              premium_connect: args?.code,
              premium_revoke: args?.id,
              connect_profile: args?.id,
            }[command];
            window.actions.push(command + (detail === undefined ? "" : ":" + detail));
          }
          switch (command) {
            case "library": window.libraryReads++; return libraryView();
            case "add_subscription":
              window.externalFormats.push({ happ: args.happ ?? null, url: args.url });
              break;
            case "premium_renew": return libraryView();
            case "active_connections":
            case "engine_events":
            case "traffic_events": return [];
            case "premium_is_key": return validKey(args.text);
            case "premium_status": return account;
            case "premium_add":
              if (account.saved) throw "premium_replace_required";
              if (validKey(args.key)) {
                account = fixture();
              } else if (args.key === "vpn://qa-empty") {
                account = { ...empty, saved: true, issue: "premium_timeout" };
              } else throw "invalid_premium_key";
              return account;
            case "premium_forget": return account = empty;
            case "premium_refresh": return account;
            case "cancel_profile_tests":
              window.cancelSweep = true;
              return;
            case "premium_test_countries": {
              const { kind, codes } = args;
              window.countrySweeps.push({ kind, codes });
              if (!["delay", "speed"].includes(kind)) throw "invalid_test_kind";
              window.cancelSweep = false;
              for (const code of codes) {
                args.events.onmessage({ code });
                while (window.pauseSweep === code && !window.cancelSweep) {
                  await new Promise(resolve => setTimeout(resolve, 25));
                }
                if (window.cancelSweep) throw "test_cancelled";
                const failed = code === "bg";
                const speed = kind === "speed" && !failed;
                args.events.onmessage({ code, result: {
                  kind, ok: !failed, error: failed ? "test_timeout" : null,
                  latency_ms: failed ? null : code.endsWith(":vless") ? 34 : code === "de" ? 61 : 73,
                  bytes: speed ? 10 * 1024 * 1024 : 0,
                  mbps: speed ? code === "de" ? 45.5 : 63.2 : null,
                  tested_at: Math.floor(Date.now() / 1000),
                } });
              }
              return;
            }
            case "premium_revoke":
              if (args.id === "local-opaque") throw "premium_active";
              if (!account.devices.some(d => d.id === args.id)) throw "premium_changed";
              return account = { ...account, active: account.active - 1, devices: account.devices.filter(d => d.id !== args.id) };
            case "premium_connect": {
              if (window.failPrepare) throw "premium_limit";
              if (!["nl", "de", "nl:vless", "GL:vless"].includes(args.code) || !account.native) throw "premium_location";
              // Premium uses one stable local profile ID, even across country switches.
              if (!window.realId) {
                const library = await demo.call("import_profiles", {
                  group: "Managed", text: "amneziawg://managed.example.invalid:443#QA",
                });
                window.realId = library.profiles.at(-1).id;
              }
              const [country, protocol = "awg"] = args.code.split(":");
              account = { ...account, country, protocol, profile_id: window.realId };
              await demo.call("connect_profile", { id: window.realId, preview: args.preview });
              return libraryView();
            }
            case "open_premium":
              if (args.useSaved !== account.saved) throw "premium_dashboard_unavailable";
              args.events.onmessage(window.badDownload ? { Err: "vpn://qa-unknown" } : { Ok: profile });
              return;
            case "discard_premium_profile":
            case "close_premium":
            case "take_subscription_link": return;
            case "import_premium_profile":
              if (args.id !== profile.id) throw "premium_profile_expired";
              return demo.call("library");
            case "read_clipboard":
              window.clipboardReads++;
              return window.clip ?? "vpn://qa-native";
            case "scan_qr_image":
            case "scan_qr_screen": return window.screenScans.shift() ?? ["vpn://qa-native"];
            case "import_profiles":
              if (args.text.startsWith("vpn://")) throw "amnezia_subscription_key";
              break;
          }
          if (command.startsWith("plugin:")) return false;
          return demo.call(command, args);
        }, { shouldMockEvents: true });
      ` + source;
    },
  }],
});
let browser;
try {
  await server.listen();
  browser = await chromium.launch({ headless: true });
  await androidChecks(browser, server.resolvedUrls.local[0]);
  if (!process.argv.includes("--android")) await desktopChecks();
} finally {
  await browser?.close();
  await server.close();
}

async function desktopChecks() {
  const desktop = { width: 1180, height: 740 };
  const compact = { width: 360, height: 600 };
  const page = await browser.newPage({ viewport: desktop, userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" });
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  page.on("console", message => {
    if (message.text().includes("vpn://qa-")) errors.push("Sensitive value in console");
  });
  page.setDefaultNavigationTimeout(60000);
  page.setDefaultTimeout(15000);
  await page.goto(server.resolvedUrls.local[0]);

  const dialog = page.getByRole("dialog");
  const btn = name => dialog.getByRole("button", { name, exact: true });
  const input = dialog.getByLabel("Ссылка подписки", { exact: true });
  const alert = dialog.getByRole("alert");
  const group = page.locator('[data-section-key="amnezia:premium"]');
  const row = code => page.locator('[data-profile-id="amnezia:premium:' + code + '"]');
  const search = page.getByLabel("Поиск профилей", { exact: true });
  const context = page.locator(".profile-context");
  const share = "Поделиться подпиской";
  const qr = dialog.getByRole("img", { name: "QR-код подписки" });
  const showQR = btn("Показать QR-код");
  const copy = btn("Скопировать ключ");
  const file = btn("Сохранить .vpn");
  const shares = async () => (await calls()).filter(c => c.startsWith("premium_share:"));
  const item = name => context.getByRole("menuitem", { name: new RegExp("^" + name + "(?: |$)") });
  const methods = group.getByRole("button", { name: "Варианты проверки группы Amnezia Premium", exact: true });
  const groupMenu = page.getByRole("menu", { name: "Проверки группы Amnezia Premium", exact: true });
  const method = name => groupMenu.getByRole("menuitem", { name, exact: true });
  const openMethods = async () => {
    await methods.click();
    await expect(groupMenu).toBeVisible();
    await expect(groupMenu.getByRole("menuitem")).toHaveCount(2);
    await expect(method("HTTPS через профиль")).toBeVisible();
    await expect(method("Скорость загрузки")).toBeVisible();
    await expect(method("Проверить TCP")).toHaveCount(0);
  };
  const runMethod = async name => {
    await openMethods();
    await method(name).click();
    await expect(groupMenu).toHaveCount(0);
  };
  const sweeps = (kind = "delay") => page.evaluate(
    kind => window.countrySweeps.filter(batch => batch.kind === kind).map(batch => batch.codes), kind);
  const esc = () => page.keyboard.press("Escape");
  const calls = () => page.evaluate(() => window.actions);
  const count = async name => (await calls()).filter(c => c === name).length;
  const check = async (label, target = dialog) => {
    await expect(target).toBeVisible();
    await expect.poll(() => target.evaluate(el => {
      const r = el.getBoundingClientRect();
      return el.scrollWidth <= el.clientWidth && r.left >= 0 && r.right <= innerWidth &&
        r.top >= 0 && r.bottom <= innerHeight;
    }), { message: label + " overflows" }).toBe(true);
    assert(!await page.evaluate(() => /vpn:\/\/qa-|remote-opaque|local-opaque|file-opaque|9ed31d8a-/.test(
      document.body.innerHTML + JSON.stringify(localStorage) + JSON.stringify(sessionStorage)
    )), "Sensitive value in the document or storage");
    await page.screenshot({ path: output + "/" + label + ".png", animations: "disabled" });
  };
  const openAdd = async () => {
    const menu = page.locator("details.configuration-menu");
    await menu.locator("summary").click();
    await expect(menu.getByText("Amnezia Premium", { exact: true })).toHaveCount(0);
    await menu.getByText("Добавить подписку", { exact: true }).click();
    await expect(input).toBeVisible();
  };
  const masked = async () => {
    await expect(input).toHaveValue("Ключ Amnezia");
    await expect(input).toHaveAttribute("readonly", "");
    await expect(btn("Добавить подписку")).toBeEnabled();
  };
  const submit = async () => {
    await masked();
    await btn("Добавить подписку").click();
    await expect(dialog).toHaveCount(0);
    await expect(group).toBeVisible();
  };
  const openContext = async target => {
    await target.click({ button: "right" });
    await expect(context).toBeVisible();
    await expect(item("Устройства")).toBeVisible();
    await expect(item(share)).toBeVisible();
    await expect(item("Для другого устройства")).toHaveCount(0);
    await expect(context.getByText("Удалить", { exact: true })).toHaveCount(0);
    await expect(context.getByText("Редактировать", { exact: true })).toHaveCount(0);
  };
  const choose = async (target, name) => {
    await openContext(target);
    await item(name).click();
    await expect(context).toHaveCount(0);
  };
  const checkShare = async label => {
    await expect(dialog).toHaveAccessibleName(share);
    await expect(dialog).toContainText("управлять всеми устройствами");
    await expect(dialog).toContainText("передавать ключ дальше");
    for (const action of [copy, showQR, file]) await expect(action).toBeEnabled();
    await expect(qr).toHaveCount(0);
    await check(label);
  };
  const checkFrames = async label => {
    await expect(dialog).toContainText("Часть 1 из 2");
    await expect(btn("Предыдущая часть")).toBeDisabled();
    await expect(qr).toBeVisible();
    await expect.poll(() => qr.evaluate(img => img.naturalWidth)).toBeGreaterThan(0);
    const first = await qr.getAttribute("src");
    assert(first.startsWith("data:image/png;base64,"));
    await check(label);
    await btn("Следующая часть").click();
    await expect(dialog).toContainText("Часть 2 из 2");
    await expect(btn("Следующая часть")).toBeDisabled();
    assert.notEqual(await qr.getAttribute("src"), first);
    await btn("Предыдущая часть").click();
    await expect(dialog).toContainText("Часть 1 из 2");
    assert.equal(await qr.getAttribute("src"), first);
    return first;
  };
  const checkCleared = async frame => {
    await expect(qr).toHaveCount(0);
    assert(!await page.evaluate(src => [document.body.innerHTML, JSON.stringify(localStorage),
      JSON.stringify(sessionStorage)].some(value => value.includes(src)), frame), "QR survived dismissal");
  };
  const forget = async () => {
    await choose(group, "Забыть ключ");
    await btn("Удалить ключ").click();
    await expect(dialog).toHaveCount(0);
    await expect(group).toHaveCount(0);
  };
  const shortcut = async key => {
    await page.evaluate(() => document.activeElement?.blur());
    await page.keyboard.press("Control+" + key);
  };
  const addAWG = "premium_connect:nl";
  const waitForPoll = async () => {
    const start = await page.evaluate(() => window.libraryReads);
    await expect.poll(() => page.evaluate(() => window.libraryReads), { timeout: 8000 }).toBeGreaterThan(start);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  };
  const caption = page.locator(".connection-caption:visible").first();
  const orb = page.locator(".connection-orb:visible");
  // A pasted key has a masked preview. No subscription changes before explicit submission.
  await openAdd();
  await input.fill("vpn://qa-invalid");
  await masked();
  assert.equal(await count("premium_add"), 0);
  await btn("Добавить подписку").click();
  await expect(alert).toContainText("Проверьте ключ");
  await check("invalid");
  await btn("Очистить ключ").click();
  await btn("Вставить ссылку из буфера обмена").click();
  await masked();
  await check("subscription");
  await submit();
  await expect(row("nl")).toContainText("Нидерланды");
  await expect(row("jp")).toContainText("Япония");
  await expect(row("fr")).toHaveCount(0);
  await expect(page.locator('[data-profile-id^="amnezia:premium:"]')).toHaveCount(57);
  await group.scrollIntoViewIfNeeded();
  await check("catalog", group);
  const badge = group.locator(".section-kind");
  await expect(badge).toHaveText("AMNEZIA");
  await expect(group.locator("strong")).toHaveText("Premium");
  await expect(page.locator(".subscription-row .section-kind").first()).toHaveText("SBP");
  await openContext(group);
  await expect(item("Обновить подписку")).toBeVisible();
  await expect(item("Забыть ключ")).toBeVisible();
  await check("group-menu", context);
  await esc();
  await choose(group, "Обновить подписку");
  await expect.poll(() => count("premium_refresh")).toBe(1);

  // Sharing requires an explicit format choice followed by native consent.
  await choose(group, share);
  await checkShare("share");
  assert.deepEqual(await shares(), []);
  await page.evaluate(() => window.cancelShare = true);
  for (const action of [copy, file, showQR]) {
    await action.click();
    await expect(action).toBeEnabled();
    await expect(qr).toHaveCount(0);
    await expect(dialog).not.toContainText(/Ключ скопирован|Файл сохранён/);
    await expect(alert).toHaveCount(0);
  }
  assert.deepEqual(await shares(), ["premium_share:copy", "premium_share:file", "premium_share:qr"]);
  await page.evaluate(() => { window.cancelShare = false; window.failShare = true; });
  await copy.click();
  await expect(alert).toBeVisible();
  await check("share-error");
  await page.evaluate(() => window.failShare = false);
  await copy.click();
  await expect(dialog).toContainText("Ключ скопирован");
  await expect(alert).toHaveCount(0);
  await file.click();
  await expect(dialog).toContainText("Файл сохранён");
  await showQR.click();
  const desktopFrame = await checkFrames("share-qr");
  await btn("Скрыть QR-код").click();
  await checkCleared(desktopFrame);
  await showQR.click();
  await expect(qr).toBeVisible();
  await page.evaluate(() => {
    Object.defineProperty(document, "hidden", { configurable: true, value: true });
    document.dispatchEvent(new Event("visibilitychange"));
    delete document.hidden;
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await checkCleared(desktopFrame);
  await expect(showQR).toBeEnabled();
  await esc();
  await expect(dialog).toHaveCount(0);
  assert.deepEqual((await shares()).slice(3), [
    "premium_share:copy", "premium_share:copy", "premium_share:file", "premium_share:qr", "premium_share:qr",
  ]);

  await search.fill("яПОния");
  await expect(row("jp")).toBeVisible();
  await expect(row("nl")).toHaveCount(0);
  await openContext(row("jp").getByText("AWG", { exact: true }).first());
  await expect(item("Выбрать активным")).toBeVisible();
  await expect(item("Подключиться")).toBeVisible();
  await check("protocol-menu", context);
  await item("Выбрать активным").click();
  await expect(caption).toContainText("Япония");
  await waitForPoll();
  await expect(caption).toContainText("Япония");
  assert.equal(await count("open_premium:true"), 0);
  assert(!(await calls()).some(c => c.startsWith("premium_connect") || c.startsWith("connect_profile")));
  await search.fill("");
  await choose(group, "Устройства");
  await expect(btn("Отозвать файл Japan")).toBeEnabled();
  await check("devices");
  await page.setViewportSize(compact);
  await check("compact-devices");
  await btn("Отозвать файл Japan").click();
  await btn("Отозвать файл").click();
  await expect(btn("Отозвать файл Japan")).toHaveCount(0);
  await btn("Отключить Ноутбук").click();
  await btn("Отключить устройство").click();
  await expect(alert).toContainText("отключите активное подключение");
  await btn("Отключить Планшет").click();
  await esc();
  await btn("Отключить Планшет").click();
  await btn("Отключить устройство").click();
  await expect(btn("Отключить Планшет")).toHaveCount(0);
  assert.equal(await count("premium_revoke:file-opaque"), 1);
  assert.equal(await count("premium_revoke:remote-opaque"), 1);
  await btn("Закрыть").click();
  await expect(dialog).toHaveCount(0);
  if (!await search.isVisible()) await page.locator(".profile-strip").click();
  await search.fill("Japan");
  await expect(row("jp")).toBeVisible();
  await check("compact-catalog", row("jp"));
  for (const width of [320, 360, 414]) {
    await page.setViewportSize({ width, height: compact.height });
    await expect(badge).toBeVisible();
    await expect.poll(() => group.evaluate(el =>
      [...el.querySelectorAll(".tree-toggle, .section-kind, strong, .subscription-band")].every(
        item => item.scrollWidth <= item.clientWidth + 1))).toBe(true);
    await check("compact-tag-" + width, group);
  }
  await page.setViewportSize(compact);
  await openMethods();
  await check("compact-group-methods", groupMenu);
  await method("Скорость загрузки").click();
  await expect(dialog).toContainText("570 МиБ");
  await check("compact-group-speed");
  await btn("Отмена").click();
  assert.deepEqual(await sweeps("speed"), [], "Cancelling a speed check must not download anything");
  await openContext(row("jp"));
  await check("compact-menu", context);
  const beforeShare = (await shares()).length;
  await item(share).click();
  await checkShare("compact-share");
  assert.equal((await shares()).length, beforeShare);
  await showQR.click();
  const compactFrame = await checkFrames("compact-share-qr");
  await btn("Закрыть").click();
  await expect(dialog).toHaveCount(0);
  await checkCleared(compactFrame);
  assert.deepEqual((await shares()).slice(beforeShare), ["premium_share:qr"]);
  await page.setViewportSize(desktop);
  await search.fill("");

  // The cabinet is only opened explicitly, never as part of key import.
  await page.evaluate(() => window.badDownload = true);
  await choose(group, "Открыть кабинет");
  await expect(alert).toContainText("Не удалось выполнить действие");
  await check("download-error");
  await page.evaluate(() => window.badDownload = false);
  await btn("Открыть кабинет").click();
  await expect(btn("Добавить на этот ПК")).toBeEnabled();
  await btn("Отмена").click();
  await expect(btn("Закрыть без добавления")).toBeVisible();
  await esc();
  await expect(btn("Добавить на этот ПК")).toBeEnabled();
  assert.equal(await count("discard_premium_profile"), 0);
  await esc();
  await btn("Закрыть без добавления").click();
  await expect(dialog).toHaveCount(0);
  assert.equal(await count("discard_premium_profile"), 1);
  assert.equal(await count("import_premium_profile"), 0);
  await choose(group, "Открыть кабинет");
  await btn("Добавить на этот ПК").click();
  await expect(dialog).toHaveCount(0);
  assert.equal(await count("import_premium_profile"), 1);
  await choose(group, "Забыть ключ");
  await esc();
  await expect(group).toBeVisible();
  await forget();

  // Clipboard and screen QR use the native detector and the same subscription form.
  await shortcut("v");
  await masked();
  await esc();
  await expect(dialog).toHaveCount(0);
  await shortcut("s");
  await masked();
  assert.equal(await count("premium_is_key"), 2);
  assert.equal(await count("premium_add"), 2);
  await submit();
  await forget();
  // Multi-part Amnezia QR. Read the final frame first, then the first.
  // Never send an incomplete frame to the native account parser.
  const body = "qa-native" + "A".repeat(850);
  const screens = [1, 0].map(index => {
    const bytes = Buffer.from(body.slice(index * 850, (index + 1) * 850));
    const header = Buffer.alloc(8);
    header.writeUInt16BE(1984);
    header[2] = 2;
    header[3] = index;
    header.writeUInt32BE(bytes.length, 4);
    return [Buffer.concat([header, bytes]).toString("base64url")];
  });
  await page.evaluate(parts => window.screenScans = parts, screens);
  const detected = await count("premium_is_key");
  await shortcut("s");
  await expect(dialog).toHaveAccessibleName("Части QR-кода");
  await expect(dialog).toContainText("Считано 1 из 2");
  await check("qr-parts");
  assert.equal(await count("premium_is_key"), detected);
  await btn("QR на экране").click();
  await masked();
  assert.equal(await count("premium_is_key"), detected + 1);
  await submit();
  await forget();

  // Even an offline account with no countries must remain manageable.
  await openAdd();
  await input.fill("vpn://qa-empty");
  await submit();
  await expect(row("jp")).toHaveCount(0);
  await group.scrollIntoViewIfNeeded();
  await check("offline", group);
  const offlineShares = await shares();
  await choose(group, share);
  await checkShare("offline-share");
  await esc();
  await expect(dialog).toHaveCount(0);
  assert.deepEqual(await shares(), offlineShares);
  await openAdd();
  await input.fill("vpn://qa-native");
  await btn("Добавить подписку").click();
  await expect(alert).toContainText("уже есть ключ");
  await esc();
  await expect(row("jp")).toHaveCount(0);
  await forget();

  // Import the shared .vpn file via the standard profile importer.
  const beforeImport = await count("premium_add");
  await shortcut("i");
  await expect(dialog).toHaveAccessibleName("Импорт профилей");
  await dialog.locator('input[type="file"][accept*=".vpn"]').setInputFiles({
    name: "Amnezia Premium.vpn", mimeType: "application/octet-stream", buffer: Buffer.from("vpn://qa-native"),
  });
  await expect(dialog.locator("textarea")).toHaveValue("Код скрыт");
  await check("shared-vpn-import");
  assert.equal(await count("premium_add"), beforeImport);
  await btn("Импортировать").click();
  await expect(dialog).toHaveCount(0);
  await expect(group).toBeVisible();
  assert.equal(await count("premium_add"), beforeImport + 1);
  await forget();

  // A non-account vpn:// payload still goes through ordinary profile import.
  await page.evaluate(() => window.clip = "vpn://qa-device");
  await shortcut("v");
  await expect(dialog).toHaveAccessibleName("Импорт профилей");
  await check("profile-import");
  await esc();
  await page.evaluate(() => window.clip = "socks://qa-socks.example.invalid:1080#QA");
  await shortcut("v");
  await btn("Импортировать").click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator(".server-entry").filter({ hasText: "import.example.invalid" })).toHaveCount(1);

  // QR from image uses the same masked form. Request a real profile only when connecting.
  await page.locator('input[type="file"][accept*="image/png"]').first().setInputFiles({
    name: "qa.png", mimeType: "image/png", buffer: Buffer.from("synthetic image handled by mock IPC"),
  });
  await submit();
  const sweep = page.locator('.subscription-band [aria-label="Проверить группу Amnezia Premium"]');
  const stopSweep = page.locator('.subscription-band [aria-label="Остановить проверку группы Amnezia Premium"]');
  await expect(page.locator('[aria-label="Диагностика подключения"]:visible')).toHaveCount(0);
  assert.deepEqual(await sweeps(), []);
  await openMethods();
  await check("group-methods", groupMenu);
  await esc();
  await expect(groupMenu).toHaveCount(0);
  await expect(methods).toBeFocused();
  await expect(dialog).toHaveCount(0);
  assert.deepEqual(await sweeps("speed"), []);
  assert.equal(await count(addAWG), 0);
  await choose(row("de"), "Проверить HTTPS");
  await expect(dialog).toContainText("одно место");
  await check("country-confirm");
  await btn("Отмена").click();
  assert.deepEqual(await sweeps(), []);
  await choose(row("de"), "Проверить HTTPS");
  await btn("Проверить").click();
  await expect(row("de")).toContainText("61 мс");
  assert.deepEqual(await sweeps(), [["de"]]);
  await esc();
  await row("de").locator(".server-title").click();
  await row("nl").locator(".server-title").click({ modifiers: ["Control"] });
  await choose(row("nl"), "Проверить выбранные страны");
  await btn("Проверить (2)").click();
  await expect(row("nl")).toContainText("73 мс");
  assert.deepEqual((await sweeps())[1].sort(), ["de", "nl"]);
  await esc();
  await search.fill("Нидерланды");
  await choose(group, "Проверить все страны");
  await expect(btn("Проверить (57)")).toBeEnabled();
  await btn("Отмена").click();
  await runMethod("HTTPS через профиль");
  await btn("Проверить (57)").click();
  await expect.poll(async () => (await sweeps()).length).toBe(3);
  assert.equal((await sweeps())[2].length, 57);
  assert(!(await sweeps())[2].includes("fr"));
  await search.fill("");
  await expect(row("bg")).toContainText("Ошибка");
  await expect(row("jp")).toContainText("73 мс");
  await runMethod("Скорость загрузки");
  await expect(dialog).toContainText("до 10 МиБ");
  await expect(dialog).toContainText("57 профилей");
  await expect(dialog).toContainText("570 МиБ");
  await expect(dialog).toContainText("одно место");
  await check("group-speed-confirm");
  assert.deepEqual(await sweeps("speed"), []);
  await btn("Начать замер").click();
  await expect(row("de")).toContainText("45,5 Mbps");
  await expect(row("nl")).toContainText("63,2 Mbps");
  await expect(row("de")).toContainText("61 мс");
  assert.deepEqual(await sweeps("speed"), [(await sweeps())[2]]);
  assert.equal((await sweeps()).length, 3);
  await check("group-method-results", group);
  await search.fill("Германия");
  await page.setViewportSize({ width: 320, height: compact.height });
  await expect(page.locator(".app.compact-desktop")).toBeVisible();
  if (!await search.isVisible()) await page.locator(".profile-strip").click();
  await expect(row("de").locator('[data-test-kind="delay"]')).toContainText("61 мс");
  await expect(row("de").locator('[data-test-kind="speed"]')).toContainText("45,5 Mbps");
  await expect.poll(() => group.locator(".tree-toggle strong").evaluate(
    el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await check("compact-group-method-results-320", row("de"));
  await page.setViewportSize(desktop);
  await expect(page.locator(".app.compact-desktop")).toHaveCount(0);
  await search.fill("");
  await runMethod("HTTPS через профиль");
  await expect(btn("Проверить (57)")).toBeEnabled();
  await btn("Отмена").click();
  assert.equal((await sweeps()).length, 3);
  await page.evaluate(() => window.pauseSweep = "fi");
  await sweep.click();
  await btn("Проверить (57)").click();
  await expect(stopSweep).toBeVisible();
  await expect(group.getByRole("progressbar")).toHaveAttribute("aria-valuenow", /^[1-9]\d?$/);
  await check("country-progress", group);
  await stopSweep.click();
  await expect(sweep).toBeVisible();
  assert(await page.evaluate(() => window.cancelSweep));
  await page.evaluate(() => window.pauseSweep = false);
  await search.fill("Нидерланды");
  await page.evaluate(() => window.failPrepare = true);
  await choose(row("nl"), "Подключиться");
  await expect.poll(() => count(addAWG)).toBe(1);
  assert(!(await calls()).some(c => c.startsWith("connect_profile")));
  await page.evaluate(() => window.failPrepare = false);
  await choose(row("nl"), "Подключиться");
  await expect(orb).toHaveAccessibleName("Отключить");
  const actual = await page.evaluate(() => window.realId);
  assert(actual && !actual.startsWith("amnezia:premium:"));
  assert.equal(await count("connect_profile:" + actual), 0);
  await expect(row("nl")).toHaveCount(0);
  const installed = page.locator('[data-profile-id="' + actual + '"]');
  await expect(installed).toHaveCount(1);
  await expect(caption).toContainText("Нидерланды");
  await waitForPoll();
  await expect(caption).toContainText("Нидерланды");
  await expect(installed).toHaveClass(/connected/);
  await check("connected", installed);
  await orb.click();
  await expect(orb).toHaveAccessibleName("Подключить");
  await expect(caption).toContainText("Нидерланды");
  await orb.click();
  await expect(orb).toHaveAccessibleName("Отключить");
  assert.equal(await count("connect_profile:" + actual), 1);
  assert.equal(await count(addAWG), 2, "Reconnect should reuse the issued profile");
  await expect(installed).toHaveClass(/connected/);
  await search.fill("");
  const picker = page.locator("#connection-server");
  const beforeSwitch = (await calls()).length;
  const connectedTo = async name => {
    await expect(installed).toHaveClass(/connected/);
    await expect(installed.locator(".server-title")).toHaveText(name);
    await expect(picker.locator("option:checked")).toHaveText(name);
    await expect(caption).toContainText(name);
    await expect(orb).toHaveAccessibleName("Отключить");
  };
  await connectedTo("Нидерланды");
  await runMethod("Скорость загрузки");
  await expect(dialog).toContainText("сначала отключите Amnezia Premium");
  await expect(btn("Начать замер")).toHaveCount(0);
  await btn("Понятно").click();
  assert.equal((await sweeps("speed")).length, 1);
  await connectedTo("Нидерланды");
  await openContext(installed);
  await item("Скорость загрузки").click();
  await expect(dialog).toContainText("до 10 МиБ");
  await expect(dialog).not.toContainText("одно место");
  await btn("Начать замер").click();
  await expect.poll(async () => (await sweeps("speed")).length).toBe(2);
  assert.deepEqual((await sweeps("speed"))[1], ["nl"]);
  await connectedTo("Нидерланды");
  await choose(row("de"), "Проверить HTTPS");
  await expect(dialog).toContainText("сначала отключите Amnezia Premium");
  await btn("Понятно").click();
  assert.equal((await sweeps()).length, 4);
  await choose(installed, "Проверить HTTPS");
  await expect.poll(async () => (await sweeps()).length).toBe(5);
  assert.deepEqual((await sweeps())[4], ["nl"]);
  await connectedTo("Нидерланды");
  // Failure before preparation must preserve the live server and clear the pending switch.
  await page.evaluate(() => window.failPrepare = true);
  await row("de").locator(".server-title").dblclick();
  await expect.poll(() => count("premium_connect:de")).toBe(1);
  await connectedTo("Нидерланды");
  await page.evaluate(() => window.failPrepare = false);
  await row("de").locator(".server-title").dblclick();
  await connectedTo("Германия");
  await expect(row("nl")).toContainText("73 мс");
  await row("nl").locator(".protocol-block").dblclick();
  await connectedTo("Нидерланды");
  await expect(row("de")).toContainText("61 мс");
  await picker.selectOption({ label: "Германия" }, { force: true });
  await expect(orb).toHaveAccessibleName("Переключить");
  await orb.click();
  await connectedTo("Германия");
  await waitForPoll();
  await connectedTo("Германия");
  assert.deepEqual((await calls()).slice(beforeSwitch).filter(c =>
    c === "disconnect" || c.startsWith("connect_profile:") || c.startsWith("premium_connect:")),
    ["premium_connect:de", "premium_connect:de", "premium_connect:nl", "premium_connect:de"]);
  assert.equal(await count("premium_issue_file"), 0, "Sharing and reconnecting must not issue a device file");
  assert(!(await calls()).some(c => c.startsWith("connect_profile:amnezia:premium:")));
  assert(!await page.evaluate(() => window.invalidShare || window.clipboardTouched),
    "Sharing must only pass the format to native IPC and must never access the browser clipboard");

  // The fake account arrives after the library, just like the native catalogue.
  // Reopen with all countries virtual again to check that no device ID was cached.
  await page.evaluate(() => sessionStorage.setItem("qa-account", "qa-account-a"));
  await page.reload();
  await expect(row("de")).toContainText("61 мс");
  await expect(row("nl")).toContainText("73 мс");
  await expect(row("de")).toContainText("45,5 Mbps");
  await expect(row("nl")).toContainText("63,2 Mbps");
  await expect(row("bg")).toContainText("Ошибка");
  assert.deepEqual(await sweeps(), [], "Restoring results must not issue another probe");
  assert.deepEqual(await sweeps("speed"), []);
  await check("country-results-reloaded", group);
  await page.evaluate(() => sessionStorage.setItem("qa-account", "qa-account-b"));
  await page.reload();
  await expect(row("de")).toContainText("Германия");
  await expect(row("de")).not.toContainText("61 мс");
  await expect(row("nl")).not.toContainText("73 мс");
  await expect(row("de")).not.toContainText("45,5 Mbps");
  await expect(row("nl")).not.toContainText("63,2 Mbps");
  await expect(row("bg")).not.toContainText("Ошибка");
  assert.deepEqual(await sweeps(), []);
  assert.deepEqual(await sweeps("speed"), []);
  await page.evaluate(() => sessionStorage.setItem("qa-account", "dual"));
  await page.reload();
  const renewal = "Обновить конфигурацию";
  const greenland = row("GL:vless");
  await expect(greenland).toContainText("Гренландия");
  await expect(greenland.locator("[data-protocol-id]")).toHaveText(["VLESS"]);
  await expect(row("nl").locator("[data-protocol-id]")).toHaveText(["AWG", "VLESS"]);
  await openContext(group);
  await expect(item(renewal)).toHaveCount(0);
  await esc();
  await search.fill("Greenland");
  await expect(greenland).toBeVisible();
  await expect(row("nl")).toHaveCount(0);
  await search.fill("");
  await runMethod("HTTPS через профиль");
  await btn("Проверить (3)").click();
  await expect(row("nl")).toContainText("73 мс");
  assert.deepEqual(await sweeps(), [["GL:vless", "nl", "nl:vless"]]);
  await check("dual-protocol", group);
  const target = page.locator('[data-protocol-id="amnezia:premium:nl:vless"]');
  await target.dblclick();
  await expect(row("nl:vless")).toContainText("34 мс");
  await orb.click();
  const activeProfile = page.locator(".server-entry.connected");
  await expect(activeProfile.locator(".protocol-block.live")).toHaveText("VLESS");
  await expect(caption).toContainText("VLESS");
  await expect(activeProfile.locator(".tls-column")).toContainText("reality");
  await openContext(group);
  await expect(item(renewal)).toBeDisabled();
  await esc();
  await activeProfile.locator('[data-protocol-id="amnezia:premium:nl"]').dblclick();
  await expect(activeProfile.locator(".protocol-block.live")).toHaveText("AWG");
  await expect(caption).toContainText("AWG");
  await target.dblclick();
  await expect(activeProfile.locator(".protocol-block.live")).toHaveText("VLESS");
  await expect(caption).toContainText("VLESS");
  assert.deepEqual((await calls()).filter(c => c.startsWith("premium_connect:")),
    ["premium_connect:nl:vless", "premium_connect:nl", "premium_connect:nl:vless"]);
  await orb.click();
  await expect(orb).toHaveAccessibleName("Подключить");
  await openContext(group);
  await expect(item(renewal)).toBeEnabled();
  await check("renew-config", context);
  const beforeRenew = (await calls()).length;
  await item(renewal).click();
  await expect.poll(() => count("premium_renew")).toBe(1);
  await expect.poll(async () => (await calls()).slice(beforeRenew)).toContain("premium_status");
  assert(!(await calls()).slice(beforeRenew).some(c => c.startsWith("connect_profile") || c.startsWith("premium_connect")));
  await expect(orb).toHaveAccessibleName("Подключить");
  await expect(caption).toContainText("VLESS");
  await expect(page.locator(".server-entry").filter({hasText:"Нидерланды"})).toContainText("34 мс");
  await page.reload();
  await expect(row("nl:vless")).toContainText("34 мс");
  await row("nl:vless").locator('[data-protocol-id="amnezia:premium:nl"]').dblclick();
  await expect(row("nl")).toContainText("73 мс");
  assert.deepEqual(await sweeps(), []);
  assert.deepEqual(errors, []);
  console.log("Premium library, sharing, QR, devices, switching, HTTPS, download checks and cached results passed at 1180, 360 and 320 px");
}

// Android WebView with synthetic keys, responses and clipboard. No live service requests.
async function androidChecks(browser, url) {
  const page = await browser.newPage({
    viewport: { width: 320, height: 640 }, isMobile: true, hasTouch: true,
    userAgent: "Mozilla/5.0 (Linux; Android 14; Mobile; wv) AppleWebKit/537.36 Chrome/133.0.0.0 Mobile Safari/537.36",
  });
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  page.on("console", m => { if (m.text().includes("vpn://qa-")) errors.push("key in console"); });
  page.setDefaultTimeout(7500);
  page.setDefaultNavigationTimeout(60000);
  const check = async (label, area) => {
    await expect(area).toBeVisible();
    await expect.poll(() => area.evaluate(el => {
      const r = el.getBoundingClientRect();
      return el.scrollWidth <= el.clientWidth && r.left >= 0 && r.right <= innerWidth &&
        r.top >= 0 && r.bottom <= innerHeight;
    }), { message: label + " overflows" }).toBe(true);
    assert(!await page.evaluate(() => /vpn:\/\/qa-|remote-opaque|local-opaque|file-opaque|9ed31d8a-/.test(
      document.body.innerHTML + JSON.stringify(localStorage) + JSON.stringify(sessionStorage)
    )), "Sensitive value in document or storage");
    await page.screenshot({path: output + "/android-" + label + ".png", animations: "disabled"});
  };
  try {
    await page.goto(url);
    const group = page.locator('[data-section-key="amnezia:premium"]');
    const strip = page.locator(".app.android:not(.compact-desktop) .profile-strip");
    const dialog = page.getByRole("dialog");
    const button = name => dialog.getByRole("button", { name, exact: true });
    const input = dialog.getByLabel("Ссылка подписки", { exact: true });
    const menu = page.locator(".profile-context");
    const accountMenu = async () => {
      await group.getByRole("button", { name: "Действия с подпиской Amnezia Premium" }).tap();
      await expect(menu.getByRole("menuitem", {name: "Устройства"})).toBeVisible();
      await expect(menu).not.toContainText(/Поделиться подпиской|Открыть кабинет/);
    };
    const item = name => menu.getByRole("menuitem", { name, exact: false });
    const add = page.locator("details.configuration-menu");
    const addLink = async () => {
      await add.locator("summary").tap();
      await add.getByText("Добавить подписку", {exact: true}).tap();
      await expect(input).toBeVisible();
    };
    await strip.tap();
    await addLink();
    await input.fill("https://feed.example.invalid/qa-test");
    await expect(dialog.getByRole("switch")).toHaveCount(0);
    await check("external",dialog);
    await button("Добавить подписку").tap();
    const settings = page.getByRole("button",{name:"Параметры SUB",exact:true});
    const row = page.locator(".subscription-row").filter({has:settings});
    await expect(row).toBeVisible();
    assert.equal(((await row.innerText()).match(/SUB/g) ?? []).length, 1);
    const externalNode = row.locator("xpath=following-sibling::tr[1]");
    await expect(externalNode.locator(".server-title strong")).toHaveText("Новый сервер: VLESS");
    await expect(externalNode.locator(".server-endpoint")).toHaveText("sofia.example.invalid");
    await settings.tap();
    const inline = page.locator(".subscription-inline-settings");
    await inline.scrollIntoViewIfNeeded();
    await check("external-options",inline);
    await expect(inline.getByRole("switch",{name:/Happ/})).toHaveCount(0);
    const alias = inline.getByLabel("Название",{exact:true});
    const saveName = inline.getByRole("button",{name:"Сохранить",exact:true});
    await expect(alias).toHaveAttribute("placeholder","SUB");
    await alias.fill("Office East");
    await saveName.tap();
    const renamed = page.getByRole("button",{name:"Параметры Office East",exact:true});
    await renamed.tap();
    await expect(inline).toHaveCount(0);
    await renamed.tap();
    await expect(alias).toHaveValue("Office East");
    let prompt;
    page.once("dialog",async d => { prompt = d.message(); await d.dismiss(); });
    await inline.getByRole("button",{name:"Удалить",exact:true}).tap();
    await expect.poll(() => prompt).toBe("Удалить эту подписку и все её подключения?");
    await alias.fill("");
    await saveName.tap();
    await expect(settings).toBeVisible();
    await inline.getByRole("button",{name:"Заменить ссылку",exact:true}).tap();
    await expect(input).toBeVisible();
    await expect(dialog.getByRole("switch")).toHaveCount(0);
    await button("Закрыть замену ссылки").tap();
    await settings.tap();
    const qrLink = "https://example.invalid/qa#Office%20South";
    await page.evaluate(url => window.screenScans.push(["happ://add/" + url]),qrLink);
    await add.locator("summary").tap();
    const chooser = page.waitForEvent("filechooser");
    await add.getByText("QR из изображения").tap();
    await (await chooser).setFiles({name:"qr.png",mimeType:"image/png",buffer:Buffer.from([1,2,3])});
    await expect(input).toHaveValue("happ://add/" + qrLink);
    await expect(dialog.getByRole("switch")).toHaveCount(0);
    await button("Добавить подписку").tap();
    await expect(page.getByRole("button",{name:"Параметры Office South",exact:true})).toBeVisible();
    await expect.poll(() => page.evaluate(() => window.externalFormats)).toEqual([
      {happ:null,url:"https://feed.example.invalid/qa-test"}, {happ:true,url:qrLink},
    ]);
    assert.equal(await page.evaluate(() => window.clipboardReads), 0, "Unexpected automatic clipboard read");
    await add.locator("summary").tap();
    await add.getByText("Из буфера обмена", { exact: true }).tap();
    await expect(input).toHaveValue("Ключ Amnezia");
    await button("Очистить ключ").tap();
    await input.fill("vpn://qa-invalid");
    await button("Добавить подписку").tap();
    await expect(dialog.getByRole("alert")).toContainText("Проверьте ключ");
    await button("Очистить ключ").tap();
    await button("Вставить ссылку из буфера обмена").tap();
    await expect(input).toHaveValue("Ключ Amnezia");
    await check("key",dialog);
    await button("Добавить подписку").tap();
    await expect(group).toBeVisible();
    const search = page.locator("#profile-search");
    await search.fill("Greenland");
    await expect(page.locator(".server-entry")).toHaveCount(1);
    await expect(page.locator(".server-entry")).toContainText("Гренландия");
    await search.fill("");
    for (const width of [320,360,412]) {
      await page.setViewportSize({width,height:640});
      await group.scrollIntoViewIfNeeded();
      await check("groups-"+width,group);
      await accountMenu();
      await check("account-"+width,menu);
      await item("Устройства").tap();
      await expect(dialog).toContainText("Это устройство");
      await check("devices-"+width,dialog);
      if (width === 320) {
        await button("Отключить Планшет").tap();
        await check("confirm",dialog);
        await button("Отключить устройство").tap();
        await expect(dialog).toContainText("3 из 7");
        await expect(dialog).not.toContainText("remote-opaque");
      }
      await button("Закрыть").tap();
    }
    await group.locator(".group-check").tap();
    await expect(dialog).not.toContainText("ПК");
    await button("Проверить (3)").tap();
    const targets = ["GL:vless","nl","nl:vless"];
    await expect.poll(() => page.evaluate(() => window.countrySweeps)).toEqual([{kind:"delay",codes:targets}]);
    await group.locator(".group-check-toggle").tap();
    await page.getByRole("menuitem",{name:"Скорость загрузки"}).tap();
    await button("Начать замер").tap();
    await expect.poll(() => page.evaluate(() => window.countrySweeps.at(-1))).toEqual({kind:"speed", codes:targets});
    const orb = page.locator(".connection-orb:visible");
    for (const [i,protocol] of ["vless","awg","vless"].entries()) {
      const id = "amnezia:premium:nl"+(protocol==="vless"?":vless":"");
      if (i) await strip.tap();
      await page.locator('[data-protocol-id="'+id+'"]').tap();
      await expect(orb).toHaveAccessibleName(i ? "Переключить":"Подключить");
      await orb.tap();
      await expect(orb).toHaveAccessibleName("Отключить");
      await expect(strip).toContainText(protocol.toUpperCase());
      await check("connected-"+protocol,strip);
    }
    await expect.poll(() => page.evaluate(() => window.actions.filter(a=>a.startsWith("premium_connect:"))))
      .toEqual(["premium_connect:nl:vless","premium_connect:nl","premium_connect:nl:vless"]);
    await orb.tap();
    await strip.tap();
    await accountMenu();
    await item("Обновить конфигурацию").tap();
    await expect.poll(() => page.evaluate(()=>window.actions.includes("premium_renew"))).toBe(true);
    await accountMenu();
    await item("Забыть ключ").tap();
    await expect(dialog).toContainText("на этом устройстве");
    await button("Удалить ключ").tap();
    await expect(group).toHaveCount(0);
    assert.equal(await page.evaluate(() => window.clipboardReads), 2);
    assert.deepEqual(errors,[]);
    console.log("Android Premium, dual protocols, touch controls, external feeds, Happ and QR passed at 320, 360 and 412 px");
  } catch (error) {
    await page.screenshot({path:output+"/android-failure.png"});
    throw error;
  } finally {
    await page.close();
  }
}
