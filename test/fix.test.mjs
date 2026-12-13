import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { applyEdits, makePatch, judge, buildPrompt, readAppSources, safeRelPath, pool, guardEdits, changedLines, SYSTEM_PROMPT } from "../dist/fix.js";
import { shouldExpand } from "../dist/explore.js";
import { specFor, describeStep } from "../dist/report.js";
import { parseFixAnswer, stubChat } from "../dist/llm.js";
import { renderHtml, diffHtml } from "../dist/report.js";

const files = () => new Map([["server.mjs", "const a = 1;\nconst b = 2;\n"], ["lib/util.js", "export const x = 1;\n"]]);

test("applyEdits replaces a unique search block and reports changed files", () => {
  const r = applyEdits(files(), [{ file: "server.mjs", search: "const b = 2;", replace: "const b = 3;" }]);
  assert.equal(r.files.get("server.mjs"), "const a = 1;\nconst b = 3;\n");
  assert.deepEqual(r.changed, ["server.mjs"]);
});

test("applyEdits rejects missing and ambiguous search text with actionable messages", () => {
  assert.throws(() => applyEdits(files(), [{ file: "server.mjs", search: "nope", replace: "" }]), /not found/);
  assert.throws(() => applyEdits(new Map([["a.js", "x\nx\n"]]), [{ file: "a.js", search: "x", replace: "y" }]), /matches 2 places/);
  assert.throws(() => applyEdits(files(), [{ file: "../etc/passwd", search: "", replace: "" }]), /escapes/);
});

test("applyEdits creates new files with an empty search and tolerates edge blank lines", () => {
  const r = applyEdits(files(), [{ file: "new.css", search: "", replace: "a{}" }, { file: "server.mjs", search: "\nconst a = 1;\n\n", replace: "const a = 9;" }]);
  assert.equal(r.files.get("new.css"), "a{}");
  assert.match(r.files.get("server.mjs"), /const a = 9;/);
});

test("applyEdits does not interpret $ patterns in the replacement", () => {
  const r = applyEdits(files(), [{ file: "server.mjs", search: "const a = 1;", replace: "const a = '$&$1';" }]);
  assert.match(r.files.get("server.mjs"), /'\$&\$1'/);
});

test("makePatch output applies with git apply to a clean copy", () => {
  const orig = files();
  const r = applyEdits(orig, [{ file: "server.mjs", search: "const b = 2;", replace: "const b = 3;" }, { file: "lib/new.js", search: "", replace: "export {};\n" }]);
  const patch = makePatch(orig, r.files, r.changed);
  assert.match(patch, /^diff --git a\/server.mjs b\/server.mjs/m);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fq-apply-"));
  for (const [f, c] of orig) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), c); }
  fs.writeFileSync(path.join(dir, "p.patch"), patch);
  execFileSync("git", ["apply", "p.patch"], { cwd: dir });
  assert.equal(fs.readFileSync(path.join(dir, "server.mjs"), "utf8"), "const a = 1;\nconst b = 3;\n");
  assert.equal(fs.readFileSync(path.join(dir, "lib/new.js"), "utf8"), "export {};\n");
  fs.rmSync(dir, { recursive: true });
});

test("parseFixAnswer accepts fenced JSON and validates edits", () => {
  const a = parseFixAnswer("Sure:\n\x60\x60\x60json\n{\"explanation\":\"x\",\"edits\":[{\"file\":\"./s.js\",\"search\":\"a\",\"replace\":\"b\"}]}\n\x60\x60\x60");
  assert.equal(a.edits[0].file, "s.js");
  assert.throws(() => parseFixAnswer("{\"edits\":[{\"file\":1}]}"), /string file/);
  assert.throws(() => parseFixAnswer("no json"), /not JSON/);
});

test("judge: fixed only when the repro passes, the detector is clean and nothing broke", () => {
  const ok = { ok: true, status: "passed", error: "" }, bad = { ok: false, status: "failed", error: "Expected 0\nReceived 1" };
  const before = { shot: null, keys: [], replayError: null, specs: { "01.spec.ts": bad, "02.spec.ts": bad, "03.spec.ts": ok } };
  let v = judge({ testFile: "01.spec.ts", key: "k" }, before, { shot: null, keys: [], replayError: null, specs: { "01.spec.ts": ok, "02.spec.ts": ok, "03.spec.ts": ok } });
  assert.equal(v.fixed, true); assert.deepEqual(v.alsoFixed, ["02.spec.ts"]);
  v = judge({ testFile: "01.spec.ts", key: "k" }, before, { shot: null, keys: ["k"], replayError: null, specs: { "01.spec.ts": ok, "02.spec.ts": bad, "03.spec.ts": bad } });
  assert.equal(v.fixed, false); assert.deepEqual(v.broke, ["03.spec.ts"]); assert.equal(v.reasons.length, 2);
  v = judge({ testFile: "01.spec.ts", key: "k" }, before, { shot: null, keys: [], replayError: null, specs: { _runner: { ok: false, status: "error", error: "boom" } } });
  assert.equal(v.fixed, false); assert.match(v.reasons[0], /runner failed/);
});

test("buildPrompt carries detector, steps, spec and sources; stub chat keys off the detector line", async () => {
  const src = readAppSources(new URL("../examples/shop", import.meta.url).pathname);
  assert.ok(src.has("server.mjs")); assert.ok(!src.has("BUGS.md"));
  const msgs = buildPrompt({ number: 1, testFile: "01-x.spec.ts", specSource: "test('x')", appLog: "TypeError: boom", steps: [{ op: "goto", path: "/cart" }], finding: { key: "k", kind: "server-error", severity: "high", title: "500", detail: "d", nodeId: "n1", shot: null } }, src);
  assert.match(msgs[1].content, /^Detector: server-error/m);
  assert.match(msgs[1].content, /1\. Open \/cart/);
  assert.match(msgs[1].content, /=== server\.mjs ===/);
  assert.match(msgs[1].content, /TypeError: boom/);
  const f = path.join(os.tmpdir(), "fq-stub.json");
  fs.writeFileSync(f, JSON.stringify({ "server-error": { explanation: "e", edits: [] } }));
  assert.equal(JSON.parse(await stubChat(f)(msgs)).explanation, "e");
});

test("safeRelPath and pool", async () => {
  assert.equal(safeRelPath("./a/b.js"), "a/b.js");
  let max = 0, cur = 0;
  await pool([1, 2, 3, 4, 5, 6, 7], 3, async () => { cur++; max = Math.max(max, cur); await new Promise((r) => setTimeout(r, 10)); cur--; });
  assert.equal(max, 3);
});

test("report renders a Fixes section with diff, before/after and the auto-fixed chip", () => {
  const html = renderHtml({
    appName: "shop", startedAt: new Date(0), mode: "parallel", concurrency: 5, totalMs: 1, setupMs: 1, rootMs: 1, branchPhaseMs: 1, branchExecSumMs: 1, medianBranchMs: 1, pages: [],
    nodes: [{ id: "root", parentId: null, depth: 0, label: "Crawl", steps: [], branchName: null, diskId: "d", status: "bug", newFindings: 1 }],
    bugs: [{ finding: { key: "k", kind: "xss", severity: "high", title: "XSS", detail: "d", nodeId: "root", shot: null }, steps: [], branch: "b", testFile: "01.spec.ts", shotDataUrl: null, nodes: ["root"] }],
    fixes: { model: "grok-4.7", wallMs: 1000, combinedPatch: true, combined: { included: [1], skipped: [], specsPassed: 1, specsTotal: 1, failures: [], branch: "fix9" },
      items: [{ bugNumber: 1, testFile: "01.spec.ts", title: "XSS", kind: "xss", status: "fixed", attempts: 1, explanation: "escape it", patch: "--- a/s\n+++ b/s\n@@ -1 +1 @@\n-<x>\n+&lt;x&gt;\n", beforeShot: "data:image/jpeg;base64,AA", afterShot: "data:image/jpeg;base64,BB", alsoFixed: [], broke: [], notes: ["ok"], ms: 1000, branch: "fix1" }] },
  });
  assert.match(html, /<section id="fixes">/);
  assert.match(html, /✓ auto-fixed/);
  assert.match(html, /1\/1 repro tests pass/);
  assert.match(diffHtml("+<b>"), /class="add">\+&lt;b&gt;/);
});

const shopFiles = () => new Map([["server.mjs", [
  "      if (req.method === \"GET\" && url.pathname === \"/about\") return send(res, 200, about());",
  "<footer><a href=\"/about\">About us</a><a href=\"/shiping\">Shipping info</a></footer>",
].join("\n")]]);
const linkBug = { finding: { kind: "broken-link", href: "/shiping" } };

test("guard rejects the overfit fix: a new route that makes the broken URL resolve", () => {
  const orig = shopFiles();
  const next = new Map([["server.mjs", orig.get("server.mjs") + "\n      if (req.method === \"GET\" && url.pathname === \"/shiping\") return send(res, 200, shipping());"]]);
  const reasons = guardEdits(linkBug, orig, next, ["server.mjs"]);
  assert.ok(reasons.some((r) => /adds a route/.test(r)), reasons.join("|"));
  assert.ok(reasons.some((r) => /still referenced unchanged/.test(r)));
});

test("guard accepts the root-cause fix: correcting the href", () => {
  const orig = shopFiles();
  const next = new Map([["server.mjs", orig.get("server.mjs").replace("/shiping", "/shipping")]]);
  assert.deepEqual(guardEdits(linkBug, orig, next, ["server.mjs"]), []);
});

test("guard rejects new route files and routes added for non-link bugs, but not ordinary edits", () => {
  const orig = new Map([["server.mjs", "const a = 1;\nhandle();\n"]]);
  const withFile = new Map([...orig, ["pages/shipping.js", "export default 1;"]]);
  assert.ok(guardEdits({ finding: { kind: "server-error" } }, orig, withFile, ["pages/shipping.js"]).some((r) => /new page or route/.test(r)));
  const withRoute = new Map([["server.mjs", orig.get("server.mjs") + "app.get('/health', h);\n"]]);
  assert.ok(guardEdits({ finding: { kind: "server-error" } }, orig, withRoute, ["server.mjs"]).length > 0);
  const plain = new Map([["server.mjs", "const a = 2;\nhandle();\nif (!row) return fail(res);\n"]]);
  assert.deepEqual(guardEdits({ finding: { kind: "server-error" } }, orig, plain, ["server.mjs"]), []);
  assert.deepEqual(changedLines("a\nb\nb\n", "a\nb\nc\n"), { added: ["c"], removed: ["b"] });
});

test("system prompt forbids adding routes and points broken links at their href", () => {
  assert.match(SYSTEM_PROMPT, /Never add a new route/);
  assert.match(SYSTEM_PROMPT, /change the link's href/);
});

test("shouldExpand: a JS click that changed nothing is not expanded, anything else is", () => {
  const js = { steps: [{ op: "click", selector: "b", label: "x", method: "CLICK", action: "/" }] };
  const form = { steps: [{ op: "click", selector: "b", label: "x", method: "POST", action: "/a" }] };
  assert.equal(shouldExpand(js, { network: [], dom: false, any: false }), false);
  assert.equal(shouldExpand(js, { network: ["POST /api/x"], dom: false, any: true }), true);
  assert.equal(shouldExpand(js, { network: [], dom: true, any: true }), true);
  assert.equal(shouldExpand(js, undefined), true);
  assert.equal(shouldExpand(form, { network: [], dom: false, any: false }), true);
});

test("JS-only click steps render in the report and in the generated spec", () => {
  const step = { op: "click", selector: 'button[aria-label="Decrease quantity of Cocoa Mug"]', label: "Decrease quantity of Cocoa Mug", method: "CLICK", action: "/cart" };
  assert.match(describeStep(step), /no form/);
  const spec = specFor({ key: "k", kind: "server-error", severity: "high", title: "500", detail: "d", nodeId: "n", shot: null }, [{ op: "goto", path: "/cart" }, step], "n1");
  assert.match(spec, /networkidle/);
  assert.match(spec, /page\.on\("dialog"/);
  assert.match(spec, /expect\(serverErrors\)\.toEqual\(\[\]\)/);
});

test("broken-link spec reads the link's href from the page", () => {
  const spec = specFor({ key: "k", kind: "broken-link", severity: "medium", title: "Broken link", detail: "d", nodeId: "root", shot: null, href: "/shiping", linkText: "Shipping info", rawPath: "/" }, [], "root");
  assert.match(spec, /getByRole\("link", \{ name: "Shipping info" \}\)/);
  assert.match(spec, /getAttribute\("href"\)/);
});
