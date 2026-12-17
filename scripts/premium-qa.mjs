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
        window.libraryReads = 0;
        window.screenScans = [];
        const validKey = key => key === "vpn://qa-native" || key === "vpn://qa-native" + "A".repeat(850);
        mockWindows("main");
        const profile = { id: "qa-device", server: "de.example.invalid", port: 443 };
        const empty = { saved: false, native: false, countries: [], devices: [] };
        const countries = [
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
        ];
        let account = empty;
        mockIPC(async (command, args) => {
          if (command.includes("premium") || command === "connect_profile") {
            const detail = {
              open_premium: args?.useSaved,
              premium_prepare: args?.code,
              premium_issue_file: args?.code,
              premium_revoke: args?.id,
              connect_profile: args?.id,
            }[command];
            window.actions.push(command + (detail === undefined ? "" : ":" + detail));
          }
          switch (command) {
            case "library": window.libraryReads++; return demo.call(command, args);
            case "active_connections":
            case "engine_events":
            case "traffic_events": return [];
            case "premium_is_key": return validKey(args.text);
            case "premium_status": return account;
            case "premium_add":
              if (account.saved) throw "premium_replace_required";
              if (validKey(args.key)) {
                account = { saved: true, native: true, countries, devices, active: 3, limit: 7, expires: "2027-01-30" };
              } else if (args.key === "vpn://qa-empty") {
                account = { ...empty, saved: true, issue: "premium_timeout" };
              } else throw "invalid_premium_key";
              return account;
            case "premium_forget": return account = empty;
            case "premium_refresh": return account;
            case "premium_revoke":
              if (args.id === "local-opaque") throw "premium_active";
              if (!account.devices.some(d => d.id === args.id)) throw "premium_changed";
              if (args.id === "file-opaque") account = { ...account, countries };
              return account = { ...account, active: account.active - 1, devices: account.devices.filter(d => d.id !== args.id) };
            case "premium_issue_file":
              if (args.code !== "jp" || account.active >= account.limit ||
                account.devices.some(d => d.id === "file-opaque")) throw "premium_limit";
              account = { ...account, active: account.active + 1,
                countries: countries.map(c => ({ ...c, has_file: c.code === args.code })),
                devices: [...account.devices, {
                  id: "file-opaque", name: "Файл AmneziaWG", file: true, location: "Japan", current: false, last_seen: "",
                }] };
              return profile;
            case "premium_prepare": {
              if (window.failPrepare) throw "premium_limit";
              if (args.code !== "nl" || !account.native) throw "premium_location";
              const library = await demo.call("import_profiles", {
                group: "Managed", text: "amneziawg://managed.example.invalid:443#QA",
              });
              window.realId = library.profiles.at(-1).id;
              account = { ...account, country: "nl", profile_id: window.realId };
              return { ...library, selected: window.realId };
            }
            case "open_premium":
              if (args.useSaved !== account.saved) throw "premium_dashboard_unavailable";
              args.events.onmessage(window.badDownload ? { Err: "vpn://qa-unknown" } : { Ok: profile });
              return;
            case "discard_premium_profile":
            case "close_premium":
            case "take_subscription_link": return;
            case "save_premium_profile":
              if (window.failSave) throw "premium_save_failed";
              return !window.cancelSave;
            case "import_premium_profile":
              if (args.id !== profile.id) throw "premium_profile_expired";
              return demo.call("library");
            case "read_clipboard": return window.clip ?? "vpn://qa-native";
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
  const item = name => context.getByRole("menuitem", { name: new RegExp("^" + name + "(?: |$)") });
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
    await expect(context.getByText("Удалить", { exact: true })).toHaveCount(0);
    await expect(context.getByText("Редактировать", { exact: true })).toHaveCount(0);
  };
  const choose = async (target, name) => {
    await openContext(target);
    await item(name).click();
    await expect(context).toHaveCount(0);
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
  const addAWG = "premium_prepare:nl";
  const waitForPoll = async () => {
    const start = await page.evaluate(() => window.libraryReads);
    await expect.poll(() => page.evaluate(() => window.libraryReads), { timeout: 8000 }).toBeGreaterThan(start);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  };
  const caption = page.locator(".connection-caption:visible").first();
  const orb = page.locator(".connection-orb:visible");
  const issue = "premium_issue_file:jp";
  const save = btn("Сохранить для другого устройства");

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
  await expect(item("Для другого устройства")).toHaveCount(0);
  await check("group-menu", context);
  await esc();
  await choose(group, "Обновить подписку");
  await expect.poll(() => count("premium_refresh")).toBe(1);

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
  assert(!(await calls()).some(c => c.startsWith("premium_prepare") || c.startsWith("connect_profile")));
  await choose(row("jp"), "Для другого устройства");
  await expect(dialog).toContainText("одно место в подписке");
  await check("issue");
  await btn("Отмена").click();
  assert.equal(await count(issue), 0);
  await choose(row("jp"), "Для другого устройства");
  await btn("Выпустить файл").click();
  await expect(save).toBeEnabled();
  await check("file");
  await page.evaluate(() => window.failSave = true);
  await save.click();
  await expect(alert).toContainText("Не удалось сохранить");
  await esc();
  await expect(btn("Закрыть без сохранения")).toBeVisible();
  await esc();
  await page.evaluate(() => { window.failSave = false; window.cancelSave = true; });
  await save.click();
  await expect(save).toBeEnabled();
  await page.evaluate(() => window.cancelSave = false);
  await save.click();
  await expect(dialog).toHaveCount(0);
  assert.equal(await count(issue), 1);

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
  await openContext(row("jp"));
  await check("compact-menu", context);
  await item("Для другого устройства").click();
  await btn("Выпустить файл").click();
  await expect(save).toBeEnabled();
  await check("compact-file");
  await esc();
  await btn("Закрыть без сохранения").click();
  await expect(dialog).toHaveCount(0);
  assert.equal(await count("discard_premium_profile"), 1);
  assert.equal(await count(issue), 2);
  await page.setViewportSize(desktop);
  await search.fill("");

  // The cabinet is only opened explicitly, never as part of key import.
  await page.evaluate(() => window.badDownload = true);
  await choose(group, "Открыть кабинет");
  await expect(alert).toContainText("Не удалось выполнить действие");
  await check("download-error");
  await page.evaluate(() => window.badDownload = false);
  await btn("Открыть кабинет").click();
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
  await openAdd();
  await input.fill("vpn://qa-native");
  await btn("Добавить подписку").click();
  await expect(alert).toContainText("уже есть ключ");
  await esc();
  await expect(row("jp")).toHaveCount(0);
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
  assert.equal(await count("connect_profile:" + actual), 1);
  await expect(row("nl")).toHaveCount(0);
  const installed = page.locator('[data-profile-id="' + actual + '"]');
  await expect(installed).toHaveCount(1);
  await expect(caption).toContainText("Нидерланды");
  await waitForPoll();
  await expect(caption).toContainText("Нидерланды");
  await check("connected", installed);
  await orb.click();
  await expect(orb).toHaveAccessibleName("Подключить");
  await expect(caption).toContainText("Нидерланды");
  await orb.click();
  await expect(orb).toHaveAccessibleName("Отключить");
  assert.equal(await count("connect_profile:" + actual), 2);
  assert.equal(await count(addAWG), 2, "Reconnect should reuse the issued profile");
  assert.equal(await count(issue), 2, "Reconnecting must not issue a device file");
  assert(!(await calls()).some(c => c.startsWith("connect_profile:amnezia:premium:")));
  assert.deepEqual(errors, []);
  console.log("Premium library, key import, QR, devices and file operations passed at 1180 and 360 px");
} finally {
  await browser?.close();
  await server.close();
}
