import { test, expect } from "@playwright/test";

// Found by ForkQA on branch n11-mxm0ft96. Run against a fresh copy of the app (BASE_URL, default http://localhost:3000).
test("Server error 500 after clicking \"Remove\"", async ({ page }) => {
  const serverErrors: string[] = [];
  page.on("response", (r) => { if (r.status() >= 500) serverErrors.push(r.status() + " " + r.request().method() + " " + new URL(r.url()).pathname); });
  await page.goto("/product/1");
  await page.locator("form[action^=\"/cart/add/\"] >> [name=\"qty\"]").first().fill("1");
  await page.getByRole("button", { name: "Add to cart", exact: true }).click(); // Add to cart
  await page.waitForLoadState("load");
  await page.goto("/cart");
  await page.getByRole("button", { name: "Remove", exact: true }).click(); // Remove
  await page.waitForLoadState("load");
  expect(serverErrors).toEqual([]);
});
