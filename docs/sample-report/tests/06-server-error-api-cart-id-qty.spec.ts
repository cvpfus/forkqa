import { test, expect } from "@playwright/test";

// Found by ForkQA on branch n10-mxlwnht5. Run against a fresh copy of the app (BASE_URL, default http://localhost:3000).
test("Server error 500 after clicking \"Decrease quantity of Cocoa Mug\"", async ({ page }) => {
  const serverErrors: string[] = [];
  page.on("response", (r) => { if (r.status() >= 500) serverErrors.push(r.status() + " " + r.request().method() + " " + new URL(r.url()).pathname); });
  await page.goto("/product/1");
  await page.locator("form[action^=\"/cart/add/\"] >> [name=\"qty\"]").first().fill("1");
  await page.locator("form[action^=\"/cart/add/\"] >> button:not([type=button]), input[type=submit] >> nth=0").first().click(); // Add to cart
  await page.waitForLoadState("load");
  await page.goto("/cart");
  page.on("dialog", (d) => d.accept());
  await page.locator("button[aria-label=\"Decrease quantity of Cocoa Mug\"]").first().click(); // Decrease quantity of Cocoa Mug (JS-only button)
  await page.waitForLoadState("networkidle");
  expect(serverErrors).toEqual([]);
});
