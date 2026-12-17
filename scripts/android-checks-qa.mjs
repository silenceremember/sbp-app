// Android touch layout, mocked Tauri bridge. No account or phone required.
import { chromium, expect } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import { createServer } from "vite";
import assert from "node:assert/strict";

const output = "artifacts/android-checks";
await mkdir(output, { recursive: true });
process.env.VITE_SBP_DEMO = "0";
const server = await createServer({
  cacheDir: output + "/vite",
  server: { host: "127.0.0.1", port: 0, strictPort: false, hmr: false, watch: null },
  plugins: [{
    name: "test-android-checks",
    enforce: "pre",
    transform(source, id) {
      if (!id.replaceAll("\\", "/").endsWith("/src/main.tsx")) return;
      return `
        import { mockIPC, mockWindows } from "@tauri-apps/api/mocks";
        import { demo } from "./demo";
        window.isTauri = true;
        window.checks = [];
        mockWindows("main");
        const result = async (id, kind) => {
          window.checks.push({ id, kind });
          await new Promise(resolve => setTimeout(resolve, 66));
          return {
            kind, ok: true, error: null, latency_ms: 54, mbps: kind === "speed" ? 36.2 : null,
            tested_at: Math.floor(Date.now() / 1000), bytes: kind === "speed" ? 1048576 : 0,
          };
        };
        mockIPC(async (command, args) => {
          if (command.startsWith("plugin:")) return false;
          if (["engine_events", "traffic_events", "active_connections"].includes(command)) return [];
          if (command === "test_profile") return result(args.id, args.kind);
          if (command === "test_https_batch") {
            for (const id of args.profiles)
              args.events.onmessage({ id, result: await result(id, "delay") });
            return;
          }
          return demo.call(command, args);
        }, { shouldMockEvents: true });
      ` + source;
    },
  }],
});

let browser;
try {
  await server.listen();
  browser = await chromium.launch();
  const page = await browser.newPage({
    viewport: { width: 320, height: 640 }, isMobile: true, hasTouch: true,
    userAgent: "Mozilla/5.0 (Linux; Android 14; Mobile; wv) AppleWebKit/537.36 Chrome/133.0.0.0 Mobile Safari/537.36",
  });
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  page.setDefaultTimeout(10000);
  page.setDefaultNavigationTimeout(60000);
  await page.goto(server.resolvedUrls.local[0]);
  const group = page.locator(".subscription-row").first();
  const pulse = group.locator(".group-check");
  const arrow = group.locator(".group-check-toggle");
  const row = page.locator(".server-entry").first();
  const dialog = page.getByRole("dialog");
  const screenshot = name => page.screenshot({path: output + "/" + name + ".png"});
  const open = async () => {
    await page.locator(".app.android:not(.compact-desktop) .profile-strip").tap();
    await expect(pulse).toBeVisible();
    await page.waitForTimeout(300);
  };
  await open();
  await screenshot("initial");
  const before = await pulse.boundingBox();
  await pulse.tap();
  await expect(group.locator("[role=progressbar]")).toBeVisible();
  const during = await pulse.boundingBox();
  assert.ok(Math.abs(before.x - during.x) < 1 && Math.abs(before.y - during.y) < 1,
    "The stop control must remain in the same position as the start control");
  await screenshot("running");
  await expect(arrow).toBeEnabled();
  await arrow.tap();
  await screenshot("menu");
  await page.getByRole("menuitem", { name: "Скорость загрузки" }).tap();
  await screenshot("confirm");
  await dialog.getByRole("button", { name: "Начать замер" }).tap();
  await expect(group.locator("[role=progressbar]")).toBeVisible();
  await expect(arrow).toBeEnabled();
  const requests = await page.evaluate(() => window.checks);
  const tested = kind => requests.filter(c => c.kind === kind).map(c => c.id).sort();
  assert.equal(tested("delay").length, 9);
  assert.deepEqual(tested("speed"), tested("delay"));
  for (const width of [320, 360, 412, 540, 700]) {
    await page.setViewportSize({ width, height: 680 });
    await page.waitForTimeout(180);
    await screenshot("results-" + width);
    const collisions = await page.locator(".subscription-band").evaluateAll(groups => groups.flatMap(group => {
      const blocks = Array.from(group.querySelectorAll(".tree-toggle strong, .section-kind, .group-details > *, .group-actions"))
        .map(item => item.getBoundingClientRect()).filter(rect => rect.width > 0);
      return blocks.filter((a, i) => a.right > window.innerWidth || a.left < 0 ||
        blocks.slice(i + 1).some(b => Math.min(a.bottom, b.bottom) > Math.max(a.top, b.top) &&
          Math.min(a.right, b.right) > Math.max(a.left, b.left)));
    }));
    assert.equal(collisions.length, 0, "Group control or metadata overlap at " + width);
    await expect(group.locator(".tree-toggle strong")).toHaveText("Основная");
    assert.ok(await group.locator(".tree-toggle strong").evaluate(e => e.scrollWidth <= e.clientWidth));
    await expect(row.locator('[data-test-kind="delay"]')).toBeVisible();
    await expect(row.locator('[data-test-kind="speed"]')).toBeVisible();
    await expect(row.locator('[data-test-kind="delay"]')).toContainText("54 мс");
    await expect(row.locator('[data-test-kind="speed"]')).toContainText("36,2 Mbps");
  }
  await page.setViewportSize({ width: 320, height: 640 });
  await row.locator(".server-measurements .protocol-readings-trigger").tap();
  await expect(dialog.locator(".protocol-reading")).toHaveCount(3);
  await screenshot("protocols");
  await page.reload();
  await open();
  await expect(row.locator('[data-test-kind="speed"]')).toContainText("36,2 Mbps");
  assert.deepEqual(await page.evaluate(() => window.checks), []);
  assert.deepEqual(errors, []);
  console.log("Android group checks passed");
} finally {
  await browser?.close();
  await server.close();
}
