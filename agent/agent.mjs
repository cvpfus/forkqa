// ForkQA sandbox agent. Runs inside an Archil sandbox with the run disk (or one of its
// branches) mounted at /mnt/archil. One invocation explores one node of the state tree:
//   mode "root":   crawl the app, run detectors on every page, list risky actions.
//   mode "action": replay one risky action on this branch's private copy of the app + DB.
//   mode "verify": replay a bug and run the repro specs before and after applying a candidate fix.
// Either way it ends by stopping the app and checkpointing the disk so children can branch.
import { spawn, execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { targetsFor, resolveOne, TargetError } from "./locator.mjs";

const ROOT = "/mnt/archil";
const PW = ROOT + "/pw/node_modules";
const { chromium } = await import(PW + "/playwright/index.mjs");
const axeSource = fs.readFileSync(PW + "/axe-core/axe.min.js", "utf8");

const job = JSON.parse(Buffer.from(process.argv[2], "base64").toString("utf8"));
const APP = ROOT + "/app";
const FQ = ROOT + "/forkqa";
const OUT = `${FQ}/out/${job.nodeId}`;
const STATE = FQ + "/storage-state.json";
const BASE = `http://localhost:${job.port}`;
const XSS_ATTR = "data-forkqa-xss";
const XSS = `<b ${XSS_ATTR}>forkqa</b>`;
const DESKTOP = { width: 1280, height: 800 };
const MOBILE = { width: 375, height: 812 };
fs.mkdirSync(OUT, { recursive: true });

const t0 = Date.now();
const timings = {};
const lap = (k) => (timings[k] = Date.now() - t0);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const norm = (u) => { const x = new URL(u, BASE); return x.pathname.replace(/\/\d+(?=\/|$)/g, "/:id"); };
const sigOf = (f) => `${f.method} ${f.action.replace(/\/\d+(?=\/|$)/g, "/:id")} "${f.label}"`;

// ---------- findings ----------
const findings = [];
const seen = new Set(job.knownKeys || []);
let shotN = 0;
async function shot(page, label) {
  const file = `${OUT}/${++shotN}-${label.replace(/[^a-z0-9-]/gi, "_").slice(0, 40)}.jpg`;
  try { await page.screenshot({ path: file, type: "jpeg", quality: 72 }); return path.relative(ROOT, file); } catch { return null; }
}
const noShots = job.mode === "verify"; // verify only needs the keys, not evidence
async function report(f, page, highlight) {
  if (seen.has(f.key)) return;
  seen.add(f.key);
  let shotPath = f.shot ?? null;
  if (page && !f.shot && !noShots) {
    if (highlight) await page.evaluate(([sel, href]) => {
      const el = href ? [...document.querySelectorAll("a[href]")].find((a) => a.href === href) : document.querySelector(sel);
      if (el) { el.style.outline = "4px solid #ef4444"; el.style.outlineOffset = "2px"; el.scrollIntoView({ block: "center" }); window.scrollTo(0, window.scrollY); }
    }, highlight).catch(() => {});
    shotPath = await shot(page, f.kind);
    if (highlight) await page.evaluate(() => document.querySelectorAll("[style*=outline]").forEach((e) => { e.style.outline = ""; })).catch(() => {});
  }
  findings.push({ nodeId: job.nodeId, at: Date.now() - t0, url: page ? norm(page.url()) : undefined, rawPath: page ? new URL(page.url()).pathname + new URL(page.url()).search : undefined, ...f, shot: shotPath });
}

// ---------- app process ----------
let app = null, appLog = "", appExited = true;
function startApp() {
  appExited = false;
  app = spawn("bash", ["-c", job.start], { cwd: APP, env: { ...process.env, PORT: String(job.port) }, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  app.stdout.on("data", (d) => (appLog += d));
  app.stderr.on("data", (d) => (appLog += d));
  app.on("exit", () => (appExited = true));
}
startApp();
async function waitForApp() {
  for (let i = 0; i < 150; i++) {
    if (appExited) throw new Error("app exited: " + appLog.slice(-800));
    try { await fetch(BASE + "/"); return; } catch {}
    await sleep(200);
  }
  throw new Error("app did not answer on " + BASE + ": " + appLog.slice(-800));
}
async function stopApp() {
  try { process.kill(-app.pid, "SIGTERM"); } catch {}
  for (let i = 0; i < 30 && !appExited; i++) await sleep(100);
  if (!appExited) try { process.kill(-app.pid, "SIGKILL"); } catch {}
}

// ---------- sqlite snapshot (data-integrity detector) ----------
function findDbs(dir, depth = 0, out = []) {
  if (depth > 3) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === "node_modules" || e.name.startsWith(".")) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) findDbs(p, depth + 1, out);
    else if (/\.(db|sqlite3?)$/i.test(e.name)) out.push(p);
  }
  return out;
}
function dbCounts() {
  const counts = {};
  for (const file of findDbs(APP)) {
    try {
      const db = new DatabaseSync(file, { readOnly: true });
      for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all())
        counts[`${path.relative(APP, file)}:${name}`] = db.prepare(`SELECT count(*) c FROM "${name}"`).get().c;
      db.close();
    } catch {}
  }
  return counts;
}
function lastRow(key) {
  const [file, table] = key.split(":");
  try { const db = new DatabaseSync(path.join(APP, file), { readOnly: true }); const r = db.prepare(`SELECT * FROM "${table}" ORDER BY rowid DESC LIMIT 1`).get(); db.close(); return r; } catch { return null; }
}

// ---------- detectors ----------
let ctx;
const linkStatus = new Map();
let inActionLabel = null;
function watch(page) {
  page.on("console", (m) => { if (m.type() === "error" && !/^Failed to load resource/.test(m.text())) report({ kind: "console", severity: "medium", title: "Console error", detail: m.text().slice(0, 300), key: `console|${norm(page.url())}|${m.text().slice(0, 80)}` }, null); });
  page.on("pageerror", (e) => report({ kind: "exception", severity: "high", title: "Uncaught JavaScript exception", detail: String(e).slice(0, 300), key: `exception|${norm(page.url())}|${String(e).slice(0, 80)}` }, null));
  page.on("response", (r) => {
    const s = r.status(), req = r.request();
    if (req.resourceType() === "document" && req.frame() === page.mainFrame()) { lastDoc = { status: s, method: req.method() }; }
    if (s >= 500) pending5xx.push({ status: s, method: req.method(), path: norm(r.url()), raw: new URL(r.url()).pathname });
    else if (s >= 400 && req.method() === "GET" && req.resourceType() !== "document")
      report({ kind: "http", severity: "medium", title: `Asset failed to load (${s})`, detail: `GET ${new URL(r.url()).pathname} returned ${s}`, key: `http|${norm(r.url())}` }, null);
  });
}
const pending5xx = [];
let preClickShot = null; // screenshot of the control we are about to click, used for server errors
let lastDoc = { status: 200, method: "GET" };
async function flush5xx(page) {
  while (pending5xx.length) {
    const e = pending5xx.shift();
    await report({ kind: "server-error", severity: "high", title: `Server error ${e.status}${inActionLabel ? ` after clicking "${inActionLabel}"` : ""}`, detail: `${e.method} ${e.raw} returned HTTP ${e.status}.`, key: `5xx|${e.method} ${e.path}`, status: e.status, method: e.method, reqPath: e.path, shot: preClickShot ?? undefined }, page);
  }
}

async function analyze(page) {
  await flush5xx(page);
  // stored / reflected XSS probe rendered as a live element
  if (await page.locator(`[${XSS_ATTR}]`).count())
    await report({ kind: "xss", severity: "high", title: "User input rendered as live HTML (XSS)", detail: `The probe ${XSS} came back as a real element on ${norm(page.url())} instead of escaped text.`, key: `xss|${norm(page.url())}` }, page, [`[${XSS_ATTR}]`]);
  // axe-core, serious + critical only (skipped on error pages: a bare 500 body is not a design problem)
  if (lastDoc.status < 400) try {
    await page.addScriptTag({ content: axeSource });
    const res = await page.evaluate(() => window.axe.run(document, { resultTypes: ["violations"] }));
    for (const v of res.violations.filter((v) => v.impact === "serious" || v.impact === "critical")) {
      const target = v.nodes[0]?.target?.join(" ");
      await report({ kind: "a11y", severity: v.impact === "critical" ? "high" : "medium", title: `Accessibility: ${v.help}`, detail: `axe rule "${v.id}" (${v.impact}) fails on ${v.nodes.length} element(s): ${v.nodes.slice(0, 3).map((n) => n.target.join(" ")).join(", ")}`, rule: v.id, target, key: `a11y|${v.id}|${norm(page.url())}` }, page, [target]);
    }
  } catch (e) { /* axe can fail on odd pages; not fatal */ }
  // horizontal overflow at a phone viewport
  await page.setViewportSize(MOBILE);
  await sleep(120);
  const ov = await page.evaluate(() => {
    const vw = document.documentElement.clientWidth, sw = document.documentElement.scrollWidth;
    if (sw <= vw + 1) return null;
    const desc = (el) => el.tagName.toLowerCase() + (el.id ? "#" + el.id : "") + [...el.classList].map((c) => "." + c).join("");
    let culprit = null;
    for (const el of document.body.querySelectorAll("*")) {
      const r = el.getBoundingClientRect();
      if (r.width && r.right > vw + 1 && (!el.parentElement || el.parentElement.getBoundingClientRect().right <= vw + 1)) { culprit = el; break; }
    }
    const hidden = [...document.querySelectorAll("button, a, input[type=submit]")].filter((el) => { const r = el.getBoundingClientRect(); return r.width && r.right > vw + 1; }).map((el) => (el.textContent || el.value || "").trim()).filter(Boolean).slice(0, 4);
    return { vw, sw, culprit: culprit ? desc(culprit) : null, hidden };
  });
  if (ov) await report({ kind: "overflow", severity: ov.hidden.length ? "high" : "medium", title: ov.hidden.length ? `Mobile: "${ov.hidden[0]}" is pushed off-screen at 375px` : "Mobile: page scrolls sideways at 375px", detail: `Content is ${ov.sw}px wide in a ${ov.vw}px viewport${ov.culprit ? `; first overflowing element: ${ov.culprit}` : ""}${ov.hidden.length ? `; clipped controls: ${ov.hidden.join(", ")}` : ""}.`, viewport: MOBILE, target: ov.culprit, key: `overflow|${norm(page.url())}` }, page, ov.culprit ? [ov.culprit] : null);
  await page.setViewportSize(DESKTOP);
  // broken links (same origin)
  const anchors = await page.$$eval("a[href]", (as) => as.map((a) => ({ href: a.href, text: (a.textContent || "").trim().slice(0, 60) })));
  const ok = [];
  for (const { href, text } of anchors) {
    const u = new URL(href);
    if (u.origin !== new URL(BASE).origin) continue;
    u.hash = "";
    if (!linkStatus.has(u.href)) { let s = 0; try { s = (await ctx.request.get(u.href)).status(); } catch {} linkStatus.set(u.href, s); }
    const s = linkStatus.get(u.href);
    if (s === 0 || s >= 400) await report({ kind: "broken-link", severity: "medium", title: `Broken link: "${text}" → ${u.pathname} (${s || "no response"})`, detail: `The link "${text}" on ${norm(page.url())} points to ${u.pathname}, which returns ${s || "no response"}.`, href: u.pathname, linkText: text, status: s, key: `broken-link|${u.pathname}` }, page, [null, u.href]);
    else ok.push(u.href);
  }
  return ok;
}

async function listForms(page) {
  const forms = await page.$$eval("form", (fs) => fs.map((f, index) => {
    const actionAttr = f.getAttribute("action");
    const btn = f.querySelector("button:not([type=button]), input[type=submit]");
    return {
      index, actionAttr, submitProbe: btn ? btn.setAttribute("data-fq-probe", "form-" + index) : null,
      action: new URL(actionAttr || location.href, location.href).pathname,
      method: (f.getAttribute("method") || "GET").toUpperCase(),
      label: ((btn && (btn.textContent || btn.value)) || "Submit").trim(),
      fields: [...f.querySelectorAll("input, textarea, select")].filter((e) => e.name && !["submit", "button", "image", "reset"].includes(e.type)).map((e) => ({ name: e.name, tag: e.tagName.toLowerCase(), type: (e.type || "").toLowerCase(), value: e.value })),
    };
  }));
  const targets = await targetsFor(page, "form-");
  const pagePath = new URL(page.url()).pathname + new URL(page.url()).search;
  return forms.map((f) => {
    let submitSel = "";
    const unique = f.actionAttr !== null && forms.filter((g) => g.actionAttr === f.actionAttr).length === 1;
    let formSel = unique ? `form[action="${f.actionAttr}"]` : `form >> nth=${f.index}`;
    // Ids in the action (e.g. /cart/delete/7) change between runs; match on the stable prefix/suffix instead.
    const idm = unique && f.actionAttr.match(/^(.*?\/)\d+(\/.*)?$/);
    if (idm) formSel = `form[action^="${idm[1]}"]${idm[2] ? `[action$="${idm[2]}"]` : ""}`;
    const submitLoc = targets["form-" + f.index]?.locator;
    if (submitLoc) submitSel = submitLoc;
    if (!submitLoc) submitSel = formSel + " >> button:not([type=button]), input[type=submit] >> nth=0";
    const risky = f.method !== "GET" || /delete|remove|destroy|clear|checkout|buy|pay|order|cancel|reset/i.test(f.label);
    return { ...f, pagePath, formSel, submitSel, submitLoc: submitLoc ?? null, risky, signature: sigOf(f) };
  });
}

// ---------- JS-only actions (buttons / [onclick] / role=button outside a form submit) ----------
// Heuristic: every visible, enabled click target that is not a real link and not a form submit control
// is a candidate. We cannot know without clicking whether it mutates state, and clicking on the shared
// disk would pollute it, so each candidate gets its own branch. The click itself then measures the effect
// (non-GET request or DOM change); only branches that changed something are explored further.
const RISKY_LABEL = /delete|remove|destroy|clear|checkout|buy|pay|order|cancel|reset|decrease|increase|minus|plus|add|save|submit|confirm|like|vote|subscribe|empty|archive|[−+]/i;
const UI_ONLY_LABEL = /^(close|dismiss|menu|toggle|expand|collapse|show|hide|open|more|skip|back|next|prev|previous|search)\b/i;
async function listJsActions(page) {
  const pagePath = new URL(page.url()).pathname + new URL(page.url()).search;
  const found = await page.evaluate(() => {
    const clean = (s) => (s || "").replace(/\s+/g, " ").trim();
    const out = [];
    for (const el of document.querySelectorAll("button, [role=button], [onclick], input[type=button]")) {
      const tag = el.tagName.toLowerCase();
      const type = (el.getAttribute("type") || "").toLowerCase();
      if (el.disabled || el.getAttribute("aria-disabled") === "true") continue;
      const href = el.getAttribute("href");
      if (tag === "a" && href && !href.startsWith("#") && !/^javascript:/i.test(href)) continue; // real navigation
      if (el.closest("form") && ((tag === "button" && type !== "button") || (tag === "input" && type !== "button"))) continue; // form submit
      if (el.hasAttribute("aria-expanded") || el.hasAttribute("aria-haspopup") || el.getAttribute("role") === "tab") continue; // pure UI toggles
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height) continue;
      const probe = "js-" + out.length;
      el.setAttribute("data-fq-probe", probe);
      const text = clean(el.getAttribute("aria-label") || el.textContent || el.value || el.title);
      out.push({ text, probe, tag });
    }
    return out;
  });
  const targets = await targetsFor(page, "js-");
  const kept = [];
  for (const f of found) {
    const t = targets[f.probe];
    if (!t || !t.locator) continue;
    // An icon-only button has no accessible name. It is still explored through its scoped fallback,
    // and it is reported as an accessibility problem.
    const where = t.described.scopes.find((x) => x.text)?.text;
    const label = f.text || `${f.tag} with no accessible name${where ? ` in "${where}"` : ""}`;
    if (UI_ONLY_LABEL.test(label) && !RISKY_LABEL.test(label)) continue;
    kept.push({
      index: -1, actionAttr: null, action: pagePath, method: "CLICK", label, fields: [], pagePath,
      formSel: "", submitSel: t.locator, locator: t.locator, locatedBy: t.by, unnamed: !f.text, risky: true, js: true, labelRisky: RISKY_LABEL.test(label),
      // Identical buttons (one per row) are different actions, so the locator is part of the signature.
      signature: `CLICK "${label}" ${t.locator} @${pagePath.split("?")[0].replace(/\/\d+(?=\/|$)/g, "/:id")}`,
    });
  }
  return kept;
}

// Icon-only buttons without an accessible name: still explored, but reported as an accessibility warning.
async function reportUnnamed(page, actions) {
  const bad = actions.filter((a) => a.unnamed);
  if (findings.some((f) => f.rule === "button-name" && f.url === norm(page.url()))) return; // axe-core already reported it
  if (!bad.length) return;
  await report({ kind: "a11y", severity: "medium", title: "Accessibility: " + bad.length + " button" + (bad.length > 1 ? "s" : "") + " without an accessible name", detail: "These click targets have no text, aria-label or title, so a screen reader announces only 'button': " + bad.map((a) => a.locator).join("; ") + ". ForkQA still explores them through a scoped fallback locator.", rule: "button-name", key: "a11y|button-name|" + norm(page.url()), locators: bad.map((a) => a.locator) }, page);
}
function valueFor(field, variant) {
  if (variant === "empty") return "";
  const t = field.type;
  const valid = t === "email" ? "qa@forkqa.dev" : t === "number" || t === "range" ? "1" : t === "tel" ? "5550100" : t === "url" ? "https://example.com" : t === "date" ? "2026-12-24"
    : /name/i.test(field.name) ? "Ava Tester" : field.tag === "textarea" ? "Lovely product, would buy again." : "forkqa test";
  if (variant === "xss" && !["email", "number", "range", "tel", "url", "date"].includes(t)) return XSS;
  return valid;
}
// ---------- verify (auto-fix) ----------
const stripAnsi = (s) => String(s ?? "").replace(/\u001b\[[0-9;]*m/g, "");
// A click step names its target with a locator expression ("page.getByRole(...)"). It must match exactly
// one element; otherwise the step fails loudly instead of clicking .first() of several.
async function clickTarget(page, selector) {
  if (/^page\./.test(selector)) return resolveOne(page, selector, 5000);
  const loc = page.locator(selector);
  await loc.first().waitFor({ state: "attached", timeout: 5000 }).catch(() => {});
  const n = await loc.count();
  if (n !== 1) throw new TargetError(n, selector);
  return loc;
}
async function replay(page, steps) {
  for (const s of steps) {
    if (s.op === "goto") await page.goto(BASE + s.path, { waitUntil: "load" });
    else if (s.op === "fill") await page.locator(s.selector).first().fill(s.value, { timeout: 5000 });
    else if (s.op === "click") { await (await clickTarget(page, s.selector)).click({ timeout: 5000 }); await page.waitForLoadState("load").catch(() => {}); await sleep(s.method === "CLICK" ? 600 : 150); await page.waitForLoadState("load").catch(() => {}); }
  }
}
function parsePlaywrightJson(j) {
  const out = {};
  const walk = (suite, file) => {
    for (const sp of suite.specs || []) {
      const r = sp.tests?.[0]?.results?.at(-1);
      out[path.basename(sp.file || file || "")] = { ok: !!sp.ok, status: r?.status ?? "unknown", error: stripAnsi(r?.error?.message || "").slice(0, 700) };
    }
    for (const c of suite.suites || []) walk(c, suite.file || file);
  };
  for (const s of j.suites || []) walk(s, s.file);
  return out;
}
// Each repro spec runs on the same database state: the snapshot taken before the specs start is restored
// (app stopped, files copied back, app restarted) before every spec. Specs click exact locators now, so a
// row left behind by an earlier spec would make a locator ambiguous instead of being hidden by .first().
async function runSpecs(label) {
  const dir = `${ROOT}/pw/specs`;
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".spec.ts")).sort();
  const snap = `/tmp/forkqa-specbak-${label}`;
  fs.rmSync(snap, { recursive: true, force: true }); fs.mkdirSync(snap, { recursive: true });
  const dbs = findDbs(APP);
  dbs.forEach((f, i) => fs.copyFileSync(f, `${snap}/${i}`));
  const all = {};
  for (const [k, file] of files.entries()) {
    if (k > 0) {
      await stopApp();
      dbs.forEach((f, i) => { fs.copyFileSync(`${snap}/${i}`, f); for (const x of ["-journal", "-wal", "-shm"]) fs.rmSync(f + x, { force: true }); });
      startApp();
      await waitForApp();
    }
    const out = `/tmp/pw-${label}-${k}.json`;
    let stderr = "";
    try {
      execSync(`cd ${ROOT}/pw && npx playwright test -c specs/playwright.config.ts ${file} --reporter=json`, { env: { ...process.env, BASE_URL: BASE, PLAYWRIGHT_JSON_OUTPUT_NAME: out, CI: "1" }, stdio: "pipe", timeout: 60000 });
    } catch (e) { stderr = String(e.stderr || ""); }
    try { Object.assign(all, parsePlaywrightJson(JSON.parse(fs.readFileSync(out, "utf8")))); }
    catch { all[file] = { ok: false, status: "error", error: stripAnsi(stderr).slice(-700) }; }
  }
  return all;
}
async function phase(label) {
  const c = await browser.newContext({ viewport: job.mobile ? MOBILE : DESKTOP });
  ctx = c; linkStatus.clear(); seen.clear(); pending5xx.length = 0;
  const p = await c.newPage();
  p.on("dialog", (d) => d.accept().catch(() => {}));
  watch(p);
  const from = findings.length;
  let replayError = null;
  try { await replay(p, job.steps); } catch (e) { replayError = String(e).split("\n")[0].slice(0, 300); }
  if (job.mobile) { await p.setViewportSize(MOBILE); await sleep(120); }
  await p.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
  const shotPath = await shot(p, label);
  try { await analyze(p); } catch {}
  const keys = findings.slice(from).map((f) => f.key);
  findings.length = from;
  await c.close();
  const specs = await runSpecs(label);
  return { shot: shotPath, keys, specs, replayError, url: p.url() };
}
async function runVerify() {
  const bak = "/tmp/forkqa-dbbak";
  fs.mkdirSync(bak, { recursive: true });
  const dbs = findDbs(APP);
  dbs.forEach((f, i) => fs.copyFileSync(f, `${bak}/${i}`));
  if (!job.skipBefore) result.before = await phase("before");
  lap("before");
  await stopApp();
  dbs.forEach((f, i) => { fs.copyFileSync(`${bak}/${i}`, f); for (const x of ["-journal", "-wal", "-shm"]) fs.rmSync(f + x, { force: true }); });
  execSync(`cp -a ${FQ}/fix/files/. ${APP}/`);
  appLog = "";
  startApp();
  await waitForApp();
  result.after = await phase("after");
  lap("after");
}

// ---------- main ----------
const result = { nodeId: job.nodeId, mode: job.mode, findings, timings };
let browser;
try {
  await waitForApp(); lap("appReady");
  browser = await chromium.launch(); lap("browserReady");
  ctx = await browser.newContext({ viewport: DESKTOP, storageState: fs.existsSync(STATE) ? STATE : undefined });
  const page = await ctx.newPage();
  watch(page);
  page.on("dialog", (d) => d.accept().catch(() => {}));
  const mutations = [];
  page.on("request", (r) => { if (!["GET", "HEAD", "OPTIONS"].includes(r.method())) mutations.push(`${r.method()} ${norm(r.url())}`); });
  const domSig = () => page.evaluate(() => (document.body ? document.body.innerHTML.length + ":" + document.body.innerText.length : "")).catch(() => "");
  let domBefore = null, domAfter = null, lastClickJs = false;
  if (job.mode === "verify") {
    await runVerify();
  } else if (job.mode === "root") {
    const queue = [BASE + "/"], visited = new Set(), actions = new Map(), pages = [];
    while (queue.length && pages.length < (job.maxPages || 12)) {
      const u = queue.shift();
      const key = norm(u) + (new URL(u).search ? "?q" : "");
      if (visited.has(key)) continue;
      visited.add(key);
      const resp = await page.goto(u, { waitUntil: "load" }).catch(() => null);
      pages.push({ path: new URL(u).pathname + new URL(u).search, status: resp?.status() ?? 0 });
      for (const l of await analyze(page)) queue.push(l);
      for (const f of await listForms(page)) {
        if (f.risky) { if (!actions.has(f.signature)) actions.set(f.signature, f); }
        else { const q = new URLSearchParams(); for (const fl of f.fields) q.set(fl.name, fl.type === "hidden" ? fl.value : valueFor(fl, "valid")); queue.push(BASE + f.action + "?" + q); }
      }
      const js = await listJsActions(page);
      await reportUnnamed(page, js);
      for (const j of js) if (!actions.has(j.signature)) actions.set(j.signature, j);
    }
    result.pages = pages;
    result.actions = [...actions.values()];
    lap("crawled");
  } else {
    const before = dbCounts();
    const steps = job.steps;
    for (const s of steps) {
      if (s.op === "goto") await page.goto(BASE + s.path, { waitUntil: "load" });
      else if (s.op === "fill") await page.locator(s.selector).first().fill(s.value, { timeout: 5000 });
      else if (s.op === "click") {
        inActionLabel = s.label;
        const target = await clickTarget(page, s.selector);
        await target.evaluate((el) => { el.style.outline = "4px solid #ef4444"; el.style.outlineOffset = "3px"; }).catch(() => {});
        preClickShot = await shot(page, "before-click");
        await target.evaluate((el) => { el.style.outline = ""; }).catch(() => {});
        lastClickJs = s.method === "CLICK"; mutations.length = 0; domBefore = await domSig();
        await target.click({ timeout: 5000 }); await page.waitForLoadState("load").catch(() => {}); await sleep(lastClickJs ? 600 : 150);
        await page.waitForLoadState("load").catch(() => {}); domAfter = await domSig(); }
    }
    lap("acted");
    const after = dbCounts();
    const grew = Object.keys(after).filter((k) => after[k] > (before[k] ?? 0));
    result.dbDelta = Object.fromEntries(Object.keys(after).filter((k) => after[k] !== before[k]).map((k) => [k, after[k] - (before[k] ?? 0)]));
    if (job.variant === "empty" && grew.length)
      await report({ kind: "data", severity: "high", title: `Empty "${inActionLabel}" submission was saved`, detail: `Submitting the form with every field empty still wrote to the database: ${grew.map((k) => `${k} +${after[k] - (before[k] ?? 0)} row`).join(", ")}. New row: ${JSON.stringify(lastRow(grew[0]))}`, key: `data|empty|${job.signature}`, table: grew[0] }, page);
    await analyze(page);
    result.resultPath = new URL(page.url()).pathname;
    if (lastClickJs) {
      const net = [...new Set(mutations)];
      result.mutation = { network: net, dom: domBefore !== domAfter, any: net.length > 0 || domBefore !== domAfter };
    }
    // A page rendered straight from a POST (no redirect) can't be reopened with GET, so don't plan children from it.
    if (lastDoc.method === "GET") { const js = await listJsActions(page); await reportUnnamed(page, js); result.actions = [...(await listForms(page)).filter((f) => f.risky), ...js]; } else result.actions = [];
    inActionLabel = null;
  }
  await ctx.storageState({ path: STATE }).catch(() => {});
  lap("analyzed");
} catch (e) {
  result.error = String(e?.stack || e).slice(0, 1500);
  if (e instanceof TargetError) result.targetError = { count: e.count, locator: e.code };
  if (e instanceof TargetError) findings.push({ nodeId: job.nodeId, kind: "target", severity: "medium", title: "Target " + (e.count === 0 ? "not found" : "ambiguous") + ": " + (job.steps?.filter((x) => x.op === "click").at(-1)?.label ?? "click"), detail: "The recorded locator matched " + e.count + " element" + (e.count === 1 ? "" : "s") + " when this branch replayed the action, so ForkQA did not click anything rather than risk clicking the wrong element: " + e.code, key: "target|" + e.code, locator: e.code, shot: null });
}
try { await browser?.close(); } catch {}
await stopApp();
result.appLog = appLog.slice(-1500);
if (job.checkpoint) try {
  execSync("sync");
  execSync(`archil checkpoints create ${ROOT} ${job.checkpoint}`, { stdio: "pipe" });
  result.checkpoint = job.checkpoint;
} catch (e) { result.checkpointError = String(e.stderr || e).slice(0, 400); }
lap("done");
fs.writeFileSync(OUT + "/result.json", JSON.stringify(result));
console.log("FORKQA_RESULT " + JSON.stringify(result));
process.exit(0);
