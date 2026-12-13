import { test, expect } from "@playwright/test";

// Found by ForkQA on branch n2-mxm0ft96. Run against a fresh copy of the app (BASE_URL, default http://localhost:3000).
test("Server error 500 after clicking \"button with no accessible name in \"Wool Socks\"\"", async ({ page }) => {
  const serverErrors: string[] = [];
  page.on("response", (r) => { if (r.status() >= 500) serverErrors.push(r.status() + " " + r.request().method() + " " + new URL(r.url()).pathname); });
  await page.goto("/");
  page.on("dialog", (d) => d.accept());
  await page.locator("div.card").filter({ hasText: "Wool Socks" }).locator("button.later-btn").click(); // button with no accessible name in "Wool Socks" (JS-only button)
  await page.waitForLoadState("networkidle");
  expect(serverErrors).toEqual([]);
});
