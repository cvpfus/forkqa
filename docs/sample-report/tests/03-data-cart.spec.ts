import { test, expect } from "@playwright/test";

// Found by ForkQA on branch n3-mxln4kh6. Run against a fresh copy of the app (BASE_URL, default http://localhost:3000).
test("Empty \"Add to cart\" submission was saved", async ({ page }) => {
  await page.goto("/product/1");
  await page.locator("form[action^=\"/cart/add/\"] >> [name=\"qty\"]").first().fill("");
  await page.locator("form[action^=\"/cart/add/\"] >> button:not([type=button]), input[type=submit] >> nth=0").first().click(); // Add to cart
  await page.waitForLoadState("load");
  // An empty submission should be rejected and keep the user on the form, not be saved.
  expect(new URL(page.url()).pathname).toBe("/product/1");
});
