import type { AgentResult, Finding, FormAction, Mutation, Step, TreeNode, Variant } from "./types.js";
import { branchDisk, runAgent, type Disk } from "./archil.js";

export interface ExploreOptions {
  runId: string;
  start: string;
  port: number;
  concurrency: number;
  maxBranches: number;
  maxDepth: number;
  maxPages: number;
  log: (msg: string) => void;
}

export interface ExploreResult {
  nodes: TreeNode[];
  findings: Finding[];        // unique, in discovery order
  hits: Record<string, string[]>; // finding key -> every node that hit it
  pages: { path: string; status: number }[];
  rootMs: number;
  branchPhaseMs: number;      // wall time of the branch phase
  branchExecSumMs: number;    // sum of every branch's own time = what one-at-a-time would cost
  branchCreateMs: number[];
}

const RISKY_VARIANTS: Variant[] = ["valid", "empty", "xss"];

/** Mirror of the agent's step builder, so the host can plan children without another round trip. */
export function stepsFor(form: FormAction, variant: Variant): Step[] {
  const XSS = "<b data-forkqa-xss>forkqa</b>";
  const steps: Step[] = [{ op: "goto", path: form.pagePath }];
  for (const f of form.fields) {
    if (f.type === "hidden" || f.tag === "select" || ["checkbox", "radio", "file"].includes(f.type)) continue;
    const t = f.type;
    const typed = ["email", "number", "range", "tel", "url", "date"].includes(t);
    const valid = t === "email" ? "qa@forkqa.dev" : t === "number" || t === "range" ? "1" : t === "tel" ? "5550100" : t === "url" ? "https://example.com" : t === "date" ? "2026-12-24"
      : /name/i.test(f.name) ? "Ava Tester" : f.tag === "textarea" ? "Lovely product, would buy again." : "forkqa test";
    const value = variant === "empty" ? "" : variant === "xss" && !typed ? XSS : valid;
    steps.push({ op: "fill", selector: `${form.formSel} >> [name="${f.name}"]`, field: f.name, value });
  }
  steps.push({ op: "click", selector: form.submitSel, label: form.label, method: form.method, action: form.action });
  return steps;
}

function variantsFor(form: FormAction): Variant[] {
  const fillable = form.fields.filter((f) => f.type !== "hidden" && f.tag !== "select" && !["checkbox", "radio", "file"].includes(f.type));
  return fillable.length ? RISKY_VARIANTS : ["click"];
}

/**
 * A JS-only click that changed nothing (no non-GET request, no DOM change) leaves the app in the same
 * state as its parent, so its children would only repeat the parent's actions. Everything else expands.
 */
export function shouldExpand(node: Pick<TreeNode, "steps">, mutation?: Mutation): boolean {
  const last = node.steps[node.steps.length - 1];
  const jsClick = last?.op === "click" && last.method === "CLICK";
  return !jsClick || !mutation || mutation.any;
}

export async function explore(root: Disk, o: ExploreOptions): Promise<ExploreResult> {
  const nodes: TreeNode[] = [];
  const byId = new Map<string, TreeNode>();
  const unique = new Map<string, Finding>();
  // A node is red when it finds something its own ancestors had not already seen, so two sibling
  // branches that both reach the same crash are both red. The bug list is deduplicated globally.
  const nodeKeys = new Map<string, string[]>();
  const pathKnown = (parentId: string) => { const ks: string[] = []; for (let p = byId.get(parentId); p; p = p.parentId ? byId.get(p.parentId) : undefined) ks.push(...(nodeKeys.get(p.id) ?? [])); return ks; };
  const addFindings = (node: TreeNode, fs: Finding[]) => {
    nodeKeys.set(node.id, fs.map((f) => f.key));
    node.newFindings = fs.length;
    for (const f of fs) if (!unique.has(f.key)) unique.set(f.key, f);
  };

  // ---- root: crawl on the run disk itself ----
  const rootNode: TreeNode = { id: "root", parentId: null, depth: 0, label: "Crawl app", steps: [], branchName: null, diskId: root.id, status: "running", newFindings: 0 };
  nodes.push(rootNode); byId.set("root", rootNode);
  o.log("crawling the app in a sandbox on the run disk");
  const r0 = await runAgent(root, { mode: "root", nodeId: "root", start: o.start, port: o.port, maxPages: o.maxPages, checkpoint: "cp-root" });
  const rootRes: AgentResult = r0.result;
  if (rootRes.error) throw new Error("root exploration failed: " + rootRes.error + "\napp log: " + rootRes.appLog);
  if (!rootRes.checkpoint) throw new Error("could not checkpoint the run disk: " + rootRes.checkpointError);
  rootNode.execMs = r0.ms; rootNode.checkpoint = rootRes.checkpoint;
  addFindings(rootNode, rootRes.findings);
  rootNode.status = rootNode.newFindings ? "bug" : "clean";
  o.log(`crawled ${rootRes.pages?.length ?? 0} pages in ${(r0.ms / 1000).toFixed(1)}s, ${rootRes.findings.length} findings, ${rootRes.actions?.length ?? 0} risky actions`);

  // ---- branch phase: every risky action runs in its own copy-on-write branch ----
  const queue: TreeNode[] = [];
  let seq = 0;
  const plan = (parent: TreeNode, actions: FormAction[]) => {
    const tried = new Set<string>();
    for (let p: TreeNode | undefined = parent; p; p = p.parentId ? byId.get(p.parentId) : undefined) if (p.signature) tried.add(p.signature);
    for (const a of actions) {
      if (tried.has(a.signature)) continue;
      for (const v of variantsFor(a)) {
        if (nodes.length - 1 >= o.maxBranches) return;
        const id = `n${++seq}`;
        const node: TreeNode = { id, parentId: parent.id, depth: parent.depth + 1, label: a.label, variant: v, signature: a.signature, steps: stepsFor(a, v), branchName: null, diskId: "", status: "pending", newFindings: 0 };
        nodes.push(node); byId.set(id, node); queue.push(node);
      }
    }
  };
  plan(rootNode, rootRes.actions ?? []);

  const branchCreateMs: number[] = [];
  let active = 0, execSum = 0;
  const runNode = async (node: TreeNode) => {
    const parent = byId.get(node.parentId!)!;
    node.status = "running";
    const t = Date.now();
    try {
      node.branchName = `${node.id}-${o.runId}`;
      const { disk, ms } = await branchDisk(root, node.branchName, parent.checkpoint!, parent.branchName);
      branchCreateMs.push(ms);
      node.branchMs = ms;
      node.diskId = disk.id;
      const r = await runAgent(disk, { mode: "action", nodeId: node.id, start: o.start, port: o.port, steps: node.steps, variant: node.variant, signature: node.signature, checkpoint: "cp-" + node.id, knownKeys: pathKnown(parent.id) });
      const res: AgentResult = r.result;
      node.execMs = r.ms; node.appLog = res.appLog; node.mutation = res.mutation; node.resultPath = res.resultPath; node.dbDelta = res.dbDelta; node.checkpoint = res.checkpoint;
      addFindings(node, res.findings);
      if (res.error) { node.status = "error"; node.error = res.error.split("\n")[0]; }
      else node.status = node.newFindings ? "bug" : "clean";
      if (!res.error && node.depth < o.maxDepth && res.checkpoint && shouldExpand(node, res.mutation)) plan(node, res.actions ?? []);
    } catch (e) {
      node.status = "error"; node.error = String(e).slice(0, 300);
    }
    execSum += Date.now() - t;
    const mark = node.status === "bug" ? "✗" : node.status === "error" ? "!" : "✓";
    o.log(`  ${mark} ${node.id} [${node.variant}] "${node.label}" depth ${node.depth} ${((Date.now() - t) / 1000).toFixed(1)}s${node.newFindings ? ` → ${node.newFindings} new bug(s)` : ""}${node.error ? " (" + node.error.slice(0, 120) + ")" : ""}`);
  };

  o.log(`exploring branches, ${o.concurrency} at a time`);
  const t1 = Date.now();
  await Promise.all(Array.from({ length: o.concurrency }, async () => {
    for (;;) {
      const node = queue.shift();
      if (node) { active++; try { await runNode(node); } finally { active--; } continue; }
      if (active === 0) return;
      await new Promise((r) => setTimeout(r, 50));
    }
  }));

  const hits: Record<string, string[]> = {};
  for (const [id, ks] of nodeKeys) for (const k of ks) (hits[k] ??= []).push(id);
  return { nodes, hits, findings: [...unique.values()], pages: rootRes.pages ?? [], rootMs: r0.ms, branchPhaseMs: Date.now() - t1, branchExecSumMs: execSum, branchCreateMs };
}

/** Full replay path from the app's initial state to this node. */
export function pathSteps(nodes: TreeNode[], nodeId: string): Step[] {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const chain: TreeNode[] = [];
  for (let n = byId.get(nodeId); n; n = n.parentId ? byId.get(n.parentId) : undefined) chain.unshift(n);
  return chain.flatMap((n) => n.steps);
}
