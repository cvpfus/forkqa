
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { locatorCode, candidates, resolveOne, targetsFor, TargetError, toLocator } from "../agent/locator.mjs";
import { clickExpr, specFor } from "../dist/report.js";

test("locatorCode renders role + accessible name, scoped locators, ids and test ids", () => {
  assert.equal(locatorCode({ by: "role", role: "button", name: "Remove" }), 'page.getByRole("button", { name: "Remove", exact: true })');
  assert.equal(locatorCode({ by: "testid", testid: "save" }), 'page.getByTestId("save")');
  assert.equal(locatorCode({ by: "id", id: "save" }), "page.locator(\"[id=\\\"save\\\"]\")");
  assert.equal(
    locatorCode({ by: "css-scoped", css: "button.later-btn", scope: { css: "div.card", text: "Wool Socks" } }),
    'page.locator("div.card").filter({ hasText: "Wool Socks" }).locator("button.later-btn")',
  );
  assert.equal(
    locatorCode({ by: "role-scoped", role: "button", name: "Remove", scope: { role: "row", text: "Wool Socks" }, nth: 1 }),
    'page.getByRole("row").filter({ hasText: "Wool Socks" }).getByRole("button", { name: "Remove", exact: true }).nth(1)',
  );
});

test("candidates prefer test id / id, then role + name, then scoped fallbacks, then CSS + nth", () => {
  const named = candidates({ testid: null, id: "go", role: "button", name: "Go", css: "button", cssIndex: 2, scopes: [] });
  assert.deepEqual(named.map((c) => c.by), ["id", "role", "css-nth"]);
  const icon = candidates({ testid: null, id: null, role: "button", name: "", css: "button.later-btn", cssIndex: 1, scopes: [{ role: null, css: "div.card", text: "Wool Socks", innerIndex: 0, innerCount: 1 }] });
  assert.deepEqual(icon.map((c) => c.by), ["css-scoped", "css-nth"]);
  assert.equal(icon[0].scope.text, "Wool Socks");
  const dup = candidates({ role: "button", name: "Remove", css: "button", cssIndex: 0, scopes: [{ role: "listitem", css: "li", text: "Socks", innerIndex: 1, innerCount: 2 }] });
  assert.deepEqual(dup.map((c) => c.by), ["role", "role-scoped", "css-scoped", "css-scoped", "css-nth"]);
  assert.equal(dup[3].nth, 1);
});

test("generated specs reuse the recorded locator verbatim and keep .first() only for legacy CSS selectors", () => {
  const loc = 'page.locator("div.card").filter({ hasText: "Wool Socks" }).locator("button.later-btn")';
  assert.equal(clickExpr(loc), loc);
  assert.equal(clickExpr("#go"), 'page.locator("#go").first()');
  const spec = specFor({ key: "k", kind: "server-error", severity: "high", title: "500", detail: "d", nodeId: "n", shot: null },
    [{ op: "goto", path: "/" }, { op: "click", selector: loc, label: "x", method: "CLICK", action: "/" }], "n1");
  assert.ok(spec.includes("await " + loc + ".click();"), spec);
  assert.ok(!spec.includes(".first().click()"));
});

// ---- browser-backed checks (skipped when Playwright or Chromium is not installed on this machine) ----
const pwDir = ["/workspace/forkqa-shots/tool/node_modules/playwright", "/tmp/fx3/forkqa-report/tests/node_modules/playwright"].find((p) => fs.existsSync(p));
let browser, page;
before(async () => {
  if (!pwDir) return;
  try {
    const { chromium } = await import(pwDir + "/index.mjs");
    browser = await chromium.launch();
    page = await browser.newPage();
  } catch { browser = undefined; }
});
after(async () => { await browser?.close(); });

async function probe(html, selector = "button, [role=button]") {
  await page.setContent(html);
  await page.evaluate((sel) => { let n = 0; document.querySelectorAll(sel).forEach((el) => el.setAttribute("data-fq-probe", "t-" + n++)); }, selector);
  return targetsFor(page, "t-");
}
const icon = '<svg aria-hidden="true" width="8" height="8"><path d="M0 0h8v8z"/></svg>';

test("browser: unique role + name wins; duplicate names are scoped by the row's own text; icon-only buttons use the scoped CSS fallback", { skip: !pwDir }, async (t) => {
  if (!browser) return t.skip("chromium unavailable");
  const r = await probe(`
    <main><button>Checkout</button>
    <ul>
      <li><span>Cocoa Mug</span> <button>Remove</button> <button class="ico">${icon}</button></li>
      <li><span>Wool Socks</span> <button>Remove</button> <button class="ico">${icon}</button></li>
      <li><span>Pine Candle</span> <button>Remove</button> <button class="ico">${icon}</button></li>
    </ul></main>`);
  const all = Object.values(r);
  assert.equal(all.length, 7);
  assert.equal(r["t-0"].locator, 'page.getByRole("button", { name: "Checkout", exact: true })');
  assert.equal(r["t-1"].locator, 'page.getByRole("listitem").filter({ hasText: "Cocoa Mug" }).getByRole("button", { name: "Remove", exact: true })');
  assert.equal(r["t-3"].locator, 'page.getByRole("listitem").filter({ hasText: "Wool Socks" }).getByRole("button", { name: "Remove", exact: true })');
  assert.equal(r["t-2"].locator, 'page.getByRole("listitem").filter({ hasText: "Cocoa Mug" }).locator("button.ico")');
  assert.equal(r["t-4"].locator, 'page.getByRole("listitem").filter({ hasText: "Wool Socks" }).locator("button.ico")');
  assert.equal(r["t-2"].unnamed, true);
  assert.equal(r["t-1"].unnamed, false);
  // every locator matches exactly one element, and probes were cleaned up
  for (const x of all) assert.equal(await toLocator(page, x.locator).count(), 1, x.locator);
  assert.equal(await page.locator("[data-fq-probe]").count(), 0);
});

test("browser: data-testid and id come first", { skip: !pwDir }, async (t) => {
  if (!browser) return t.skip("chromium unavailable");
  const r = await probe('<button id="save-btn">Save</button><button data-testid="del">Delete</button>');
  assert.equal(r["t-0"].locator, "page.locator(\"[id=\\\"save-btn\\\"]\")");
  assert.equal(r["t-1"].locator, 'page.getByTestId("del")');
});

test("browser: replay refuses 0 or 2+ matches instead of clicking the first", { skip: !pwDir }, async (t) => {
  if (!browser) return t.skip("chromium unavailable");
  await page.setContent('<button onclick="window.hit=(window.hit||0)+1">Remove</button><button onclick="window.hit=(window.hit||0)+1">Remove</button>');
  await assert.rejects(resolveOne(page, 'page.getByRole("button", { name: "Remove", exact: true })'), (e) => e instanceof TargetError && e.count === 2 && /ambiguous \(2 matches\)/.test(e.message));
  await assert.rejects(resolveOne(page, 'page.getByRole("button", { name: "Nope", exact: true })', 200), (e) => e instanceof TargetError && e.count === 0 && /not found/.test(e.message));
  const one = await resolveOne(page, 'page.getByRole("button", { name: "Remove", exact: true }).nth(1)');
  await one.click();
  assert.equal(await page.evaluate(() => window.hit), 1);
});
