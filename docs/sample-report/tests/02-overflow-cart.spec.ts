import { test, expect } from "@playwright/test";

// Found by ForkQA on branch root disk dsk-00000000002ac34f. Run against a fresh copy of the app (BASE_URL, default http://localhost:3000).
test("Mobile: \"Checkout\" is pushed off-screen at 375px", async ({ page }) => {
  await page.goto("/cart");
  await page.setViewportSize({ width: 375, height: 812 });
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(1);
});
