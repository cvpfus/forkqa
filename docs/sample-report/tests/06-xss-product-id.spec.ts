import { test, expect } from "@playwright/test";

// Found by ForkQA on branch n10-mxm0ft96. Run against a fresh copy of the app (BASE_URL, default http://localhost:3000).
test("User input rendered as live HTML (XSS)", async ({ page }) => {
  await page.goto("/product/1");
  await page.locator("form[action^=\"/product/\"][action$=\"/review\"] >> [name=\"name\"]").first().fill("<b data-forkqa-xss>forkqa</b>");
  await page.locator("form[action^=\"/product/\"][action$=\"/review\"] >> [name=\"body\"]").first().fill("<b data-forkqa-xss>forkqa</b>");
  await page.getByRole("button", { name: "Post review", exact: true }).click(); // Post review
  await page.waitForLoadState("load");
  await expect(page.locator("[data-forkqa-xss]")).toHaveCount(0);
});
