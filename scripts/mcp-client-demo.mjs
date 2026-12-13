#!/usr/bin/env node
// Drives "forkqa mcp" the way an agent harness would: stdio client, list tools, start a run, poll, read findings and fixes.
// Usage: node scripts/mcp-client-demo.mjs [app-dir] [--fix] [--wait]   (needs ARCHIL_API_KEY, and XAI_API_KEY for --fix)
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const app = path.resolve(args.find((a) => !a.startsWith("--")) ?? path.join(root, "examples", "shop"));
const fix = args.includes("--fix");
const t0 = Date.now();
const t = () => ((Date.now() - t0) / 1000).toFixed(1).padStart(6) + "s";
const json = (r) => JSON.parse(r.content[0].text);

const client = new Client({ name: "forkqa-demo-client", version: "0.0.0" });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(root, "dist", "cli.js"), "mcp"], env: process.env, cwd: root, stderr: "inherit" }));
const tools = (await client.listTools()).tools;
console.log(t(), "tools:", tools.map((x) => x.name).join(", "));

if (args.includes("--wait")) {
  let n = 0;
  const res = await client.callTool({ name: "forkqa_run_and_wait", arguments: { path: app, fix } }, undefined, { onprogress: (p) => { n++; if (n % 10 === 1) console.log(t(), "progress", p.progress, p.message); }, timeout: 15 * 60_000, resetTimeoutOnProgress: true });
  const body = json(res);
  console.log(t(), "run_and_wait done:", n, "progress notifications;", body.summary?.bugs, "bugs; isError =", !!res.isError);
  await client.close();
  process.exit(res.isError ? 1 : 0);
}

const started = json(await client.callTool({ name: "forkqa_run", arguments: { path: app, fix } }));
console.log(t(), "forkqa_run returned immediately:", JSON.stringify(started));
const runId = started.runId;
let last = "";
for (;;) {
  const s = json(await client.callTool({ name: "forkqa_status", arguments: { runId, tail: 1 } }));
  const line = s.state + " / " + s.phase + " / branches " + s.branchesDone;
  if (line !== last) console.log(t(), "status:", line, s.logTail?.[0] ? "| " + s.logTail[0].trim().slice(0, 90) : "");
  last = line;
  if (s.state !== "running") { if (s.state === "failed") { console.log(s.error); process.exit(1); } break; }
  await new Promise((r) => setTimeout(r, 5000));
}
const f = json(await client.callTool({ name: "forkqa_findings", arguments: { runId } }));
console.log(t(), "findings:", JSON.stringify(f.summary));
for (const x of f.findings) console.log("  ", x.id, x.severity.padEnd(6), x.detector.padEnd(9), x.title.slice(0, 70), "|", x.action ?? "-", "|", x.fix ?? "");
if (fix) {
  const x = json(await client.callTool({ name: "forkqa_fixes", arguments: { runId } }));
  console.log(t(), "fixes:", JSON.stringify(x.summary), "all-fixes.patch:", JSON.stringify(x.allFixesPatch));
  for (const y of x.fixes) console.log("  ", y.id, y.status, y.attempts + " attempt(s)", y.patch ? y.patch.length + " chars inline" : y.patchOmitted ?? "");
}
const bytes = JSON.stringify(f).length;
console.log(t(), "findings payload", bytes, "bytes; report:", f.reportHtml);
await client.close();
