import { test, expect } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";

// Found by ForkQA on branch root disk dsk-00000000002ad5a7. Run against a fresh copy of the app (BASE_URL, default http://localhost:3000).
test("Accessibility: Buttons must have discernible text", async ({ page }) => {
  await page.goto("/");
  const results = await new AxeBuilder({ page }).withRules(["button-name"]).analyze();
  expect(results.violations.map((v) => v.id)).toEqual([]);
});
