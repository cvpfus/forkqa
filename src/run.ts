// One ForkQA run as a function: the CLI and the MCP server both call this. It never prints; progress goes to o.log.
import fs from "node:fs";
import path from "node:path";
import { bash, createRunDisk, getDiskById, needsInstall, setupBrowser, uploadApp, type Disk } from "./archil.js";
import { explore, pathSteps } from "./explore.js";
import { renderHtml, slug, specFor, writeTestsScaffold, type ReportInput } from "./report.js";
import { fixAll } from "./fix.js";
import { grokChat, stubChat } from "./llm.js";
import type { Finding, FixSummary, Step, TreeNode } from "./types.js";

export type Phase = "starting" | "setup" | "crawl+branches" | "report" | "fixing" | "cleanup" | "done";

export interface RunOptions {
  appDir: string;
  start: string;
  port: number;
  sequential: boolean;
  concurrency: number;
  maxBranches: number;
  maxDepth: number;
  maxPages: number;
  outDir: string;
  keepDisk: boolean;
  fix: boolean;
  fixModel: string;
  fixBaseUrl: string;
  log: (msg: string) => void;
  onPhase?: (p: Phase) => void;
}

export interface BugRecord {
  number: number;
  finding: Finding;
  branch: string;
  /** labels of the clicks that lead to this bug, root first */
  branchPath: string[];
  testFile: string;
  screenshotFile: string | null;
  steps: Step[];
}

export interface RunResult {
  runId: string;
  appName: string;
  outDir: string;
  bugs: BugRecord[];
  targetIssues: { finding: Finding; branch: string }[];
  branches: number;
  branchErrors: number;
  pages: number;
  totalMs: number;
  setupMs: number;
  rootMs: number;
  branchPhaseMs: number;
  branchExecSumMs: number;
  fixes?: FixSummary;
  diskKept?: string;
}

const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : 0; };

export function branchPathOf(nodes: TreeNode[], nodeId: string): string[] {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const out: string[] = [];
  for (let n = byId.get(nodeId); n && n.parentId; n = byId.get(n.parentId)) out.unshift(n.variant && n.variant !== "click" ? `${n.label} [${n.variant}]` : n.label);
  return out;
}

export async function runForkQA(o: RunOptions): Promise<RunResult> {
  const t0 = Date.now();
  const runId = t0.toString(36);
  const log = o.log;
  const phase = (p: Phase) => o.onPhase?.(p);
  const concurrency = o.sequential ? 1 : Math.max(1, o.concurrency);
  let disk: Disk | undefined;
  let kept: string | undefined;
  try {
    phase("starting");
    log(`ForkQA run ${runId}: ${path.basename(o.appDir)} → Archil (${process.env.ARCHIL_REGION}), ${o.sequential ? "sequential" : `${concurrency} parallel`}`);
    disk = await createRunDisk(runId);
    log(`created throwaway disk ${disk.name} (${disk.id})`);
    phase("setup");
    const ts = Date.now();
    const [setup, nFiles] = await Promise.all([setupBrowser(disk), uploadApp(disk, o.appDir)]);
    log(`uploaded ${nFiles} app files; Chromium + libs installed on the disk in ${(setup.ms / 1000).toFixed(1)}s`);
    if (needsInstall(o.appDir)) {
      const r = await bash(disk, "cd /mnt/archil/app && (npm ci || npm install) 2>&1 | tail -3");
      log(`installed app dependencies in ${(r.ms / 1000).toFixed(1)}s`);
    }
    const setupMs = Date.now() - ts;

    phase("crawl+branches");
    const res = await explore(disk, { runId, start: o.start, port: o.port, concurrency, maxBranches: o.maxBranches, maxDepth: o.maxDepth, maxPages: o.maxPages, log });

    phase("report");
    log("downloading screenshots and writing the report");
    fs.mkdirSync(path.join(o.outDir, "tests"), { recursive: true });
    fs.mkdirSync(path.join(o.outDir, "screenshots"), { recursive: true });
    for (const f of fs.readdirSync(path.join(o.outDir, "tests"))) if (f.endsWith(".spec.ts")) fs.rmSync(path.join(o.outDir, "tests", f));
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
      let screenshotFile: string | null = null;
      if (f.shot) {
        try {
          const d = diskCache.get(node.diskId) ?? (await getDiskById(node.diskId));
          diskCache.set(node.diskId, d);
          const bytes = Buffer.from(await d.getObject(f.shot));
          shotDataUrl = "data:image/jpeg;base64," + bytes.toString("base64");
          screenshotFile = path.join(o.outDir, "screenshots", testFile.replace(/\.spec\.ts$/, ".jpg"));
          fs.writeFileSync(screenshotFile, bytes);
        } catch { /* report still renders without the image */ }
      }
      const branch = node.branchName ?? `root disk ${node.diskId}`;
      fs.writeFileSync(path.join(o.outDir, "tests", testFile), specFor(f, steps, branch));
      return {
        record: { number: i + 1, finding: f, branch, branchPath: branchPathOf(res.nodes, f.nodeId), testFile, screenshotFile, steps: steps.length ? steps : f.rawPath ? [{ op: "goto" as const, path: f.rawPath }] : [] } satisfies BugRecord,
        view: { nodes: res.hits[f.key] ?? [f.nodeId], finding: f, steps: steps.length ? steps : f.rawPath ? [{ op: "goto" as const, path: f.rawPath }] : [], branch, testFile, shotDataUrl },
      };
    }));
    writeTestsScaffold(path.join(o.outDir, "tests"));
    const totalMs = Date.now() - t0;
    const branchTimes = res.nodes.filter((n) => n.parentId && n.execMs).map((n) => (n.execMs ?? 0) + (n.branchMs ?? 0));
    const reportInput: ReportInput = {
      appName: path.basename(o.appDir), startedAt: new Date(t0), mode: o.sequential ? "sequential" : "parallel", concurrency,
      totalMs, setupMs, rootMs: res.rootMs, branchPhaseMs: res.branchPhaseMs, branchExecSumMs: res.branchExecSumMs, medianBranchMs: median(branchTimes),
      pages: res.pages, nodes: res.nodes, bugs: bugs.map((b) => b.view), targetIssues: targetIssues.map((f) => ({ finding: f, branch: nodeById.get(f.nodeId)?.branchName ?? f.nodeId })),
    };
    fs.writeFileSync(path.join(o.outDir, "index.html"), renderHtml(reportInput));
    fs.writeFileSync(path.join(o.outDir, "run.json"), JSON.stringify({ runId, disk: disk.name, totalMs, setupMs, rootMs: res.rootMs, branchPhaseMs: res.branchPhaseMs, branchExecSumMs: res.branchExecSumMs, branchCreateMs: res.branchCreateMs, nodes: res.nodes, findings: res.findings.map(({ shot, ...f }) => f) }, null, 2));

    const result: RunResult = {
      runId, appName: path.basename(o.appDir), outDir: o.outDir, bugs: bugs.map((b) => b.record),
      targetIssues: targetIssues.map((f) => ({ finding: f, branch: nodeById.get(f.nodeId)?.branchName ?? f.nodeId })),
      branches: res.nodes.length - 1, branchErrors: res.nodes.filter((n) => n.status === "error").length, pages: res.pages.length,
      totalMs, setupMs, rootMs: res.rootMs, branchPhaseMs: res.branchPhaseMs, branchExecSumMs: res.branchExecSumMs,
    };
    log(`found ${result.bugs.length} bug(s) across ${result.branches} branches in ${(totalMs / 1000).toFixed(1)}s`);

    if (o.fix && bugs.length) {
      phase("fixing");
      log(`auto-fix phase with ${o.fixModel}`);
      const chat = process.env.FORKQA_LLM_STUB ? stubChat(process.env.FORKQA_LLM_STUB) : grokChat(process.env.XAI_API_KEY!, o.fixModel, o.fixBaseUrl);
      const fixes = await fixAll(disk, bugs.map(({ record: b }) => ({
        number: b.number, finding: b.finding, steps: pathSteps(res.nodes, b.finding.nodeId), testFile: b.testFile,
        specSource: fs.readFileSync(path.join(o.outDir, "tests", b.testFile), "utf8"), appLog: nodeById.get(b.finding.nodeId)?.appLog,
      })), { appDir: o.appDir, runId, start: o.start, port: o.port, concurrency, model: o.fixModel, chat, testsDir: path.join(o.outDir, "tests"), outDir: o.outDir, log });
      reportInput.fixes = fixes;
      fs.writeFileSync(path.join(o.outDir, "index.html"), renderHtml(reportInput));
      fs.writeFileSync(path.join(o.outDir, "fixes", "fixes.json"), JSON.stringify(fixes.items.map(({ beforeShot, afterShot, ...it }) => it), null, 2));
      result.fixes = fixes;
      log(`${fixes.items.filter((i) => i.status === "fixed").length}/${fixes.items.length} fixed in ${(fixes.wallMs / 1000).toFixed(1)}s`);
    }
    return result;
  } finally {
    phase("cleanup");
    if (disk && !o.keepDisk) {
      try { await disk.delete(); log(`deleted run disk ${disk.name} and its branches`); } catch (e) { log(`could not delete ${disk.name}: ${e}`); }
    } else if (disk) { kept = disk.name; log(`kept run disk ${disk.name} (${disk.id})`); }
    void kept;
  }
}
