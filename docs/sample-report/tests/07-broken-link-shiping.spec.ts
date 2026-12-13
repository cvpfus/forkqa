import { test, expect } from "@playwright/test";

// Found by ForkQA on branch root disk dsk-00000000002aceb9. Run against a fresh copy of the app (BASE_URL, default http://localhost:3000).
test("Broken link: \"Shipping info\" → /shiping (404)", async ({ page }) => {
  await page.goto("/");
  const href = await page.getByRole("link", { name: "Shipping info" }).first().getAttribute("href");
  expect(href).toBeTruthy();
  const res = await page.request.get(new URL(href!, page.url()).toString());
  expect(res.status()).toBeLessThan(400);
});
