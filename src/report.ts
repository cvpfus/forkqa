import fs from "node:fs";
import path from "node:path";
import type { Finding, FixSummary, Step, TreeNode } from "./types.js";

export interface ReportInput {
  appName: string;
  startedAt: Date;
  mode: "parallel" | "sequential";
  concurrency: number;
  totalMs: number;
  setupMs: number;
  rootMs: number;
  branchPhaseMs: number;
  branchExecSumMs: number;
  medianBranchMs: number;
  pages: { path: string; status: number }[];
  nodes: TreeNode[];
  fixes?: FixSummary;
  bugs: { finding: Finding; steps: Step[]; branch: string; testFile: string; shotDataUrl: string | null; nodes: string[] }[];
  /** branches where a recorded locator matched 0 or 2+ elements, so nothing was clicked */
  targetIssues?: { finding: Finding; branch: string }[];
}

const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const secs = (ms: number) => (ms / 1000).toFixed(1) + "s";

const KIND_LABEL: Record<string, string> = {
  "server-error": "Server error", xss: "Security", a11y: "Accessibility", overflow: "Mobile layout",
  "broken-link": "Broken link", data: "Data integrity", console: "Console", exception: "JS exception", http: "Network", target: "Target not found / ambiguous",
};

export function describeStep(s: Step): string {
  if (s.op === "goto") return `Open <code>${esc(s.path)}</code>`;
  if (s.op === "fill") return s.value === "" ? `Leave <b>${esc(s.field)}</b> empty` : `Type <code>${esc(s.value)}</code> into <b>${esc(s.field)}</b>`;
  if (s.method === "CLICK") return `Click <b>“${esc(s.label)}”</b> <span class="muted">(button on ${esc(s.action)}, no form)</span>`;
  return `Click <b>“${esc(s.label)}”</b> <span class="muted">(${esc(s.method)} ${esc(s.action)})</span>`;
}

function observe(f: Finding): string {
  switch (f.kind) {
    case "overflow": return "Resize the window to 375px wide (iPhone)";
    case "broken-link": return `Follow the link <b>${esc((f as any).linkText)}</b>`;
    case "a11y": return `Run axe-core and look at rule <code>${esc(f.rule)}</code>`;
    default: return "";
  }
}

// ---------- branch tree as inline SVG ----------
function treeSvg(nodes: TreeNode[]): string {
  const kids = new Map<string, TreeNode[]>();
  for (const n of nodes) if (n.parentId) (kids.get(n.parentId) ?? kids.set(n.parentId, []).get(n.parentId)!).push(n);
  const ROW = 38, COL = 250, PADX = 24, PADY = 26;
  const pos = new Map<string, { x: number; y: number }>();
  let leaf = 0;
  const place = (n: TreeNode): number => {
    const c = kids.get(n.id) ?? [];
    const y = c.length ? c.map(place).reduce((a, b) => a + b, 0) / c.length : PADY + ROW * leaf++;
    pos.set(n.id, { x: PADX + n.depth * COL, y });
    return y;
  };
  const root = nodes.find((n) => !n.parentId)!;
  place(root);
  const maxDepth = Math.max(...nodes.map((n) => n.depth));
  const W = PADX * 2 + maxDepth * COL + 230, H = PADY * 2 + ROW * Math.max(leaf - 1, 0) + 10;
  const color = (n: TreeNode) => (n.status === "bug" ? "var(--red)" : n.status === "error" ? "var(--amber)" : "var(--green)");
  const edges = nodes.filter((n) => n.parentId).map((n) => {
    const a = pos.get(n.parentId!)!, b = pos.get(n.id)!;
    const mx = (a.x + b.x) / 2;
    return `<path d="M${a.x},${a.y} C${mx},${a.y} ${mx},${b.y} ${b.x},${b.y}" class="edge"/>`;
  }).join("");
  const dots = nodes.map((n) => {
    const p = pos.get(n.id)!;
    const name = n.id === "root" ? "Crawl (root disk)" : n.label;
    const chip = n.variant && n.variant !== "click" ? ` · ${n.variant}` : "";
    const badge = n.newFindings ? `<tspan class="nbug" dx="6">${n.newFindings} bug${n.newFindings > 1 ? "s" : ""}</tspan>` : "";
    const mut = n.mutation ? ` — JS click: ${n.mutation.network.length ? n.mutation.network.join(", ") : n.mutation.dom ? "DOM changed" : "no effect"}` : "";
    const tip = `${n.branchName ?? "root disk"} — ${n.status}${n.execMs ? ` in ${secs(n.execMs)}` : ""}${n.resultPath ? ` → ${n.resultPath}` : ""}${mut}${n.error ? " — " + n.error : ""}`;
    return `<g class="node" data-node="${n.id}" transform="translate(${p.x},${p.y})"><title>${esc(tip)}</title><circle r="9" fill="${color(n)}"/><circle r="13" class="halo" stroke="${color(n)}"/><text x="18" y="4">${esc(name)}<tspan class="chip">${esc(chip)}</tspan>${badge}</text></g>`;
  }).join("");
  return `<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="Branch tree">${edges}${dots}</svg>`;
}

export function renderHtml(r: ReportInput): string {
  const branches = r.nodes.length - 1;
  const speedup = r.branchPhaseMs ? r.branchExecSumMs / r.branchPhaseMs : 1;
  const sev = (s: string) => `<span class="sev sev-${s}">${s === "high" ? "High" : "Medium"}</span>`;
  const bugCards = r.bugs.map((b, i) => {
    const f = b.finding;
    const obs = observe(f);
    const steps = b.steps.map((s) => `<li>${describeStep(s)}</li>`).join("") + (obs ? `<li>${obs}</li>` : "");
    return `<article class="bug" data-nodes="${esc(b.nodes.join(" "))}" id="bug-${i + 1}">
      <div class="bug-head"><span class="num">#${i + 1}</span>${sev(f.severity)}<span class="kind">${esc(KIND_LABEL[f.kind] ?? f.kind)}</span>${fixBadge(r.fixes, i + 1)}<span class="where">${esc(f.rawPath ?? f.url ?? "")}</span></div>
      <h3>${esc(f.title)}</h3>
      <p class="detail">${esc(f.detail)}</p>
      <div class="bug-body">
        ${b.shotDataUrl ? `<a class="shot" href="#zoom-${i + 1}"><img src="${b.shotDataUrl}" alt="Screenshot for bug ${i + 1}" loading="lazy"></a><a class="zoom" id="zoom-${i + 1}" href="#bug-${i + 1}"><img src="${b.shotDataUrl}" alt=""></a>` : `<div class="shot none">no screenshot</div>`}
        <div class="repro"><h4>Steps to reproduce</h4><ol>${steps}</ol>
          <dl><dt>Branch</dt><dd><code>${esc(b.branch)}</code>${b.nodes.length > 1 ? ` <span class="muted">+ ${b.nodes.length - 1} more branch${b.nodes.length > 2 ? "es" : ""} hit it</span>` : ""}</dd><dt>Regression test</dt><dd><code>tests/${esc(b.testFile)}</code></dd></dl></div>
      </div></article>`;
  }).join("\n");

  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>ForkQA report · ${esc(r.appName)}</title>
<style>
:root{--bg:#0b1020;--panel:#121a2e;--panel2:#18223b;--line:#26324f;--text:#e7ecf7;--muted:#8d9bb8;--green:#22c55e;--red:#f43f5e;--amber:#f59e0b;--accent:#7c9cff}
*{box-sizing:border-box}body{margin:0;background:radial-gradient(1200px 600px at 10% -10%,#1d2a52 0,transparent 60%),var(--bg);color:var(--text);font:15px/1.55 ui-sans-serif,system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
code{font:12.5px ui-monospace,SFMono-Regular,Menlo,monospace;background:#0e1527;border:1px solid var(--line);padding:1px 6px;border-radius:6px;color:#cfe0ff}
.wrap{max-width:1180px;margin:0 auto;padding:36px 28px 80px}
header{display:flex;align-items:flex-end;justify-content:space-between;gap:20px;flex-wrap:wrap}
.brand{display:flex;align-items:center;gap:12px}.logo{width:42px;height:42px;border-radius:12px;background:linear-gradient(135deg,#7c9cff,#22c55e);display:grid;place-items:center;font-weight:800;color:#0b1020;font-size:20px}
h1{margin:0;font-size:28px;letter-spacing:-.02em}.sub{color:var(--muted);margin-top:2px}
.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:14px;margin:28px 0}
.stat{background:linear-gradient(180deg,var(--panel2),var(--panel));border:1px solid var(--line);border-radius:16px;padding:16px 18px}
.stat b{display:block;font-size:30px;letter-spacing:-.02em}.stat span{color:var(--muted);font-size:13px}.stat.bad b{color:var(--red)}.stat.good b{color:var(--green)}
section{background:var(--panel);border:1px solid var(--line);border-radius:18px;padding:22px 22px 18px;margin-bottom:22px}
section h2{margin:0 0 4px;font-size:18px}section .lead{color:var(--muted);margin:0 0 16px;font-size:14px}
.tree{overflow-x:auto;padding:6px 0}.edge{fill:none;stroke:#34446b;stroke-width:1.6}
.node{cursor:pointer}.node text{fill:var(--text);font-size:13px;paint-order:stroke;stroke:var(--panel);stroke-width:5px;stroke-linejoin:round}.node .chip{fill:var(--muted)}.node .nbug{fill:var(--red);font-weight:700;font-size:12px}
.node .halo{fill:none;stroke-width:2;opacity:0;transition:opacity .15s}.node:hover .halo,.node.sel .halo{opacity:.55}
.legend{display:flex;gap:18px;color:var(--muted);font-size:13px;margin-top:8px}.legend i{display:inline-block;width:10px;height:10px;border-radius:50%;margin-right:6px;vertical-align:-1px}
.timing{display:grid;grid-template-columns:150px 1fr 70px;gap:10px 14px;align-items:center;font-size:14px}
.bar{height:14px;border-radius:7px;background:linear-gradient(90deg,var(--accent),#a5b8ff)}.bar.seq{background:linear-gradient(90deg,#64748b,#94a3b8)}
.filter{color:var(--muted);font-size:13px;margin-bottom:12px}.filter button{background:none;border:1px solid var(--line);color:var(--text);border-radius:8px;padding:2px 10px;margin-left:8px;cursor:pointer}
.bug{border:1px solid var(--line);background:var(--panel2);border-radius:16px;padding:18px;margin-bottom:16px}
.bug-head{display:flex;align-items:center;gap:10px;flex-wrap:wrap;font-size:13px}.num{color:var(--muted);font-weight:700}
.sev{padding:2px 10px;border-radius:999px;font-weight:700;font-size:12px}.sev-high{background:#3b1220;color:#ff8fa3;border:1px solid #5e1a30}.sev-medium{background:#3a2a0b;color:#fcd27a;border:1px solid #5a4312}
.kind{color:#c7d2fe;background:#1e2850;border:1px solid #2f3d72;padding:2px 10px;border-radius:999px}.where{margin-left:auto;color:var(--muted);font-family:ui-monospace,monospace}
.bug h3{margin:10px 0 4px;font-size:17px}.detail{color:#c3cde3;margin:0 0 14px;font-size:14px;word-break:break-word}
.bug-body{display:grid;grid-template-columns:minmax(0,1.15fr) minmax(0,1fr);gap:18px;align-items:start}
.shot{display:flex;justify-content:center;background:#0e1527;border:1px solid var(--line);border-radius:12px;padding:10px}.shot img{max-width:100%;max-height:420px;border-radius:8px;display:block;background:#fff}.shot.none{color:var(--muted);border:1px dashed var(--line);border-radius:12px;padding:40px;text-align:center}
.zoom{display:none}.zoom:target{display:grid;place-items:center;position:fixed;inset:0;background:#000c;z-index:9;padding:30px}.zoom:target img{max-width:95vw;max-height:92vh;border-radius:10px}
.repro h4{margin:0 0 6px;font-size:13px;text-transform:uppercase;letter-spacing:.08em;color:var(--muted)}.repro ol{margin:0 0 12px;padding-left:20px}.repro li{margin:4px 0}
dl{display:grid;grid-template-columns:auto 1fr;gap:6px 12px;margin:0;font-size:13px}dt{color:var(--muted)}dd{margin:0}
.muted{color:var(--muted)}footer{color:var(--muted);font-size:13px;text-align:center;margin-top:30px}
.fixed-chip{background:#0f2e1d;color:#6ee7a0;border:1px solid #1d5a36;padding:2px 10px;border-radius:999px;font-weight:700;text-decoration:none}
.fix{border:1px solid var(--line);background:var(--panel2);border-radius:16px;padding:18px;margin-bottom:16px}
.fix-head{display:flex;align-items:center;gap:10px;flex-wrap:wrap;font-size:13px}.fix h3{margin:10px 0 4px;font-size:17px}
.st{padding:2px 10px;border-radius:999px;font-weight:700;font-size:12px}.st-fixed{background:#0f2e1d;color:#6ee7a0;border:1px solid #1d5a36}.st-failed{background:#3b1220;color:#ff8fa3;border:1px solid #5e1a30}
.ba{display:grid;grid-template-columns:1fr 1fr;gap:14px;margin:12px 0}.ba figure{margin:0}.ba figcaption{font-size:12px;color:var(--muted);text-transform:uppercase;letter-spacing:.08em;margin-bottom:6px}
.ba .shot img{max-height:340px}
.diff{background:#0a0f1d;border:1px solid var(--line);border-radius:12px;padding:12px 0;overflow:auto;max-height:360px;font:12.5px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;margin:0}
.diff span{display:block;padding:0 14px;white-space:pre}.diff .add{background:#0f2e1d;color:#a7f3c4}.diff .del{background:#3b1220;color:#ffb3c1}.diff .hunk{color:#7c9cff}.diff .meta{color:var(--muted)}
.notes{font-size:13px;color:var(--muted);margin:10px 0 0;padding-left:18px}
.combined{display:flex;gap:16px;align-items:center;flex-wrap:wrap;background:#0e1527;border:1px solid var(--line);border-radius:12px;padding:12px 16px;margin-bottom:16px;font-size:14px}
@media (max-width:820px){.stats{grid-template-columns:repeat(2,1fr)}.bug-body{grid-template-columns:1fr}}
</style></head><body><div class="wrap">
<header><div class="brand"><div class="logo"><svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#0b1020" stroke-width="2.4" stroke-linecap="round"><circle cx="6" cy="5" r="2.2"/><circle cx="18" cy="5" r="2.2"/><circle cx="12" cy="19" r="2.2"/><path d="M6 7.2v1.8a4 4 0 0 0 4 4h4a4 4 0 0 0 4-4V7.2M12 13v3.8"/></svg></div><div><h1>ForkQA report</h1><div class="sub">${esc(r.appName)} · ${esc(r.startedAt.toISOString().replace("T", " ").slice(0, 16))} UTC · explored on Archil copy-on-write branches</div></div></div></header>
<div class="stats">
  <div class="stat bad"><b>${r.bugs.length}</b><span>bugs found</span></div>
  <div class="stat"><b>${branches}</b><span>disk branches explored</span></div>
  <div class="stat"><b>${r.pages.length}</b><span>pages crawled</span></div>
  <div class="stat"><b>${secs(r.totalMs)}</b><span>total wall time</span></div>
${r.fixes ? `  <div class="stat good"><b>${r.fixes.items.filter((i) => i.status === "fixed").length}/${r.fixes.items.length}</b><span>auto-fixed by ${esc(r.fixes.model)}, verified by repro tests</span></div>
` : ""}  <div class="stat good"><b>${speedup.toFixed(1)}×</b><span>branch phase speedup (${r.mode}, ${r.concurrency} at a time)</span></div>
</div>
<section><h2>State tree</h2><p class="lead">Every risky click (submit, delete, checkout) ran on its own writable fork of the disk, with a private copy of the app and its SQLite database. Red nodes hit a bug their parent state did not have. Click a node to filter the list.</p>
<div class="tree">${treeSvg(r.nodes)}</div>
<div class="legend"><span><i style="background:var(--green)"></i>clean</span><span><i style="background:var(--red)"></i>hit a bug</span><span><i style="background:var(--amber)"></i>agent error</span></div></section>
<section><h2>Where the time went</h2><p class="lead">The branch phase ran ${r.mode === "parallel" ? `${r.concurrency} sandboxes at a time` : "one sandbox at a time"}. The grey bar is the sum of each branch's own time, which is what running them one by one costs.</p>
<div class="timing">
  <span>Sandbox setup</span><div class="bar seq" style="width:${Math.max(2, (100 * r.setupMs) / Math.max(r.branchExecSumMs, r.totalMs))}%"></div><span>${secs(r.setupMs)}</span>
  <span>Crawl (root)</span><div class="bar" style="width:${Math.max(2, (100 * r.rootMs) / Math.max(r.branchExecSumMs, r.totalMs))}%"></div><span>${secs(r.rootMs)}</span>
  <span>Branches, wall</span><div class="bar" style="width:${Math.max(2, (100 * r.branchPhaseMs) / Math.max(r.branchExecSumMs, r.totalMs))}%"></div><span>${secs(r.branchPhaseMs)}</span>
  <span>Branches, summed</span><div class="bar seq" style="width:${Math.max(2, (100 * r.branchExecSumMs) / Math.max(r.branchExecSumMs, r.totalMs))}%"></div><span>${secs(r.branchExecSumMs)}</span>
</div><p class="muted" style="font-size:13px;margin:12px 0 0">Median branch: ${secs(r.medianBranchMs)} including createBranch, a fresh microVM, app start, Chromium, detectors and checkpoint.</p></section>
<section><h2>Bugs</h2><p class="lead">Each bug comes with the branch it was found on and a Playwright test in <code>tests/</code> that fails until it is fixed.</p>
<div class="filter" id="filter" hidden>Showing bugs from one branch <button id="clear">show all</button></div>
${bugCards || "<p>No bugs found. 🎉</p>"}</section>
${r.targetIssues?.length ? `<section id="targets"><h2>Target not found / ambiguous</h2><p class="lead">In these branches the recorded locator of a click target matched no element or more than one, so ForkQA did not click anything rather than risk the wrong element. Often the element is gone because an earlier step in the same branch removed it.</p><ul>${r.targetIssues.map((t) => `<li><b>${esc(t.finding.title)}</b> <span class="muted">on branch <code>${esc(t.branch)}</code></span><br><span class="detail">${esc(t.finding.detail)}</span></li>`).join("")}</ul></section>` : ""}
${r.fixes ? renderFixes(r.fixes, r.bugs.length) : ""}
<footer>Generated by ForkQA · detectors: HTTP 5xx, console & exceptions, axe-core (serious/critical), 375px overflow, broken links, XSS probe, empty-submit data integrity</footer>
</div>
<script>
const nodes=document.querySelectorAll('.node'),bugs=document.querySelectorAll('.bug'),filter=document.getElementById('filter');
function show(id){nodes.forEach(n=>n.classList.toggle('sel',n.dataset.node===id));let any=0;bugs.forEach(b=>{const on=!id||b.dataset.nodes.split(" ").includes(id);b.hidden=!on;any+=on});filter.hidden=!id;}
nodes.forEach(n=>n.addEventListener('click',()=>show(n.dataset.node)));document.getElementById('clear').onclick=()=>show(null);
<\/script></body></html>`;
}

// ---------- auto-fix section ----------
function fixBadge(fixes: FixSummary | undefined, n: number): string {
  const it = fixes?.items.find((i) => i.bugNumber === n);
  return it?.status === "fixed" ? `<a class="fixed-chip" href="#fix-${n}">✓ auto-fixed</a>` : "";
}

export function diffHtml(patch: string): string {
  return patch.split("\n").filter((l, i, a) => i < a.length - 1 || l).map((l) => {
    const cls = l.startsWith("+++") || l.startsWith("---") || l.startsWith("diff ") || l.startsWith("index ") || l.startsWith("new file") ? "meta" : l.startsWith("@@") ? "hunk" : l.startsWith("+") ? "add" : l.startsWith("-") ? "del" : "";
    return `<span class="${cls}">${esc(l) || " "}</span>`;
  }).join("");
}

function renderFixes(fx: FixSummary, nBugs: number): string {
  const fixed = fx.items.filter((i) => i.status === "fixed").length;
  const attempts = fx.items.reduce((s, i) => s + i.attempts, 0);
  const c = fx.combined;
  const combined = c ? `<div class="combined"><span class="st ${c.specsPassed === c.specsTotal ? "st-fixed" : "st-failed"}">${c.specsPassed}/${c.specsTotal} repro tests pass</span><span>with <code>fixes/all-fixes.patch</code> (${c.included.length} fix${c.included.length === 1 ? "" : "es"} combined${c.skipped.length ? `, ${c.skipped.length} skipped as conflicting` : ""}) on branch <code>${esc(c.branch)}</code></span></div>` : "";
  const cards = fx.items.map((it) => `<article class="fix" id="fix-${it.bugNumber}">
    <div class="fix-head"><span class="num">#${it.bugNumber}</span><span class="st st-${it.status}">${it.status === "fixed" ? "✓ Fixed" : "✗ Not fixed"}</span><span class="kind">${esc(KIND_LABEL[it.kind] ?? it.kind)}</span><span class="muted">${it.attempts} attempt${it.attempts > 1 ? "s" : ""} · ${secs(it.ms)}</span><span class="where">${esc(it.branch)}</span></div>
    <h3>${esc(it.title)}</h3>
    ${it.explanation ? `<p class="detail">${esc(it.explanation)}</p>` : ""}
    <div class="ba"><figure><figcaption>Before</figcaption>${it.beforeShot ? `<div class="shot"><img src="${it.beforeShot}" alt="before"></div>` : `<div class="shot none">no screenshot</div>`}</figure>
    <figure><figcaption>After fix</figcaption>${it.afterShot ? `<div class="shot"><img src="${it.afterShot}" alt="after"></div>` : `<div class="shot none">no screenshot</div>`}</figure></div>
    ${it.patch ? `<pre class="diff">${diffHtml(it.patch)}</pre>` : ""}
    <ul class="notes">${it.notes.map((n) => `<li>${esc(n)}</li>`).join("")}${it.alsoFixed.length ? `<li>also makes these pass: ${esc(it.alsoFixed.join(", "))}</li>` : ""}${it.broke.length ? `<li style="color:var(--red)">breaks: ${esc(it.broke.join(", "))}</li>` : ""}${it.patchFile ? `<li>patch: <code>fixes/${esc(it.patchFile)}</code></li>` : ""}</ul>
  </article>`).join("\n");
  return `<section id="fixes"><h2>Fixes</h2><p class="lead">Each bug got its own branch from the pristine app checkpoint. ${esc(fx.model)} proposed an edit, the sandbox applied it, restarted the app and re-ran every repro test plus the detectors. ${fixed}/${nBugs} fixed in ${attempts} attempts, ${secs(fx.wallMs)} wall time.</p>
${combined}${cards}</section>`;
}

// ---------- Playwright repro specs ----------
const q = (s: string) => JSON.stringify(s);
/**
 * The locator the branch clicked, verbatim, so the spec targets the same element. It is a Playwright
 * expression on the page (role + accessible name, scoped when needed). Older CSS selectors keep .first().
 */
export function clickExpr(selector: string): string {
  return /^page\./.test(selector) ? selector : `page.locator(${q(selector)}).first()`;
}
export function specFor(f: Finding, steps: Step[], branch: string): string {
  const L: string[] = [];
  L.push(`import { test, expect } from "@playwright/test";`);
  if (f.kind === "a11y") L.push(`import AxeBuilder from "@axe-core/playwright";`);
  L.push("", `// Found by ForkQA on branch ${branch}. Run against a fresh copy of the app (BASE_URL, default http://localhost:3000).`);
  L.push(`test(${q(f.title)}, async ({ page }) => {`);
  if (f.kind === "server-error") L.push(`  const serverErrors: string[] = [];`, `  page.on("response", (r) => { if (r.status() >= 500) serverErrors.push(r.status() + " " + r.request().method() + " " + new URL(r.url()).pathname); });`);
  if (f.kind === "console" || f.kind === "exception") L.push(`  const errors: string[] = [];`, `  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));`, `  page.on("pageerror", (e) => errors.push(String(e)));`);
  let formPage = "/";
  for (const s of steps) {
    if (s.op === "goto") { formPage = s.path; L.push(`  await page.goto(${q(s.path)});`); }
    else if (s.op === "fill") L.push(`  await page.locator(${q(s.selector)}).first().fill(${q(s.value)});`);
    else if (s.method === "CLICK") L.push(`  page.on("dialog", (d) => d.accept());`, `  await ${clickExpr(s.selector)}.click(); // ${s.label} (JS-only button)`, `  await page.waitForLoadState("networkidle");`);
    else L.push(`  await ${clickExpr(s.selector)}.click(); // ${s.label}`, `  await page.waitForLoadState("load");`);
  }
  if (!steps.length && f.rawPath) L.push(`  await page.goto(${q(f.rawPath)});`);
  switch (f.kind) {
    case "server-error": L.push(`  expect(serverErrors).toEqual([]);`); break;
    case "console": case "exception": L.push(`  expect(errors).toEqual([]);`); break;
    case "xss": L.push(`  await expect(page.locator("[data-forkqa-xss]")).toHaveCount(0);`); break;
    case "a11y": L.push(`  const results = await new AxeBuilder({ page }).withRules([${q(f.rule ?? "")}]).analyze();`, `  expect(results.violations.map((v) => v.id)).toEqual([]);`); break;
    case "overflow": L.push(`  await page.setViewportSize({ width: 375, height: 812 });`, `  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);`, `  expect(overflow).toBeLessThanOrEqual(1);`); break;
    case "broken-link":
      // Read the link as the user sees it, so a fix has to make that link work, not only the URL it used to point at.
      L.push(`  const href = await page.getByRole("link", { name: ${q(f.linkText ?? "")} }).first().getAttribute("href");`, `  expect(href).toBeTruthy();`, `  const res = await page.request.get(new URL(href!, page.url()).toString());`, `  expect(res.status()).toBeLessThan(400);`); break;
    case "data": L.push(`  // An empty submission should be rejected and keep the user on the form, not be saved.`, `  expect(new URL(page.url()).pathname).toBe(${q(formPage.split("?")[0])});`); break;
    case "http": L.push(`  // A sub-resource failed to load on this page.`, `  const res = await page.request.get(${q(f.rawPath ?? "/")});`, `  expect(res.ok()).toBeTruthy();`); break;
  }
  L.push("});", "");
  return L.join("\n");
}

export function slug(f: Finding): string {
  const where = f.reqPath ?? f.href ?? (f.url === "/" ? "home" : f.url) ?? "";
  return [f.kind, f.rule, where].filter(Boolean).join("-").toLowerCase().replace(/:id/g, "id").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 50);
}

export function writeTestsScaffold(dir: string) {
  fs.writeFileSync(path.join(dir, "playwright.config.ts"), `import { defineConfig } from "@playwright/test";
export default defineConfig({
  testDir: ".",
  workers: 1, // tests share one app; run them against a fresh copy (e.g. a new Archil branch) for clean state
  timeout: 15_000,
  expect: { timeout: 3_000 },
  use: { baseURL: process.env.BASE_URL ?? "http://localhost:3000" },
});
`);
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ private: true, type: "module", scripts: { test: "playwright test" }, devDependencies: { "@playwright/test": "^1.49.0", "@axe-core/playwright": "^4.10.0" } }, null, 2) + "\n");
}
