// The logic behind the MCP tools, free of any MCP transport so it can be unit tested with a fake runner.
import fs from "node:fs";
import path from "node:path";
import { DEFAULT_FIX_MODEL } from "./llm.js";
import type { RunOptions, RunResult, Phase } from "./run.js";

export type RunFn = (o: RunOptions) => Promise<RunResult>;

export interface RunArgs {
  path: string;
  start?: string;
  port?: number;
  fix?: boolean;
  maxBranches?: number;
  maxDepth?: number;
  maxPages?: number;
  concurrency?: number;
  sequential?: boolean;
  out?: string;
  keepDisk?: boolean;
  fixModel?: string;
}

interface RunState {
  id: string;
  state: "running" | "done" | "failed";
  phase: Phase;
  startedAt: number;
  finishedAt?: number;
  log: string[];
  branchesDone: number;
  fixRequested: boolean;
  appDir: string;
  outDir: string;
  result?: RunResult;
  error?: string;
  settled: Promise<void>;
}

export type ToolOut = { ok: true; data: Record<string, unknown> } | { ok: false; error: string };

const SECRET_ENVS = ["ARCHIL_API_KEY", "XAI_API_KEY", "TEMPSTORAGE_API_TOKEN", "FORKQA_LLM_API_KEY"];
const ANSI = /\u001b\[[0-9;]*m/g;
const BRANCH_LINE = /^\s*[✓✗!] n\d+ /;

export class RunManager {
  private runs = new Map<string, RunState>();
  private listeners = new Map<string, Set<(line: string) => void>>();
  constructor(private runFn: RunFn, private env: NodeJS.ProcessEnv = process.env, private cwd: string = process.cwd()) {}

  /** Removes the value of every secret env var from text that is about to leave the process. */
  redact(s: string): string {
    let out = s;
    for (const k of SECRET_ENVS) { const v = this.env[k]; if (v && v.length >= 6) out = out.split(v).join("[redacted]"); }
    return out;
  }

  private active(): RunState | undefined { return [...this.runs.values()].find((r) => r.state === "running"); }

  start(a: RunArgs): ToolOut {
    if (!this.env.ARCHIL_API_KEY) return { ok: false, error: "ARCHIL_API_KEY is not set in the ForkQA MCP server's environment. Set it in the MCP server config (env), then restart the server." };
    if (a.fix && !this.env.XAI_API_KEY && !this.env.FORKQA_LLM_STUB) return { ok: false, error: "fix:true needs XAI_API_KEY in the ForkQA MCP server's environment. Set it in the MCP server config, or run without fix." };
    const appDir = path.resolve(this.cwd, a.path);
    if (!fs.existsSync(appDir) || !fs.statSync(appDir).isDirectory()) return { ok: false, error: `app path is not a directory: ${appDir}` };
    const busy = this.active();
    if (busy) return { ok: false, error: `run ${busy.id} is still running (phase ${busy.phase}). One run at a time: poll forkqa_status or wait for it.` };
    this.env.ARCHIL_REGION ||= "aws-us-east-1";
    process.env.ARCHIL_REGION ||= this.env.ARCHIL_REGION;
    const id = "fq-" + Math.random().toString(36).slice(2, 8);
    const outDir = a.out ? path.resolve(this.cwd, a.out) : path.join(this.cwd, "forkqa-report", id);
    const st: RunState = { id, state: "running", phase: "starting", startedAt: Date.now(), log: [], branchesDone: 0, fixRequested: !!a.fix, appDir, outDir, settled: Promise.resolve() };
    this.runs.set(id, st);
    const log = (m: string) => {
      const line = this.redact(m.replace(ANSI, ""));
      st.log.push(line);
      if (st.log.length > 400) st.log.splice(0, st.log.length - 400);
      if (BRANCH_LINE.test(line)) st.branchesDone++;
      for (const l of this.listeners.get(id) ?? []) l(line);
    };
    st.settled = this.runFn({
      appDir, outDir, start: a.start ?? "npm start", port: a.port ?? 3000, sequential: !!a.sequential, concurrency: a.concurrency ?? 5,
      maxBranches: a.maxBranches ?? 32, maxDepth: a.maxDepth ?? 2, maxPages: a.maxPages ?? 12, keepDisk: !!a.keepDisk, fix: !!a.fix,
      fixModel: a.fixModel ?? DEFAULT_FIX_MODEL, fixBaseUrl: this.env.FORKQA_LLM_BASE_URL ?? "https://api.x.ai/v1", log, onPhase: (p) => { st.phase = p; },
    }).then((r) => { st.result = r; st.state = "done"; st.phase = "done"; }, (e) => { st.state = "failed"; st.error = this.redact(e instanceof Error ? e.message : String(e)); })
      .finally(() => { st.finishedAt = Date.now(); });
    return { ok: true, data: { runId: id, state: "running", outDir, fix: !!a.fix, hint: "Poll forkqa_status with this runId (a run takes about 70-210 s), then call forkqa_findings." } };
  }

  private get(runId: string): RunState | string {
    return this.runs.get(runId) ?? `unknown runId ${runId}. Known: ${[...this.runs.keys()].join(", ") || "none"}`;
  }

  status(runId: string, tail = 8): ToolOut {
    const st = this.get(runId);
    if (typeof st === "string") return { ok: false, error: st };
    const n = Math.max(0, Math.min(30, tail));
    return { ok: true, data: {
      runId, state: st.state, phase: st.phase, elapsedSec: +(((st.finishedAt ?? Date.now()) - st.startedAt) / 1000).toFixed(1),
      branchesDone: st.branchesDone, logTail: n ? st.log.slice(-n) : [],
      ...(st.error ? { error: st.error } : {}),
      ...(st.state === "done" ? { next: st.fixRequested ? "forkqa_findings, then forkqa_fixes" : "forkqa_findings" } : {}),
    } };
  }

  findings(runId: string): ToolOut {
    const st = this.get(runId);
    if (typeof st === "string") return { ok: false, error: st };
    if (st.state === "failed") return { ok: false, error: `run failed: ${st.error}` };
    if (!st.result) return { ok: false, error: `run ${runId} is not finished yet (phase ${st.phase}). Poll forkqa_status.` };
    const r = st.result;
    const fixById = new Map((r.fixes?.items ?? []).map((i) => [i.bugNumber, i]));
    return { ok: true, data: {
      runId, summary: { bugs: r.bugs.length, branches: r.branches, branchErrors: r.branchErrors, pages: r.pages, totalSec: +(r.totalMs / 1000).toFixed(1), branchPhaseSec: +(r.branchPhaseMs / 1000).toFixed(1), speedup: r.branchPhaseMs ? +(r.branchExecSumMs / r.branchPhaseMs).toFixed(1) : null },
      reportHtml: path.join(r.outDir, "index.html"), testsDir: path.join(r.outDir, "tests"),
      findings: r.bugs.map((b) => {
        const click = [...b.steps].reverse().find((s) => s.op === "click");
        return {
          id: `bug-${b.number}`, detector: b.finding.kind, ...(b.finding.rule ? { rule: b.finding.rule } : {}), severity: b.finding.severity,
          title: b.finding.title, page: b.finding.rawPath ?? b.finding.url ?? "/", action: click && click.op === "click" ? click.label : null,
          branchPath: b.branchPath, branch: b.branch, spec: path.join(r.outDir, "tests", b.testFile), screenshot: b.screenshotFile,
          ...(fixById.has(b.number) ? { fix: fixById.get(b.number)!.status } : {}),
        };
      }),
      targetNotFound: r.targetIssues.map((t) => t.finding.title),
    } };
  }

  fixes(runId: string, includePatch = true, maxPatchChars = 6000): ToolOut {
    const st = this.get(runId);
    if (typeof st === "string") return { ok: false, error: st };
    if (st.state === "failed") return { ok: false, error: `run failed: ${st.error}` };
    if (!st.result) return { ok: false, error: `run ${runId} is not finished yet (phase ${st.phase}). Poll forkqa_status.` };
    if (!st.fixRequested) return { ok: false, error: "this run was started without fix:true, so there are no fixes. Call forkqa_run again with fix:true." };
    const fx = st.result.fixes;
    if (!fx) return { ok: true, data: { runId, summary: { fixed: 0, total: 0 }, fixes: [], note: "no bugs were found, so nothing was fixed" } };
    let budget = includePatch ? maxPatchChars : 0;
    const dir = path.join(st.result.outDir, "fixes");
    const allPath = path.join(dir, "all-fixes.patch");
    return { ok: true, data: {
      runId, model: fx.model,
      summary: { fixed: fx.items.filter((i) => i.status === "fixed").length, total: fx.items.length, attempts: fx.items.reduce((s, i) => s + i.attempts, 0), sec: +(fx.wallMs / 1000).toFixed(1) },
      allFixesPatch: fx.combinedPatch ? { path: allPath, included: fx.combined?.included ?? [], specsPassed: fx.combined?.specsPassed ?? null, specsTotal: fx.combined?.specsTotal ?? null, skipped: fx.combined?.skipped ?? [] } : null,
      apply: `review each patch, then from the app directory: git apply ${allPath}`,
      fixes: fx.items.map((i) => {
        const patchPath = i.patchFile ? path.join(dir, i.patchFile) : null;
        let patch: string | undefined;
        if (i.patch && budget >= i.patch.length) { patch = i.patch; budget -= i.patch.length; }
        return {
          id: `bug-${i.bugNumber}`, status: i.status, attempts: i.attempts, title: i.title, explanation: i.explanation.slice(0, 300),
          patchFile: patchPath, ...(patch !== undefined ? { patch } : i.patch ? { patchOmitted: "over the inline budget, read patchFile" } : {}),
          ...(i.broke.length ? { broke: i.broke } : {}),
        };
      }),
    } };
  }

  /** Resolves when the run ends; onLine fires for every progress line while it runs. */
  async wait(runId: string, onLine?: (line: string, st: { phase: Phase; branchesDone: number }) => void): Promise<ToolOut> {
    const st = this.get(runId);
    if (typeof st === "string") return { ok: false, error: st };
    const fn = onLine ? (l: string) => onLine(l, { phase: st.phase, branchesDone: st.branchesDone }) : undefined;
    if (fn) for (const l of st.log) fn(l);
    if (fn) { let set = this.listeners.get(runId); if (!set) this.listeners.set(runId, (set = new Set())); set.add(fn); }
    try { await st.settled; } finally { if (fn) this.listeners.get(runId)?.delete(fn); }
    if (st.state === "failed") return { ok: false, error: `run failed: ${st.error}` };
    const f = this.findings(runId);
    if (!f.ok) return f;
    if (st.fixRequested) { const x = this.fixes(runId, false); if (x.ok) return { ok: true, data: { ...f.data, fixes: { summary: x.data.summary, allFixesPatch: x.data.allFixesPatch, apply: x.data.apply, hint: "call forkqa_fixes for the per-bug patches" } } }; }
    return f;
  }
}
