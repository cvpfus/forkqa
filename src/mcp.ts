// `forkqa mcp`: an MCP server over stdio. stdout carries JSON-RPC only; all logging goes to stderr.
import fs from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { RunManager, type ToolOut } from "./mcp-tools.js";
import { runForkQA } from "./run.js";

const version: string = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

export function buildServer(mgr: RunManager): McpServer {
  const server = new McpServer({ name: "forkqa", version });
  const reply = (r: ToolOut) => {
    const text = mgr.redact(JSON.stringify(r.ok ? r.data : { error: r.error }, null, 1));
    return { content: [{ type: "text" as const, text }], ...(r.ok ? {} : { isError: true }) };
  };
  const runShape = {
    path: z.string().describe("App directory to test (absolute, or relative to the MCP server's cwd)"),
    start: z.string().optional().describe("Command that starts the app inside the sandbox (default: npm start)"),
    port: z.number().int().optional().describe("Port the app listens on (default 3000)"),
    fix: z.boolean().optional().describe("Also generate and verify a patch for every bug (needs XAI_API_KEY on the server; adds about 2 minutes)"),
    maxBranches: z.number().int().min(1).optional().describe("Cap on sandbox branches (default 32)"),
    maxDepth: z.number().int().min(1).optional().describe("Max chained actions per branch (default 2)"),
    maxPages: z.number().int().min(1).optional().describe("Max pages to crawl (default 12)"),
    concurrency: z.number().int().min(1).optional().describe("Parallel branches (default 5)"),
    sequential: z.boolean().optional().describe("Run branches one at a time (slower, mainly for comparison)"),
    out: z.string().optional().describe("Output directory (default: ./forkqa-report/<runId>)"),
    keepDisk: z.boolean().optional().describe("Keep the throwaway Archil disk afterwards"),
    fixModel: z.string().optional().describe("Model for fix (default grok-4.7)"),
  };
  const id = { runId: z.string().describe("runId returned by forkqa_run") };

  server.registerTool("forkqa_run", {
    title: "Start a ForkQA run",
    description: "Start a ForkQA QA run on a web app in the background and return a runId immediately. ForkQA crawls the app in Archil sandboxes, running every risky or JS-only action on its own copy-on-write disk branch, and detects 5xx errors, console errors, a11y violations, mobile overflow, broken links, XSS and empty-form data integrity bugs. A run takes about 70-210 s: poll forkqa_status, then call forkqa_findings (and forkqa_fixes if fix was true). One run at a time.",
    inputSchema: runShape,
    annotations: { readOnlyHint: false, openWorldHint: true },
  }, async (a) => reply(mgr.start(a)));

  server.registerTool("forkqa_status", {
    title: "ForkQA run status",
    description: "Phase, progress and the tail of the progress log of a run: state is running, done or failed.",
    inputSchema: { ...id, tail: z.number().int().min(0).max(30).optional().describe("Log lines to return (default 8)") },
    annotations: { readOnlyHint: true },
  }, async (a) => reply(mgr.status(a.runId, a.tail)));

  server.registerTool("forkqa_findings", {
    title: "ForkQA findings",
    description: "Compact list of bugs from a finished run: id, detector, severity, page, triggering action, branch path, repro Playwright spec file and screenshot paths. Open the spec to reproduce; the full HTML report path is included.",
    inputSchema: id,
    annotations: { readOnlyHint: true },
  }, async (a) => reply(mgr.findings(a.runId)));

  server.registerTool("forkqa_fixes", {
    title: "ForkQA fixes",
    description: "Per-bug fix status and patch (inline when small, else a file path) plus the path of all-fixes.patch, for a run started with fix:true. Patches are NOT applied: review them, then git apply.",
    inputSchema: { ...id, includePatch: z.boolean().optional().describe("Inline patch text (default true)"), maxPatchChars: z.number().int().min(0).optional().describe("Inline patch budget in characters (default 6000)") },
    annotations: { readOnlyHint: true },
  }, async (a) => reply(mgr.fixes(a.runId, a.includePatch, a.maxPatchChars)));

  server.registerTool("forkqa_run_and_wait", {
    title: "Run ForkQA and wait",
    description: "Start a run and block until it finishes (about 70-210 s), sending MCP progress notifications if the client supplied a progressToken. Returns the findings (and a fixes summary). Prefer forkqa_run + forkqa_status if your client has a short tool-call timeout.",
    inputSchema: runShape,
    annotations: { readOnlyHint: false, openWorldHint: true },
  }, async (a, extra) => {
    const started = mgr.start(a);
    if (!started.ok) return reply(started);
    const runId = started.data.runId as string;
    const token = extra._meta?.progressToken;
    let n = 0;
    const res = await mgr.wait(runId, (line, st) => {
      if (token === undefined) return;
      void extra.sendNotification({ method: "notifications/progress", params: { progressToken: token, progress: ++n, message: mgr.redact(`${st.phase}: ${line.trim()}`).slice(0, 200) } }).catch(() => {});
    });
    return reply(res.ok ? { ok: true, data: { ...res.data, runId } } : res);
  });
  return server;
}

export async function runMcpServer(): Promise<void> {
  // Anything that prints to stdout would corrupt the JSON-RPC stream, so route console output to stderr.
  console.log = console.info = console.debug = (...a: unknown[]) => console.error(...a);
  const mgr = new RunManager(runForkQA);
  const server = buildServer(mgr);
  await server.connect(new StdioServerTransport());
  console.error(`forkqa mcp ${version} ready on stdio`);
}
