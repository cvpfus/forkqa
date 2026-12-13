import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { RunManager } from "../dist/mcp-tools.js";
import { buildServer } from "../dist/mcp.js";

const SECRET = "sk-test-SECRET-1234567890";
const appDir = fs.mkdtempSync(path.join(os.tmpdir(), "fq-app-"));
const env = { ARCHIL_API_KEY: SECRET, XAI_API_KEY: "xai-OTHER-SECRET-999" };

const bug = (n, over = {}) => ({
  number: n, branch: "fq-branch-" + n, branchPath: ["Delete item"], testFile: "0" + n + "-x.spec.ts", screenshotFile: "/out/screenshots/0" + n + ".jpg",
  steps: [{ op: "goto", path: "/" }, { op: "click", label: "Delete item", selector: "x" }],
  finding: { kind: "http5xx", severity: "high", title: "POST /api/x returned 500", rawPath: "/cart", nodeId: "n" + n, key: "k" + n, ...over },
});
const fakeResult = (o, withFix) => ({
  runId: "abc", appName: "shop", outDir: o.outDir, bugs: [bug(1), bug(2, { kind: "axe", rule: "button-name", severity: "medium", title: "Button has no name" })], targetIssues: [],
  branches: 12, branchErrors: 0, pages: 4, totalMs: 80000, setupMs: 9000, rootMs: 5000, branchPhaseMs: 30000, branchExecSumMs: 90000,
  ...(withFix ? { fixes: {
    model: "grok-4.7", wallMs: 120000,
    items: [
      { bugNumber: 1, title: "POST /api/x returned 500", status: "fixed", attempts: 1, explanation: "guard null", patch: "--- a/s.js\n+++ b/s.js\n@@\n-x\n+y\n", patchFile: "01-x.patch", broke: [] },
      { bugNumber: 2, title: "Button has no name", status: "failed", attempts: 3, explanation: "e".repeat(900), patch: "P".repeat(7000), patchFile: "02-y.patch", broke: ["03-z"] },
    ],
    combinedPatch: "diff", combined: { included: [1], skipped: [2], specsPassed: 1, specsTotal: 2, failures: [] },
  } } : {}),
});
const gate = () => { let open; const p = new Promise((r) => (open = r)); return { p, open }; };

test("start validates env, fix key and path without running anything", () => {
  let ran = 0;
  const run = async () => { ran++; };
  assert.match(new RunManager(run, {}, appDir).start({ path: "." }).error, /ARCHIL_API_KEY/);
  assert.match(new RunManager(run, { ARCHIL_API_KEY: "k" }, appDir).start({ path: ".", fix: true }).error, /XAI_API_KEY/);
  assert.match(new RunManager(run, env, appDir).start({ path: "nope" }).error, /not a directory/);
  assert.equal(ran, 0);
});

test("run lifecycle: returns a runId immediately, status tracks phase and branch progress, findings are compact", async () => {
  const g = gate();
  let seen;
  const m = new RunManager(async (o) => {
    seen = o; o.onPhase("crawl+branches"); o.log("\u001b[2m  ✓ n1 [click] \"Add\" depth 1 2.0s"); o.log("  ✗ n2 [click] \"Delete\" depth 1 2.0s → 1 new bug(s)"); o.log("using " + SECRET);
    await g.p; return fakeResult(o, false);
  }, env, appDir);
  const s = m.start({ path: ".", maxBranches: 7 });
  assert.equal(s.ok, true);
  const id = s.data.runId;
  assert.equal(seen.maxBranches, 7);
  assert.equal(seen.start, "npm start");
  assert.equal(seen.outDir, path.join(appDir, "forkqa-report", id));
  const st = m.status(id).data;
  assert.equal(st.state, "running");
  assert.equal(st.phase, "crawl+branches");
  assert.equal(st.branchesDone, 2);
  assert.ok(!JSON.stringify(st).includes(SECRET), "secret leaked into the log tail");
  assert.ok(!JSON.stringify(st).includes("\u001b"), "ansi not stripped");
  assert.match(m.findings(id).error, /not finished/);
  assert.match(m.start({ path: "." }).error, new RegExp(id));
  g.open();
  await m.wait(id);
  const f = m.findings(id).data;
  assert.equal(f.summary.bugs, 2);
  assert.deepEqual(Object.keys(f.findings[0]).sort(), ["action", "branch", "branchPath", "detector", "id", "page", "screenshot", "severity", "spec", "title"]);
  assert.equal(f.findings[0].id, "bug-1");
  assert.equal(f.findings[0].action, "Delete item");
  assert.equal(f.findings[1].rule, "button-name");
  assert.equal(f.findings[0].spec, path.join(seen.outDir, "tests", "01-x.spec.ts"));
  assert.match(m.fixes(id).error, /without fix/);
  assert.equal(m.status(id).data.state, "done");
});

test("failed runs report a redacted error and free the slot", async () => {
  const m = new RunManager(async () => { throw new Error("boom with " + SECRET); }, env, appDir);
  const id = m.start({ path: "." }).data.runId;
  const r = await m.wait(id);
  assert.equal(r.ok, false);
  assert.ok(!r.error.includes(SECRET));
  assert.equal(m.status(id).data.state, "failed");
  assert.equal(m.start({ path: "." }).ok, true);
});

test("fixes: statuses, inline patch budget, all-fixes path", async () => {
  const m = new RunManager(async (o) => fakeResult(o, true), env, appDir);
  const id = m.start({ path: ".", fix: true }).data.runId;
  await m.wait(id);
  const x = m.fixes(id).data;
  assert.deepEqual(x.summary, { fixed: 1, total: 2, attempts: 4, sec: 120 });
  assert.equal(x.fixes[0].status, "fixed");
  assert.match(x.fixes[0].patch, /^--- a\/s.js/);
  assert.equal(x.fixes[1].patch, undefined, "7000 chars exceed the remaining budget");
  assert.ok(x.fixes[1].patchOmitted);
  assert.equal(x.fixes[1].explanation.length, 300);
  assert.deepEqual(x.fixes[1].broke, ["03-z"]);
  assert.equal(x.allFixesPatch.path, path.join(appDir, "forkqa-report", id, "fixes", "all-fixes.patch"));
  assert.equal(x.allFixesPatch.specsPassed, 1);
  assert.match(x.apply, /git apply/);
  assert.equal(m.fixes(id, false).data.fixes[0].patch, undefined);
  assert.equal(m.findings(id).data.findings[0].fix, "fixed");
});

test("MCP protocol: tools are listed, run_and_wait streams progress and returns findings, errors set isError", async () => {
  const m = new RunManager(async (o) => { o.log("  ✓ n1 [click] \"A\" depth 1 1.0s"); o.log("  ✓ n2 [click] \"B\" depth 1 1.0s"); return fakeResult(o, true); }, env, appDir);
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await buildServer(m).connect(st);
  const client = new Client({ name: "t", version: "0" });
  await client.connect(ct);
  const names = (await client.listTools()).tools.map((t) => t.name).sort();
  assert.deepEqual(names, ["forkqa_findings", "forkqa_fixes", "forkqa_run", "forkqa_run_and_wait", "forkqa_status", "forkqa_stuff"].filter((n) => n !== "forkqa_stuff"));
  const progress = [];
  const res = await client.callTool({ name: "forkqa_run_and_wait", arguments: { path: ".", fix: true } }, undefined, { onprogress: (p) => progress.push(p) });
  assert.ok(!res.isError);
  const body = JSON.parse(res.content[0].text);
  assert.equal(body.summary.bugs, 2);
  assert.equal(body.fixes.summary.fixed, 1);
  assert.equal(progress.length, 2);
  assert.match(progress[0].message, /n1/);
  const bad = await client.callTool({ name: "forkqa_status", arguments: { runId: "nope" } });
  assert.equal(bad.isError, true);
  assert.ok(!bad.content[0].text.includes(SECRET));
});

test("forkqa mcp over real stdio keeps stdout clean JSON-RPC and fails run cleanly without keys", async () => {
  const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "dist", "cli.js");
  const clean = { ...process.env }; delete clean.ARCHIL_API_KEY; delete clean.XAI_API_KEY;
  const transport = new StdioClientTransport({ command: process.execPath, args: [cli, "mcp"], env: clean, stderr: "pipe" });
  const client = new Client({ name: "t", version: "0" });
  await client.connect(transport);
  const tools = (await client.listTools()).tools;
  assert.equal(tools.length, 5);
  const r = await client.callTool({ name: "forkqa_run", arguments: { path: "." } });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /ARCHIL_API_KEY/);
  await client.close();
});
