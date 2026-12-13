import { test, expect } from "@playwright/test";

// Found by ForkQA on branch n11-mxln7t5l. Run against a fresh copy of the app (BASE_URL, default http://localhost:3000).
test("Server error 500 after clicking \"Remove\"", async ({ page }) => {
  const serverErrors: string[] = [];
  page.on("response", (r) => { if (r.status() >= 500) serverErrors.push(r.status() + " " + r.request().method() + " " + new URL(r.url()).pathname); });
  await page.goto("/product/1");
  await page.locator("form[action^=\"/cart/add/\"] >> [name=\"qty\"]").first().fill("1");
  await page.locator("form[action^=\"/cart/add/\"] >> button:not([type=button]), input[type=submit] >> nth=0").first().click(); // Add to cart
  await page.waitForLoadState("load");
  await page.goto("/cart");
  await page.locator("form[action^=\"/cart/delete/\"] >> button:not([type=button]), input[type=submit] >> nth=0").first().click(); // Remove
  await page.waitForLoadState("load");
  expect(serverErrors).toEqual([]);
});
