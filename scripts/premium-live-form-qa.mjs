// Opt-in check against the public sign-in page. No subscription, account
// cookies or submission. Disable networking before inserting the test field.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { chromium } from "@playwright/test";

const fill = await readFile(new URL("../src-tauri/src/premium_login.js", import.meta.url), "utf8");
const origin = "https://cp.amnezia.org";
const field = 'form input[placeholder^="vpn://"]';
const dummy = "vpn://dummy-offline-form-test";
const browser = await chromium.launch({ channel: "msedge", headless: true });
try {
  for (const [width, height] of [[960, 720], [370, 480]]) {
    const ctx = await browser.newContext({ viewport: { width, height }, serviceWorkers: "block" });
    try {
      const page = await ctx.newPage();
      // Match the native WebView PageLoadEvent::Finished after hydration starts.
      await page.goto(origin + "/ru", { waitUntil: "load" });
      await page.locator(field).waitFor({ state: "visible", timeout: 15000 });
      await ctx.route("**/*", route => route.abort());
      await ctx.setOffline(true);
      const url = new URL(page.url());
      assert.equal(url.origin, origin);
      assert.equal(url.pathname, "/ru/login");
      const initial = await page.evaluate(selector => {
        window.submissions = 0;
        document.addEventListener("submit", event => {
          window.submissions++;
          event.preventDefault();
        }, true);
        const input = document.querySelector(selector);
        return { empty: !input.value, checks: [...input.form.querySelectorAll("input[type=checkbox]")].map(el => el.checked) };
      }, field);
      assert.equal(initial.empty, true);
      await page.evaluate("(" + fill + ")(" + JSON.stringify(dummy) + ")");
      // React may replace a controlled input in the next render.
      await page.waitForTimeout(500);
      const result = await page.evaluate(({ selector, value }) => {
        const input = document.querySelector(selector);
        return {
          filled: input.value === value,
          masked: getComputedStyle(input).webkitTextSecurity === "disc",
          checks: [...input.form.querySelectorAll("input[type=checkbox]")].map(el => el.checked),
          submissions: window.submissions,
        };
      }, { selector: field, value: dummy });
      assert.deepEqual(result, { filled: true, masked: true, checks: initial.checks, submissions: 0 });
      console.log("OK Amnezia public login", width, height);
    } finally {
      await ctx.close();
    }
  }
} finally {
  await browser.close();
}
