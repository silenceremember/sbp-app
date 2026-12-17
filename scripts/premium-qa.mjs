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
        mockIPC(async (command, args) => {
          if (command.includes("premium")) window.actions.push(command);
          switch (command) {
            case "pick_premium_file": return profile;
            case "open_premium":
              args.events.onmessage({ Ok: profile });
              return;
            case "discard_premium_profile":
            case "close_premium":
            case "take_subscription_link": return;
            case "save_premium_profile": return true;
            case "import_premium_profile":
              if (args.id !== profile.id) throw "premium_profile_expired";
              return demo.call("library");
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
  const page = await browser.newPage({ viewport: { width: 1180, height: 740 }, userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" });
  const errors = [];
  page.on("pageerror", e => { errors.push(e.message); console.error(e.message); });
  page.setDefaultNavigationTimeout(60000);
  page.setDefaultTimeout(15000);
  await page.goto(server.resolvedUrls.local[0]);
  const btn = name => page.getByRole("button", { name, exact: true });
  const dialog = page.getByRole("dialog", { name: "Amnezia Premium" });
  const menu = page.locator("details.configuration-menu > summary");
  const check = async (label) => {
    await expect(dialog).toBeVisible();
    assert(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth));
    const gap = await dialog.locator("h2").evaluate(el => {
      const label = document.createRange();
      label.selectNodeContents(el.lastChild);
      return label.getBoundingClientRect().left - el.querySelector("svg").getBoundingClientRect().right;
    });
    console.log(label, "header icon spacing", gap);
    await dialog.screenshot({path: output + "/" + label + ".png"});
    assert(gap >= 6);
  };
  await menu.click();
  await page.locator(".configuration-menu").getByText("Добавить подписку", { exact: true }).click();
  await page.getByLabel("Ссылка подписки", {exact: true}).fill("vpn://qa-no-account");
  await check("account");
  await btn("Управлять устройствами").click();
  await expect(btn("Добавить на этот ПК")).toBeVisible();
  await check("profile");
  await btn("Сохранить для другого устройства").click();
  await expect(dialog.getByRole("status")).toContainText("Файл сохранён");
  await btn("Открыть файл .conf").click();
  await btn("Отмена").click();
  await btn("Закрыть Amnezia Premium").click();
  await menu.click();
  await page.locator(".configuration-menu").getByText("Amnezia Premium", { exact: true }).click();
  await page.setViewportSize({ width: 360, height: 600 });
  await check("compact");
  await btn("Открыть файл .conf").click();
  await check("compact-profile");
  await btn("Добавить на этот ПК").click();
  await expect(dialog).toBeHidden();
  assert.deepEqual(await page.evaluate(() => window.actions), [
    "open_premium", "save_premium_profile", "pick_premium_file", "discard_premium_profile",
    "close_premium", "pick_premium_file", "import_premium_profile", "close_premium",
  ]);
  assert.deepEqual(errors, []);
  console.log("Premium UI passed at 1180 and 360 px");
} finally {
  await browser?.close();
  await server.close();
}
