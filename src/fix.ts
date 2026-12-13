// Auto-fix phase: one pristine Archil branch per bug, Grok proposes edits on the host,
// the sandbox applies them, restarts the app and re-runs the repro specs + detectors.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import type { Finding, FixItem, FixSummary, Step } from "./types.js";
import { bash, branchDisk, listAppFiles, runAgent, type Disk } from "./archil.js";
import { parseFixAnswer, type ChatFn, type ChatMessage, type FixAnswer } from "./llm.js";

export type Edit = FixAnswer["edits"][number];
export type Files = Map<string, string>;

// ---------- pure helpers (unit-tested) ----------

export function safeRelPath(p: string): string {
  const n = path.posix.normalize(p.replace(/\\/g, "/")).replace(/^\.\//, "");
  if (!n || n.startsWith("../") || n === ".." || path.posix.isAbsolute(n)) throw new Error(`edit path escapes the app: ${p}`);
  return n;
}

/** Apply search/replace edits to a copy of the files. Throws a message the model can act on. */
export function applyEdits(files: Files, edits: Edit[]): { files: Files; changed: string[] } {
  const out = new Map(files);
  const changed = new Set<string>();
  for (const [i, e] of edits.entries()) {
    const file = safeRelPath(e.file);
    const cur = out.get(file);
    if (cur === undefined) {
      if (e.search !== "") throw new Error(`edit ${i + 1}: file "${file}" does not exist (use an empty search to create it)`);
      out.set(file, e.replace); changed.add(file); continue;
    }
    if (e.search === "") throw new Error(`edit ${i + 1}: empty search for existing file "${file}"`);
    let search = e.search;
    let n = cur.split(search).length - 1;
    if (n === 0) {
      // tolerate trailing-whitespace and edge blank-line differences, nothing fuzzier
      const trimmed = search.replace(/^\n+|\n+$/g, "");
      if (trimmed && cur.split(trimmed).length - 1 === 1) { search = trimmed; n = 1; }
    }
    if (n === 0) throw new Error(`edit ${i + 1}: search text not found in "${file}"`);
    if (n > 1) throw new Error(`edit ${i + 1}: search text matches ${n} places in "${file}"; include more context`);
    out.set(file, cur.replace(search, () => e.replace));
    changed.add(file);
  }
  return { files: out, changed: [...changed].filter((f) => out.get(f) !== files.get(f)) };
}

/** Unified diff (git format, paths relative to the app root) that `git apply` accepts in the app dir. */
export function makePatch(orig: Files, next: Files, changed: string[]): string {
  if (!changed.length) return "";
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "forkqa-patch-"));
  try {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    git("init", "-q");
    for (const f of changed) if (orig.has(f)) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), orig.get(f)!); }
    git("add", "-A");
    for (const f of changed) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), next.get(f)!); }
    for (const f of changed) if (!orig.has(f)) git("add", "-N", f);
    return git("-c", "core.quotepath=off", "diff", "--no-color", "--no-ext-diff");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

const TEXT = /\.(m?[jt]sx?|cjs|json|html?|css|scss|vue|svelte|md|ya?ml|toml|py|rb|go|sql|ejs|hbs|txt|env\.example)$/i;
export function readAppSources(appDir: string, maxFile = 100_000, maxTotal = 200_000): Files {
  const files: Files = new Map();
  let total = 0;
  for (const rel of listAppFiles(appDir).map((f) => f.split(path.sep).join("/"))) {
    if (!TEXT.test(rel) || /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|BUGS\.md)$/.test(rel)) continue;
    const buf = fs.readFileSync(path.join(appDir, rel));
    if (buf.length > maxFile || total + buf.length > maxTotal) continue;
    files.set(rel, buf.toString("utf8"));
    total += buf.length;
  }
  return files;
}

export function stepText(s: Step): string {
  if (s.op === "goto") return `Open ${s.path}`;
  if (s.op === "fill") return s.value === "" ? `Leave "${s.field}" empty` : `Type ${JSON.stringify(s.value)} into "${s.field}"`;
  return `Click "${s.label}" (${s.method} ${s.action})`;
}

const DETECTOR_HELP: Record<string, string> = {
  "server-error": "an HTTP 5xx response after an action",
  xss: "user input containing <b data-forkqa-xss> came back as a live HTML element (stored XSS)",
  a11y: "axe-core accessibility violation (serious or critical)",
  overflow: "the page scrolls horizontally at a 375px phone viewport",
  "broken-link": "a same-origin link returns 4xx/5xx",
  data: "a form submitted with every field empty was still saved to the database",
  console: "console error", exception: "uncaught JavaScript exception", http: "a sub-resource failed to load",
};

export const SYSTEM_PROMPT = `You fix bugs in web apps. You get the app's source files, one bug found by automated QA (ForkQA), the steps that reproduce it, and the Playwright test that fails because of it.
Make the smallest correct change to the app's source so the bug is really fixed for users and the test passes. Never edit or weaken the test. Do not fix unrelated bugs or reformat code.
Reply with JSON only, in this exact shape:
{"explanation": "<one or two sentences>", "edits": [{"file": "<path relative to the app root>", "search": "<exact text copied from the current file, unique in that file>", "replace": "<replacement text>"}]}
"search" must match the original file byte for byte, including indentation, and appear exactly once; include a few surrounding lines if needed. To create a new file use "search": "". Keep edits few and small.`;

export interface BugForFix { number: number; finding: Finding; steps: Step[]; testFile: string; specSource: string; appLog?: string }

export function buildPrompt(bug: BugForFix, sources: Files): ChatMessage[] {
  const f = bug.finding;
  const steps = (bug.steps.length ? bug.steps : [{ op: "goto", path: f.rawPath ?? "/" } as Step]).map((s, i) => `${i + 1}. ${stepText(s)}`).join("\n");
  const files = [...sources].map(([p, c]) => `=== ${p} ===\n${c}`).join("\n\n");
  const user = [
    `Detector: ${f.kind}`,
    `What it checks: ${DETECTOR_HELP[f.kind] ?? f.kind}`,
    `Bug: ${f.title}`,
    `Details: ${f.detail}`,
    `Page: ${f.rawPath ?? f.url ?? "/"}${f.kind === "overflow" ? " (viewport 375x812)" : ""}`,
    `Steps to reproduce:\n${steps}`,
    `Failing Playwright test (${bug.testFile}):\n${bug.specSource}`,
    bug.appLog?.trim() ? `Server log (tail):\n${bug.appLog.trim().slice(-1200)}` : "",
    `App files:\n\n${files}`,
  ].filter(Boolean).join("\n\n");
  return [{ role: "system", content: SYSTEM_PROMPT }, { role: "user", content: user }];
}

interface SpecResult { ok: boolean; status: string; error: string }
interface PhaseResult { shot: string | null; keys: string[]; specs: Record<string, SpecResult>; replayError: string | null }

/** Judge one verification run. Pure so it can be unit-tested. */
export function judge(bug: { testFile: string; key: string }, before: PhaseResult | undefined, after: PhaseResult) {
  const target = after.specs[bug.testFile];
  const reasons: string[] = [];
  if (after.specs._runner) reasons.push(`the Playwright runner failed: ${after.specs._runner.error}`);
  else if (!target) reasons.push(`the repro test ${bug.testFile} did not run`);
  else if (!target.ok) reasons.push(`repro test ${bug.testFile} still fails (${target.status}): ${target.error}`);
  if (after.keys.includes(bug.key)) reasons.push(`the detector still reports the bug on the page (${bug.key})`);
  const broke: string[] = [], alsoFixed: string[] = [];
  for (const [file, r] of Object.entries(after.specs)) {
    if (file === bug.testFile || file === "_runner") continue;
    const b = before?.specs[file];
    if (b?.ok && !r.ok) broke.push(file);
    if (b && !b.ok && r.ok) alsoFixed.push(file);
  }
  if (broke.length) reasons.push(`tests that passed before now fail: ${broke.map((f) => `${f} (${after.specs[f].error.split("\n")[0]})`).join("; ")}`);
  return { fixed: reasons.length === 0, reasons, broke, alsoFixed };
}

// ---------- orchestration ----------

export async function pool<T>(items: T[], n: number, fn: (t: T) => Promise<void>) {
  const q = [...items];
  await Promise.all(Array.from({ length: Math.min(n, q.length) }, async () => { for (let t = q.shift(); t !== undefined; t = q.shift()) await fn(t); }));
}

export interface FixOptions {
  appDir: string; runId: string; start: string; port: number; concurrency: number;
  model: string; chat: ChatFn; testsDir: string; outDir: string; maxAttempts?: number;
  log: (m: string) => void;
}

async function dataUrl(disk: Disk, key: string | null): Promise<string | null> {
  if (!key) return null;
  try { return "data:image/jpeg;base64," + Buffer.from(await disk.getObject(key)).toString("base64"); } catch { return null; }
}

export async function fixAll(root: Disk, bugs: BugForFix[], o: FixOptions): Promise<FixSummary> {
  const t0 = Date.now();
  const sources = readAppSources(o.appDir);
  const specFiles = fs.readdirSync(o.testsDir).filter((f) => f.endsWith(".spec.ts") || f === "playwright.config.ts");

  // Pristine base for every fix: the crawl checkpoint plus the repro specs, checkpointed once.
  for (const f of specFiles) await root.putObject("pw/specs/" + f, fs.readFileSync(path.join(o.testsDir, f)));
  const cp = await bash(root, "sync && archil checkpoints create /mnt/archil cp-fixbase 2>&1 | tail -1");
  if (!/created/i.test(cp.stdout)) throw new Error("could not checkpoint the fix base: " + (cp.stdout + cp.stderr).slice(-300));
  o.log(`fix base ready (specs uploaded, checkpoint cp-fixbase); fixing ${bugs.length} bugs, ${o.concurrency} at a time with ${o.model}`);

  let seq = 0;
  const verify = async (files: Files, changed: string[], job: object) => {
    const name = `fix${++seq}-${o.runId}`;
    const { disk } = await branchDisk(root, name, "cp-fixbase", null);
    for (const f of changed) await disk.putObject("forkqa/fix/files/" + f, files.get(f)!);
    const r = await runAgent(disk, { start: o.start, port: o.port, mode: "verify", nodeId: name, ...job });
    return { disk, branch: name, res: r.result as { before?: PhaseResult; after?: PhaseResult; error?: string; appLog?: string } };
  };

  const items: FixItem[] = [];
  const edited = new Map<number, Edit[]>();
  await pool(bugs, o.concurrency, async (bug) => {
    const tb = Date.now();
    const messages = buildPrompt(bug, sources);
    const item: FixItem = { bugNumber: bug.number, testFile: bug.testFile, title: bug.finding.title, kind: bug.finding.kind, status: "failed", attempts: 0, explanation: "", patch: "", beforeShot: null, afterShot: null, alsoFixed: [], broke: [], notes: [], ms: 0, branch: "" };
    const job = { steps: bug.steps.length ? bug.steps : [{ op: "goto", path: bug.finding.rawPath ?? "/" }], mobile: bug.finding.kind === "overflow" };
    for (let attempt = 1; attempt <= (o.maxAttempts ?? 2); attempt++) {
      item.attempts = attempt;
      let feedback: string;
      try {
        const raw = await o.chat(messages);
        messages.push({ role: "assistant", content: raw });
        const answer = parseFixAnswer(raw);
        item.explanation = answer.explanation;
        const applied = applyEdits(sources, answer.edits);
        if (!applied.changed.length) throw new Error("the edits changed nothing");
        const v = await verify(applied.files, applied.changed, { ...job, skipBefore: false });
        item.branch = v.branch;
        if (v.res.error || !v.res.after) throw new Error("verification run failed: " + (v.res.error ?? "no result").slice(0, 400));
        if (v.res.before && !item.beforeShot) item.beforeShot = await dataUrl(v.disk, v.res.before.shot);
        item.afterShot = await dataUrl(v.disk, v.res.after.shot);
        const verdict = judge({ testFile: bug.testFile, key: bug.finding.key }, v.res.before, v.res.after);
        item.broke = verdict.broke; item.alsoFixed = verdict.alsoFixed;
        item.patch = makePatch(sources, applied.files, applied.changed);
        if (verdict.fixed) { item.status = "fixed"; edited.set(bug.number, answer.edits); item.notes.push(`attempt ${attempt}: repro test passes and the detector is clean`); break; }
        feedback = verdict.reasons.join("\n- ") + (v.res.appLog?.trim() ? `\nServer log (tail):\n${v.res.appLog.trim().slice(-800)}` : "");
        item.notes.push(`attempt ${attempt}: ${verdict.reasons[0].slice(0, 200)}`);
      } catch (e) {
        feedback = e instanceof Error ? e.message : String(e);
        item.notes.push(`attempt ${attempt}: ${feedback.slice(0, 200)}`);
      }
      messages.push({ role: "user", content: `That fix did not work. It was applied to a fresh copy of the app and verified:\n- ${feedback}\nReturn a new complete set of edits against the ORIGINAL files shown above (your previous edits were discarded).` });
    }
    item.ms = Date.now() - tb;
    items.push(item);
    o.log(`  ${item.status === "fixed" ? "✓ fixed" : "✗ not fixed"} #${bug.number} ${bug.finding.title} (${item.attempts} attempt${item.attempts > 1 ? "s" : ""}, ${(item.ms / 1000).toFixed(1)}s)`);
  });
  items.sort((a, b) => a.bugNumber - b.bugNumber);

  // Combined patch: every successful fix applied in order to the original app.
  let combinedFiles = sources;
  const changedAll = new Set<string>();
  const included: number[] = [], skipped: { bugNumber: number; reason: string }[] = [];
  for (const it of items) {
    const edits = edited.get(it.bugNumber);
    if (!edits) continue;
    try { const r = applyEdits(combinedFiles, edits); combinedFiles = r.files; r.changed.forEach((f) => changedAll.add(f)); included.push(it.bugNumber); }
    catch (e) { skipped.push({ bugNumber: it.bugNumber, reason: String(e instanceof Error ? e.message : e) }); }
  }
  const changed = [...changedAll].filter((f) => combinedFiles.get(f) !== sources.get(f));
  const combinedPatch = makePatch(sources, combinedFiles, changed);
  let combined: FixSummary["combined"];
  if (changed.length) {
    o.log(`verifying all-fixes.patch (${included.length} fixes) on a fresh branch`);
    const v = await verify(combinedFiles, changed, { steps: [{ op: "goto", path: "/" }], mobile: false, skipBefore: true });
    const specs = Object.entries(v.res.after?.specs ?? {}).filter(([f]) => f !== "_runner");
    combined = { included, skipped, specsPassed: specs.filter(([, r]) => r.ok).length, specsTotal: bugs.length, failures: specs.filter(([, r]) => !r.ok).map(([f, r]) => `${f}: ${r.error.split("\n")[0]}`), branch: v.branch };
  }

  // Patches on disk. Never touch the user's app directory.
  const fixesDir = path.join(o.outDir, "fixes");
  fs.rmSync(fixesDir, { recursive: true, force: true });
  fs.mkdirSync(fixesDir, { recursive: true });
  for (const it of items) if (it.patch) { it.patchFile = it.testFile.replace(/\.spec\.ts$/, ".patch"); fs.writeFileSync(path.join(fixesDir, it.patchFile), it.patch); }
  if (combinedPatch) fs.writeFileSync(path.join(fixesDir, "all-fixes.patch"), combinedPatch);
  return { model: o.model, wallMs: Date.now() - t0, items, combined, combinedPatch: !!combinedPatch };
}
