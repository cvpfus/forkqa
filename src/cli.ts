#!/usr/bin/env node
import path from "node:path";
import { parseArgs } from "node:util";
import { runForkQA } from "./run.js";
import { DEFAULT_FIX_MODEL } from "./llm.js";

const HELP = `forkqa <app-dir> [options]

Explores a web app inside Archil sandboxes. Every risky action (submit, delete,
checkout) runs on its own copy-on-write branch of the disk, so destructive paths
are explored safely and in parallel.

Options:
  --start <cmd>        command that starts the app (default: "npm start")
  --port <n>           port the app listens on; also passed as $PORT (default: 3000)
  --sequential         run branches one at a time (to measure the parallel speedup)
  --concurrency <n>    parallel sandboxes in the branch phase (default: 5)
  --max-branches <n>   cap on branches (default: 32)
  --max-depth <n>      how many risky actions deep to chain (default: 2)
  --max-pages <n>      pages to crawl from / (default: 12)
  --out <dir>          report directory (default: ./forkqa-report)
  --keep-disk          keep the run disk and its branches for inspection
  --fix                after the report, let an LLM fix each bug on its own branch and verify
                       the fix with the repro tests (needs XAI_API_KEY)
  --fix-model <id>     model for --fix (default: ${DEFAULT_FIX_MODEL})
  --fix-base-url <url> OpenAI-compatible API base URL (default: $FORKQA_LLM_BASE_URL or https://api.x.ai/v1)

Other commands:
  forkqa mcp           start an MCP server on stdio (tools: forkqa_run, forkqa_status, forkqa_findings, forkqa_fixes, forkqa_run_and_wait)

Env: ARCHIL_API_KEY (required), ARCHIL_REGION (default aws-us-east-1), XAI_API_KEY (for --fix)`;

if (process.argv[2] === "mcp") {
  // MCP server over stdio. stdout carries JSON-RPC only; everything else goes to stderr.
  const { runMcpServer } = await import("./mcp.js");
  await runMcpServer();
} else {
  await cliMain();
}

async function cliMain() {
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    start: { type: "string", default: "npm start" },
    port: { type: "string", default: "3000" },
    sequential: { type: "boolean", default: false },
    concurrency: { type: "string", default: "5" },
    "max-branches": { type: "string", default: "32" },
    "max-depth": { type: "string", default: "2" },
    "max-pages": { type: "string", default: "12" },
    out: { type: "string", default: "forkqa-report" },
    "keep-disk": { type: "boolean", default: false },
    fix: { type: "boolean", default: false },
    "fix-model": { type: "string", default: DEFAULT_FIX_MODEL },
    "fix-base-url": { type: "string", default: process.env.FORKQA_LLM_BASE_URL ?? "https://api.x.ai/v1" },
    help: { type: "boolean", short: "h", default: false },
  },
});

if (values.help || !positionals[0]) { console.log(HELP); process.exit(values.help ? 0 : 1); }
if (!process.env.ARCHIL_API_KEY) { console.error("ARCHIL_API_KEY is not set. Create a key at https://console.archil.com and export it."); process.exit(1); }
process.env.ARCHIL_REGION ||= "aws-us-east-1";
if (values.fix && !process.env.XAI_API_KEY && !process.env.FORKQA_LLM_STUB) {
  console.error("--fix needs an LLM key: export XAI_API_KEY=xai-... (create one at https://console.x.ai). Run without --fix to only find bugs.");
  process.exit(1);
}

const appDir = path.resolve(positionals[0]);
const outDir = path.resolve(values.out!);
const t0 = Date.now();
const stamp = () => ((Date.now() - t0) / 1000).toFixed(1).padStart(6) + "s";
const log = (m: string) => console.log(`\x1b[2m${stamp()}\x1b[0m ${m}`);
const s1 = (ms: number) => (ms / 1000).toFixed(1);

try {
  const res = await runForkQA({
    appDir, outDir, start: values.start!, port: +values.port!, sequential: values.sequential!, concurrency: +values.concurrency!,
    maxBranches: +values["max-branches"]!, maxDepth: +values["max-depth"]!, maxPages: +values["max-pages"]!,
    keepDisk: values["keep-disk"]!, fix: values.fix!, fixModel: values["fix-model"]!, fixBaseUrl: values["fix-base-url"]!, log,
  });
  const concurrency = values.sequential ? 1 : Math.max(1, +values.concurrency!);
  console.log("");
  console.log(`  \x1b[1mForkQA found ${res.bugs.length} bug${res.bugs.length === 1 ? "" : "s"}\x1b[0m across ${res.branches} branches (${res.pages} pages crawled${res.branchErrors ? `, ${res.branchErrors} branch errors` : ""})`);
  for (const b of res.bugs) console.log(`   ${b.finding.severity === "high" ? "\x1b[31m●\x1b[0m" : "\x1b[33m●\x1b[0m"} ${String(b.number).padStart(2)}. ${b.finding.title}  \x1b[2m[${b.branch}]\x1b[0m`);
  console.log(`  wall time ${s1(res.totalMs)}s (setup ${s1(res.setupMs)}s, crawl ${s1(res.rootMs)}s, branches ${s1(res.branchPhaseMs)}s)`);
  console.log(`  branch phase: ${s1(res.branchPhaseMs)}s ${values.sequential ? "sequential" : `with ${concurrency} in parallel`} vs ${s1(res.branchExecSumMs)}s of summed branch time (${(res.branchExecSumMs / res.branchPhaseMs).toFixed(1)}×)`);
  const fixes = res.fixes;
  if (fixes) {
    const fixed = fixes.items.filter((i) => i.status === "fixed").length;
    const attempts = fixes.items.reduce((s, i) => s + i.attempts, 0);
    console.log("");
    console.log(`  \x1b[1m${fixed}/${fixes.items.length} fixed, verified by repro tests\x1b[0m (${attempts} attempts, ${s1(fixes.wallMs)}s, ${fixes.model})`);
    for (const it of fixes.items) console.log(`   ${it.status === "fixed" ? "\x1b[32m✓\x1b[0m" : "\x1b[31m✗\x1b[0m"} ${String(it.bugNumber).padStart(2)}. ${it.title}  \x1b[2m[${it.attempts} attempt${it.attempts > 1 ? "s" : ""}${it.broke.length ? `, breaks ${it.broke.join(", ")}` : ""}]\x1b[0m`);
    if (fixes.combined) console.log(`  all-fixes.patch: ${fixes.combined.specsPassed}/${fixes.combined.specsTotal} repro tests pass with every fix applied together`);
    console.log(`  patches: ${path.relative(process.cwd(), path.join(outDir, "fixes")) || "fixes"}/`);
  }
  console.log(`  report: ${path.relative(process.cwd(), path.join(outDir, "index.html")) || outDir}`);
} catch (e) {
  console.error("\n\x1b[31mForkQA failed:\x1b[0m", e instanceof Error ? e.message : e);
  process.exitCode = 1;
}
process.exit(process.exitCode ?? 0);
}
