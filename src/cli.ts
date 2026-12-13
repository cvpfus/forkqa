#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { bash, createRunDisk, getDiskById, needsInstall, setupBrowser, uploadApp, type Disk } from "./archil.js";
import { explore, pathSteps } from "./explore.js";
import { renderHtml, slug, specFor, writeTestsScaffold, type ReportInput } from "./report.js";
import { fixAll } from "./fix.js";
import { DEFAULT_FIX_MODEL, grokChat, stubChat } from "./llm.js";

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

Env: ARCHIL_API_KEY (required), ARCHIL_REGION (default aws-us-east-1), XAI_API_KEY (for --fix)`;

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
const concurrency = values.sequential ? 1 : Math.max(1, +values.concurrency!);
const t0 = Date.now();
const runId = t0.toString(36);
const stamp = () => ((Date.now() - t0) / 1000).toFixed(1).padStart(6) + "s";
const log = (m: string) => console.log(`\x1b[2m${stamp()}\x1b[0m ${m}`);
const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : 0; };

let disk: Disk | undefined;
try {
  log(`ForkQA run ${runId}: ${path.basename(appDir)} → Archil (${process.env.ARCHIL_REGION}), ${values.sequential ? "sequential" : `${concurrency} parallel`}`);
  disk = await createRunDisk(runId);
  log(`created throwaway disk ${disk.name} (${disk.id})`);
  const ts = Date.now();
  const [setup, nFiles] = await Promise.all([setupBrowser(disk), uploadApp(disk, appDir)]);
  log(`uploaded ${nFiles} app files; Chromium + libs installed on the disk in ${(setup.ms / 1000).toFixed(1)}s`);
  if (needsInstall(appDir)) {
    const r = await bash(disk, "cd /mnt/archil/app && (npm ci || npm install) 2>&1 | tail -3");
    log(`installed app dependencies in ${(r.ms / 1000).toFixed(1)}s`);
  }
  const setupMs = Date.now() - ts;

  const res = await explore(disk, {
    runId, start: values.start!, port: +values.port!, concurrency,
    maxBranches: +values["max-branches"]!, maxDepth: +values["max-depth"]!, maxPages: +values["max-pages"]!, log,
  });

  // ---- report ----
  log("downloading screenshots and writing the report");
  fs.mkdirSync(path.join(outDir, "tests"), { recursive: true });
  for (const f of fs.readdirSync(path.join(outDir, "tests"))) if (f.endsWith(".spec.ts")) fs.rmSync(path.join(outDir, "tests", f));
  const nodeById = new Map(res.nodes.map((n) => [n.id, n]));
  const sevRank = { high: 0, medium: 1 } as const;
  // "target" findings (a recorded locator matched 0 or 2+ elements on replay) are exploration warnings, not app bugs:
  // they get their own report section and are never handed to auto-fix.
  const ordered = [...res.findings].filter((f) => f.kind !== "target").sort((a, b) => sevRank[a.severity] - sevRank[b.severity]);
  const targetIssues = res.findings.filter((f) => f.kind === "target");
  const diskCache = new Map<string, Disk>();
  const bugs = await Promise.all(ordered.map(async (f, i) => {
    const node = nodeById.get(f.nodeId)!;
    const steps = pathSteps(res.nodes, f.nodeId);
    const testFile = `${String(i + 1).padStart(2, "0")}-${slug(f)}.spec.ts`;
    let shotDataUrl: string | null = null;
    if (f.shot) {
      try {
        const d = diskCache.get(node.diskId) ?? (await getDiskById(node.diskId));
        diskCache.set(node.diskId, d);
        shotDataUrl = "data:image/jpeg;base64," + Buffer.from(await d.getObject(f.shot)).toString("base64");
      } catch { /* report still renders without the image */ }
    }
    const branch = node.branchName ?? `root disk ${node.diskId}`;
    fs.writeFileSync(path.join(outDir, "tests", testFile), specFor(f, steps, branch));
    return { nodes: res.hits[f.key] ?? [f.nodeId], finding: f, steps: steps.length ? steps : f.rawPath ? [{ op: "goto" as const, path: f.rawPath }] : [], branch, testFile, shotDataUrl };
  }));
  writeTestsScaffold(path.join(outDir, "tests"));
  const totalMs = Date.now() - t0;
  const branchTimes = res.nodes.filter((n) => n.parentId && n.execMs).map((n) => (n.execMs ?? 0) + (n.branchMs ?? 0));
  const reportInput: ReportInput = {
    appName: path.basename(appDir), startedAt: new Date(t0), mode: values.sequential ? "sequential" : "parallel", concurrency,
    totalMs, setupMs, rootMs: res.rootMs, branchPhaseMs: res.branchPhaseMs, branchExecSumMs: res.branchExecSumMs, medianBranchMs: median(branchTimes),
    pages: res.pages, nodes: res.nodes, bugs, targetIssues: targetIssues.map((f) => ({ finding: f, branch: nodeById.get(f.nodeId)?.branchName ?? f.nodeId })),
  };
  fs.writeFileSync(path.join(outDir, "index.html"), renderHtml(reportInput));
  fs.writeFileSync(path.join(outDir, "run.json"), JSON.stringify({ runId, disk: disk.name, totalMs, setupMs, rootMs: res.rootMs, branchPhaseMs: res.branchPhaseMs, branchExecSumMs: res.branchExecSumMs, branchCreateMs: res.branchCreateMs, nodes: res.nodes, findings: res.findings.map(({ shot, ...f }) => f) }, null, 2));

  const branches = res.nodes.length - 1;
  const errors = res.nodes.filter((n) => n.status === "error").length;
  console.log("");
  console.log(`  \x1b[1mForkQA found ${bugs.length} bug${bugs.length === 1 ? "" : "s"}\x1b[0m across ${branches} branches (${res.pages.length} pages crawled${errors ? `, ${errors} branch errors` : ""})`);
  for (const [i, b] of bugs.entries()) console.log(`   ${b.finding.severity === "high" ? "\x1b[31m●\x1b[0m" : "\x1b[33m●\x1b[0m"} ${String(i + 1).padStart(2)}. ${b.finding.title}  \x1b[2m[${b.branch}]\x1b[0m`);
  console.log(`  wall time ${(totalMs / 1000).toFixed(1)}s (setup ${(setupMs / 1000).toFixed(1)}s, crawl ${(res.rootMs / 1000).toFixed(1)}s, branches ${(res.branchPhaseMs / 1000).toFixed(1)}s)`);
  console.log(`  branch phase: ${(res.branchPhaseMs / 1000).toFixed(1)}s ${values.sequential ? "sequential" : `with ${concurrency} in parallel`} vs ${(res.branchExecSumMs / 1000).toFixed(1)}s of summed branch time (${(res.branchExecSumMs / res.branchPhaseMs).toFixed(1)}×)`);

  if (values.fix && bugs.length) {
    console.log("");
    log(`auto-fix phase with ${values["fix-model"]}`);
    const chat = process.env.FORKQA_LLM_STUB ? stubChat(process.env.FORKQA_LLM_STUB) : grokChat(process.env.XAI_API_KEY!, values["fix-model"]!, values["fix-base-url"]!);
    const fixes = await fixAll(disk, bugs.map((b, i) => ({
      number: i + 1, finding: b.finding, steps: pathSteps(res.nodes, b.finding.nodeId), testFile: b.testFile,
      specSource: fs.readFileSync(path.join(outDir, "tests", b.testFile), "utf8"), appLog: nodeById.get(b.finding.nodeId)?.appLog,
    })), { appDir, runId, start: values.start!, port: +values.port!, concurrency, model: values["fix-model"]!, chat, testsDir: path.join(outDir, "tests"), outDir, log });
    reportInput.fixes = fixes;
    fs.writeFileSync(path.join(outDir, "index.html"), renderHtml(reportInput));
    fs.writeFileSync(path.join(outDir, "fixes", "fixes.json"), JSON.stringify(fixes.items.map(({ beforeShot, afterShot, ...it }) => it), null, 2));
    const fixed = fixes.items.filter((i) => i.status === "fixed").length;
    const attempts = fixes.items.reduce((s, i) => s + i.attempts, 0);
    console.log("");
    console.log(`  \x1b[1m${fixed}/${fixes.items.length} fixed, verified by repro tests\x1b[0m (${attempts} attempts, ${(fixes.wallMs / 1000).toFixed(1)}s, ${fixes.model})`);
    for (const it of fixes.items) console.log(`   ${it.status === "fixed" ? "\x1b[32m✓\x1b[0m" : "\x1b[31m✗\x1b[0m"} ${String(it.bugNumber).padStart(2)}. ${it.title}  \x1b[2m[${it.attempts} attempt${it.attempts > 1 ? "s" : ""}${it.broke.length ? `, breaks ${it.broke.join(", ")}` : ""}]\x1b[0m`);
    if (fixes.combined) console.log(`  all-fixes.patch: ${fixes.combined.specsPassed}/${fixes.combined.specsTotal} repro tests pass with every fix applied together`);
    console.log(`  patches: ${path.relative(process.cwd(), path.join(outDir, "fixes")) || "fixes"}/`);
  }
  console.log(`  report: ${path.relative(process.cwd(), path.join(outDir, "index.html")) || outDir}`);
} catch (e) {
  console.error("\n\x1b[31mForkQA failed:\x1b[0m", e instanceof Error ? e.message : e);
  process.exitCode = 1;
} finally {
  if (disk && !values["keep-disk"]) {
    try { await disk.delete(); log(`deleted run disk ${disk.name} and its branches`); } catch (e) { log(`could not delete ${disk.name}: ${e}`); }
  } else if (disk) log(`kept run disk ${disk.name} (${disk.id})`);
}
process.exit(process.exitCode ?? 0);
