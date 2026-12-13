import { test, expect } from "@playwright/test";

// Found by ForkQA on branch root disk dsk-00000000002ac34f. Run against a fresh copy of the app (BASE_URL, default http://localhost:3000).
test("Broken link: \"Shipping info\" → /shiping (404)", async ({ page }) => {
  await page.goto("/");
  const res = await page.request.get("/shiping");
  expect(res.status()).toBeLessThan(400);
});
