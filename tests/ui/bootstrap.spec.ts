import { expect, test } from "@playwright/test";

test("a dropped entry request recovers instead of leaving an empty window", async ({
  page,
}) => {
  test.setTimeout(90000);
  let requests = 0;
  await page.route("**/src/main.tsx*", async (route) => {
    requests++;
    if (requests === 1) await route.abort("connectionreset");
    else await route.continue();
  });
  await page.goto("/");
  await expect(page.locator(".app")).toBeVisible({ timeout: 45000 });
  expect(requests).toBe(2);
  await expect
    .poll(() =>
      page.evaluate(() => sessionStorage.getItem("sbp.dev-entry-retries")),
    )
    .toBeNull();
});

test("persistent entry failures offer a retry after the retry limit", async ({
  page,
}) => {
  await page.addInitScript(() =>
    sessionStorage.setItem("sbp.dev-entry-retries", "4"),
  );
  await page.route("**/src/main.tsx*", (route) =>
    route.abort("connectionrefused"),
  );
  await page.goto("/");
  await expect(
    page.getByRole("button", { name: "Повторить загрузку" }),
  ).toBeVisible();
  await expect(page.locator("#root")).toContainText(
    "Не удалось загрузить интерфейс",
  );
});
