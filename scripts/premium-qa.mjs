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
            case "premium_status": return account;
            case "premium_add":
              if (account.saved) throw "premium_replace_required";
              if (args.key === "vpn://qa-native") {
                account = { saved: true, native: true, countries, devices, active: 3, limit: 7, expires: "2027-01-30" };
              } else if (args.key === "vpn://qa-limited") {
                account = { saved: true, native: false, countries, devices: [], issue: "premium_gateway_not_configured" };
              } else if (args.key === "vpn://qa-empty") {
                account = { ...empty, saved: true, issue: "premium_gateway_not_configured" };
              } else throw "invalid_premium_key";
              return account;
            case "premium_forget": return account = empty;
            case "premium_refresh":
              if (window.failRefresh) throw "premium_network";
              if (window.offline) return { ...empty, saved: true, issue: "premium_timeout" };
              account = { ...account, limit: window.full ? account.active : 7 };
              return account;
            case "premium_revoke":
              if (args.id === "local-opaque") throw "premium_active";
              if (!account.devices.some(d => d.id === args.id)) throw "premium_changed";
              if (args.id === "file-opaque") account = { ...account, countries };
              return account = { ...account, active: account.active - 1, devices: account.devices.filter(d => d.id !== args.id) };
            case "premium_issue_file":
              if (window.failIssue) throw "premium_limit";
              if (args.code !== "jp" || account.active >= account.limit ||
                account.devices.some(d => d.id === "file-opaque")) throw "premium_limit";
              account = { ...account, active: account.active + 1,
                countries: countries.map(c => ({ ...c, has_file: c.code === args.code })),
                devices: [...account.devices, {
                  id: "file-opaque", name: "Файл AmneziaWG", file: true, location: "Japan", current: false, last_seen: "",
                }] };
              return profile;
            case "premium_prepare":
              if (window.failPrepare) throw "premium_limit";
              if (args.code !== "nl" || !account.native) throw "premium_location";
              return { ...await demo.call("library"), selected: "amsterdam-amneziawg" };
            case "pick_premium_file": return profile;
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
            case "read_clipboard": return "vpn://qa-native";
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
  const dialog = page.getByRole("dialog", { name: "Amnezia Premium" });
  const btn = name => dialog.getByRole("button", { name, exact: true });
  const field = dialog.getByLabel("Ключ подписки", { exact: true });
  const alert = dialog.getByRole("alert");
  const menu = async name => {
    await page.locator("details.configuration-menu > summary").click();
    await page.locator(".configuration-menu").getByText(name, { exact: true }).click();
  };
  const actions = async expected => {
    const actual = await page.evaluate(() => window.actions.splice(0));
    assert.deepEqual(actual, expected);
  };
  const check = async label => {
    await expect(dialog).toHaveAttribute("aria-busy", "false");
    assert(await dialog.evaluate(el => {
      const bounds = el.getBoundingClientRect();
      return el.scrollWidth <= el.clientWidth && bounds.left >= 0 && bounds.right <= innerWidth &&
        bounds.top >= 0 && bounds.bottom <= innerHeight;
    }), label + " overflows");
    const gap = await dialog.locator("h2").evaluate(el => {
      const label = document.createRange();
      label.selectNodeContents(el.lastChild);
      return label.getBoundingClientRect().left - el.querySelector("svg").getBoundingClientRect().right;
    });
    assert(gap >= 6);
    assert(!await page.evaluate(() => /vpn:\/\/qa-|remote-opaque|local-opaque|file-opaque|9ed31d8a-/.test(
      document.body.innerHTML + JSON.stringify(localStorage) + JSON.stringify(sessionStorage)
    )), "Sensitive value in the document or storage");
    await dialog.screenshot({ path: output + "/" + label + ".png", animations: "disabled" });
  };

  // Reject invalid input without echoing the key. Test the original web-only import and export.
  await menu("Amnezia Premium");
  await expect(field).toHaveAttribute("type", "password");
  await check("account");
  await field.fill("vpn://qa-invalid");
  await field.press("Enter");
  await expect(alert).toContainText("Проверьте ключ");
  await expect(field).toHaveValue("");
  await check("invalid");
  await page.evaluate(() => window.badDownload = true);
  await btn("Открыть кабинет").click();
  await expect(alert).toContainText("Не удалось выполнить действие");
  await check("download-error");
  await page.evaluate(() => window.badDownload = false);
  await btn("Открыть кабинет").click();
  await expect(btn("Добавить на этот ПК")).toBeVisible();
  await check("profile");
  await btn("Сохранить для другого устройства").click();
  await expect(dialog.getByRole("status")).toContainText("Файл сохранён");
  await btn("Открыть файл .conf").click();
  await btn("Отмена").click();
  await btn("Закрыть Amnezia Premium").click();
  await expect(dialog).toBeHidden();
  await actions([
    "premium_status", "premium_add", "open_premium:false", "open_premium:false",
    "save_premium_profile", "pick_premium_file", "discard_premium_profile", "close_premium",
  ]);

  await menu("Amnezia Premium");
  await page.setViewportSize(compact);
  await check("compact");
  await btn("Открыть файл .conf").click();
  await check("compact-profile");
  await btn("Добавить на этот ПК").click();
  await expect(dialog).toBeHidden();
  await actions(["premium_status", "pick_premium_file", "import_premium_profile", "close_premium"]);

  // A saved key can list countries even when only the official cabinet can issue a profile.
  await page.setViewportSize(desktop);
  await menu("Добавить подписку");
  await page.getByLabel("Ссылка подписки", {exact: true}).fill("vpn://qa-limited");
  await expect(dialog).toContainText("Нидерланды");
  await expect(dialog).toContainText("Для подключения нужен профиль из кабинета");
  await expect(dialog).toContainText("Файлы конфигурации");
  await expect(dialog).toContainText("одно место в подписке");
  await expect(dialog).toContainText("Активные устройства");
  await expect(btn("Подключиться")).toHaveCount(0);
  await expect(btn("Обновить данные")).toHaveCount(0);
  await expect(alert).toHaveCount(0);
  await check("limited");
  await dialog.getByText("Нидерланды", { exact: true }).click();
  await expect(dialog).toContainText("выберите «Нидерланды»");
  await page.setViewportSize(compact);
  await check("compact-limited");
  await btn("Открыть кабинет").click();
  await btn("Отмена").click();
  await btn("Забыть ключ").click();
  await page.keyboard.press("Escape");
  await expect(btn("Забыть ключ")).toBeVisible();
  await actions(["premium_add", "open_premium:true", "discard_premium_profile"]);
  await btn("Забыть ключ").click();
  await btn("Удалить ключ").click();
  await expect(field).toBeVisible();
  await expect(field).toHaveValue("");
  await field.fill("vpn://qa-empty");
  await btn("Добавить ключ").click();
  await expect(dialog).toContainText("В ключе нет списка стран");
  await expect(dialog).not.toContainText("Обновите");
  await check("compact-empty");
  await btn("Закрыть Amnezia Premium").click();
  await expect(dialog).toBeHidden();
  await actions(["premium_forget", "premium_add", "close_premium"]);
  await page.setViewportSize(desktop);
  await menu("Amnezia Premium");
  await expect(btn("Забыть ключ")).toBeVisible();
  await btn("Закрыть Amnezia Premium").click();
  await actions(["premium_status", "close_premium"]);

  // A second key cannot silently replace the first or hide the controls for removing it.
  await page.setViewportSize(desktop);
  await menu("Добавить подписку");
  await page.getByLabel("Ссылка подписки", {exact: true}).fill("vpn://qa-native");
  await expect(alert).toContainText("уже есть ключ");
  await expect(dialog).toContainText("В ключе нет списка стран");
  await btn("Забыть ключ").click();
  await btn("Удалить ключ").click();
  await expect(field).toBeVisible();
  await btn("Закрыть Amnezia Premium").click();
  await expect(dialog).toBeHidden();
  await actions(["premium_add", "premium_status", "premium_forget", "close_premium"]);

  // The key form must stay inside SBP. Never open the dashboard or consume
  // a slot simply by saving, filtering, choosing a country, or cancelling.
  await menu("Amnezia Premium");
  await expect(dialog).not.toContainText("откроет cp.amnezia.org");
  await field.fill("vpn://qa-native");
  await field.press("Enter");
  const search = dialog.getByRole("searchbox", { name: "Поиск стран" });
  const issueFile = btn("Для другого устройства");
  const save = btn("Сохранить для другого устройства");
  const revokeFile = btn("Отозвать файл Japan");
  await expect(search).toBeVisible();
  await search.fill("несуществующая");
  await expect(dialog).toContainText("Страны не найдены");
  await expect(btn("Подключиться")).toBeDisabled();
  await expect(issueFile).toBeDisabled();
  await search.press("Escape");
  await expect(search).toHaveValue("");
  await search.fill("  Франция ");
  await expect(dialog).toContainText("Для подключения нужен AmneziaWG");
  await expect(btn("Подключиться")).toBeDisabled();
  await search.fill("JP");
  await expect(dialog.getByRole("radio")).toHaveCount(1);
  await search.press("Enter");
  await expect(dialog.getByRole("radio", { name: "Japan" })).toBeChecked();
  await btn("Очистить поиск стран").click();
  await expect(dialog.getByRole("radio", { name: "Japan" })).toBeInViewport();
  await search.fill("яПОния");
  await expect(dialog.getByRole("radio", { name: "Japan" })).toBeChecked();
  await check("search");
  await issueFile.click();
  await expect(dialog).toContainText("Занято 3 из 7", { ignoreCase: true });
  await expect(dialog).toContainText("одно место в подписке");
  await check("issue");
  await btn("Отмена").click();
  await actions(["premium_status", "premium_add"]);
  await page.evaluate(() => window.full = true);
  await btn("Обновить данные").click();
  await expect(dialog).toContainText("Все места в подписке заняты");
  await expect(issueFile).toBeDisabled();
  await page.evaluate(() => window.full = false);
  await btn("Обновить данные").click();
  await actions(["premium_refresh", "premium_refresh"]);
  await page.evaluate(() => window.offline = true);
  await btn("Обновить данные").click();
  await expect(alert).toContainText("не ответила вовремя");
  await expect(dialog).not.toContainText("В ключе нет списка стран");
  await expect(issueFile).toHaveCount(0);
  await check("offline");
  await page.evaluate(() => { window.offline = false; window.failIssue = true; });
  await btn("Повторить запрос").click();
  await expect(search).toHaveValue("яПОния");
  await issueFile.click();
  await btn("Выпустить файл").click();
  await expect(alert).toContainText("Нет свободных подключений");
  await expect(save).toHaveCount(0);
  await actions(["premium_refresh", "premium_refresh", "premium_issue_file:jp"]);
  await page.evaluate(() => window.failIssue = false);
  await issueFile.click();
  await btn("Выпустить файл").click();
  await expect(dialog).toContainText("Файл выпущен");
  await actions(["premium_issue_file:jp", "premium_status"]);
  await page.setViewportSize(compact);
  await check("compact-issued");
  await page.keyboard.press("Escape");
  await expect(dialog).toContainText("Закрыть без сохранения?");
  await btn("Отмена").click();
  await page.evaluate(() => window.cancelSave = true);
  await save.click();
  await expect(save).toBeVisible();
  await page.evaluate(() => { window.cancelSave = false; window.failSave = true; });
  await save.click();
  await expect(alert).toContainText("Не удалось сохранить файл");
  await page.evaluate(() => window.failSave = false);
  await save.click();
  await expect(dialog).toContainText("Файл сохранён");
  await expect(issueFile).toBeDisabled();
  await expect(btn("Устройства 4 из 7")).toBeVisible();
  await check("compact-issued-country");
  await actions(["save_premium_profile", "save_premium_profile", "save_premium_profile"]);
  await btn("К устройствам").click();
  await check("compact-devices-files");
  await revokeFile.click();
  await expect(dialog).toContainText("Отозвать файл AmneziaWG?");
  await expect(dialog).toContainText("Japan");
  await check("compact-revoke-file");
  await btn("Отмена").click();
  await actions([]);
  await revokeFile.click();
  await btn("Отозвать файл").click();
  await expect(revokeFile).toHaveCount(0);
  await expect(dialog.getByRole("status")).toContainText("Запрос на отзыв файла отправлен.");
  await btn("Страны 58").click();
  await expect(search).toHaveValue("яПОния");
  await expect(issueFile).toBeEnabled();
  await issueFile.click();
  await btn("Выпустить файл").click();
  await btn("Закрыть Amnezia Premium").click();
  await btn("Закрыть без сохранения").click();
  await expect(btn("Устройства 4 из 7")).toBeVisible();
  await expect(revokeFile).toBeVisible();
  await actions(["premium_revoke:file-opaque", "premium_issue_file:jp", "premium_status", "discard_premium_profile"]);
  await btn("Забыть ключ").click();
  await btn("Удалить ключ").click();
  await btn("Закрыть Amnezia Premium").click();
  await actions(["premium_forget", "close_premium"]);
  await page.setViewportSize(desktop);

  // The generic import also hands off the key exactly once, including under React StrictMode.
  await page.locator("details.configuration-menu > summary").click();
  await page.locator(".configuration-menu").getByRole("button", {name: /Из буфера обмена/}).click();
  const preview = page.getByRole("dialog", { name: "Импорт профилей" });
  await expect(preview.locator("textarea")).toHaveValue("Ключ Amnezia");
  await preview.getByRole("button", { name: "Импортировать" }).click();
  await expect(btn("Подключиться")).toBeEnabled();
  await expect(dialog.getByRole("radio", { name: "Франция" })).toBeDisabled();
  await expect(dialog.getByRole("radio", { name: "Болгария" })).toBeEnabled();
  await dialog.getByText("Нидерланды", { exact: true }).click();
  await check("countries");
  await page.evaluate(() => window.failRefresh = true);
  await btn("Обновить данные").click();
  await expect(alert).toContainText("Не удалось связаться");
  await page.evaluate(() => window.failRefresh = false);
  await btn("Обновить данные").click();
  await expect(alert).toHaveCount(0);
  await actions(["premium_add", "premium_refresh", "premium_refresh"]);
  await btn("Устройства 3 из 7").click();
  await expect(dialog).toContainText("Этот ПК");
  await check("devices");
  await page.setViewportSize(compact);
  await check("compact-devices");
  await btn("Отключить Планшет").click();
  await expect(dialog).toContainText("Отключить устройство «Планшет»?");
  await check("compact-revoke");
  await btn("Отмена").click();
  await actions([]);
  await btn("Отключить Ноутбук").click();
  await btn("Отключить устройство").click();
  await expect(alert).toContainText("завершите подключение");
  await expect(btn("Отключить устройство")).toHaveCount(0);
  await btn("Отключить Планшет").click();
  await btn("Отключить устройство").click();
  await expect(btn("Устройства 2 из 7")).toBeVisible();
  await expect(dialog.getByRole("status")).toContainText("Запрос на отключение устройства");
  await expect(btn("Отключить Планшет")).toHaveCount(0);
  await actions(["premium_revoke:local-opaque", "premium_revoke:remote-opaque"]);

  // A rejected preparation never starts a connection. A retry uses the actual selected profile.
  await btn("Страны 58").click();
  await expect(dialog.getByRole("radio", { name: "Нидерланды" })).toBeChecked();
  await check("compact-countries");
  await page.evaluate(() => window.failPrepare = true);
  await btn("Подключиться").click();
  await expect(alert).toContainText("Нет свободных подключений");
  await check("limit");
  await actions(["premium_prepare:nl"]);
  await page.evaluate(() => window.failPrepare = false);
  await btn("Подключиться").click();
  await expect(dialog).toBeHidden();
  await expect.poll(() => page.evaluate(() => window.actions.at(-1))).toBe("connect_profile:amsterdam-amneziawg");
  await actions(["premium_prepare:nl", "close_premium", "connect_profile:amsterdam-amneziawg"]);
  assert.deepEqual(errors, []);
  console.log("Premium UI passed at 1180 and 360 px");
} finally {
  await browser?.close();
  await server.close();
}
