# ForkQA

**Fork-powered UI QA.** ForkQA crawls your web app inside [Archil](https://archil.com) sandboxes. Every risky click (form submit, JS-only button, delete, checkout) runs on its **own copy-on-write branch of the disk**, so destructive paths get explored safely, in parallel, each with a private copy of the app and its database. You get a polished HTML bug report and a Playwright regression test for every bug.

```
npx forkqa ./my-app --start "npm start" --port 3000
```

![ForkQA report](docs/img/role-report.png)

## Why forking matters

Testing a UI means pressing the dangerous buttons: *Delete*, *Checkout*, *Submit with an empty form*. On a shared environment each of those changes the state for the next test, so explorers either avoid them or run them one by one and reset the database in between.

A concrete example from the demo shop: you want to try *Checkout* three ways (valid details, an empty form, an XSS probe). After the valid checkout succeeds, the cart is empty, stock has dropped and an order sits in the database. The "empty form" attempt now runs against an empty cart, so it is really testing "checkout with nothing to buy", and its result is meaningless. The usual fixes are both bad:

- **Reset between attempts.** Wipe and reseed the database, restart the app, and replay every step from the home page back to the checkout. That is slow, and it gets slower the deeper the action sits.
- **Run attempts one at a time.** They share one database, so running them together would let them overwrite each other.

Forking removes both problems: every attempt starts from the exact same snapshot, nothing is replayed, and attempts run side by side. On the demo shop the branch phase takes about 25–27 s in parallel against 110.7 s sequentially (see [Measured on the demo shop](#measured-on-the-demo-shop)).

With Archil, ForkQA does this instead:

1. It starts the app once on a throwaway disk and crawls it.
2. It **checkpoints the disk** (about 15 ms inside the sandbox) when it reaches a state with risky actions.
3. For each risky action and input variant (valid, empty, XSS probe), it **creates a branch** from that checkpoint. That is an instant writable fork of the app, its `node_modules`, Chromium, and the SQLite file.
4. Up to 5 sandboxes press those buttons at the same time, each on its own branch. Writes never leak between branches or back to the parent.
5. Buttons outside forms (`<button>`, `[onclick]`, `role=button`) are branched the same way. Each target is recorded as a Playwright locator: `data-testid` or `id` first, then role + accessible name (`getByRole(role, { name, exact: true })`), then the same scoped to the nearest row, list item, card or form picked out by its text, then a scoped CSS fallback. The branch replays that exact locator, and the generated spec uses the same one. If it matches no element or more than one, nothing is clicked and the report lists it under "Target not found / ambiguous". The click measures its own effect (a POST/PUT/PATCH/DELETE request or a DOM change), and only branches where something changed are explored further.
6. A branch that reaches a new state (an item in the cart, say) is checkpointed again and its own risky actions get branched. That builds a **state tree**, which is how ForkQA reaches "remove an item from the cart". That bug only exists after another destructive action.

## Measured on the demo shop

Real runs against [`examples/shop`](examples/shop) on Archil `aws-us-east-1` (free plan, 2 vCPU sandboxes), on 13 Dec 2026. The shop now has 8 planted bugs; bug 8 sits behind one of three identical icon-only buttons on the home page.

| | Before (`main`, same shop) | This branch, parallel (5 sandboxes) |
|---|---|---|
| Planted bugs found | 7 / 8 (bug 8 missed) | **8 / 8** |
| Findings reported | 8 (the 7 bugs + axe "buttons must have discernible text") | 9 (the 8 bugs + the same axe finding) |
| Disk branches explored | 26, with 1 branch error | 32 (depth 2), no branch errors |
| Branch phase wall time | 70.2 s | **33.6 s and 35.7 s** (two runs) |
| Total wall time (setup, crawl, branches) | 112.4 s | 76.5–78.8 s |

- On `main`, the three identical icon-only buttons collapsed into one action labelled "button". Its branch timed out after 70 s without clicking anything (`locator.click: Timeout 5000ms exceeded`), so the Wool Socks bug was never reached.
- On this branch each icon-only button gets its own branch, addressed by the card it sits in, e.g. `page.locator("div.card").filter({ hasText: "Wool Socks" }).locator("button.later-btn")`. The Wool Socks branch is the one that finds the 500.
- The branch phase ran 4.6–4.7× faster than the sum of the branches' own times (154–168 s).
- Both runs of this branch reached the default cap of 32 branches, so some depth-2 repeats were not explored. All planted bugs were still found.
- Fixed costs per run: about 33 s to put Chromium and its libs on a fresh disk, then about 4 s to crawl 5 pages.
- The 9 generated Playwright tests all **fail against the buggy shop**. They are real repros.

Planted bugs and the detector meant to catch each one are listed in [`examples/shop/BUGS.md`](examples/shop/BUGS.md).

## Quickstart

```bash
git clone https://github.com/cvpfus/forkqa && cd forkqa
npm install            # builds dist/ via tsc
export ARCHIL_API_KEY=key-...          # https://console.archil.com
export ARCHIL_REGION=aws-us-east-1     # default
node dist/cli.js examples/shop --start "npm start"
open forkqa-report/index.html
```

Options:

| Flag | Default | |
|---|---|---|
| `--start <cmd>` | `npm start` | how to start the app (`$PORT` is set) |
| `--port <n>` | `3000` | port the app listens on |
| `--sequential` | off | one sandbox at a time, to measure the speedup honestly |
| `--concurrency <n>` | `5` | parallel sandboxes (the free plan allows 5) |
| `--max-branches <n>` | `32` | cap on branches |
| `--max-depth <n>` | `2` | how many risky actions deep to chain |
| `--max-pages <n>` | `12` | pages to crawl |
| `--out <dir>` | `forkqa-report` | output directory |
| `--keep-disk` | off | keep the run disk and branches for inspection |
| `--fix` | off | auto-fix each bug on its own branch and verify it (needs `XAI_API_KEY`) |
| `--fix-model <id>` | `grok-4.7` | model used by `--fix` |
| `--fix-base-url <url>` | `$FORKQA_LLM_BASE_URL` or `https://api.x.ai/v1` | any OpenAI-compatible endpoint |

Output:

- `forkqa-report/index.html`: one self-contained file with the state tree (click a node to filter), a timing breakdown, and every bug with its screenshot, repro steps and branch id.
- `forkqa-report/tests/*.spec.ts`: one Playwright test per bug, plus `playwright.config.ts`. Run them with `cd forkqa-report/tests && npm i && BASE_URL=http://localhost:3000 npx playwright test`.
- `forkqa-report/run.json`: the raw tree, timings and findings.

## Auto-fix (`--fix`)

```bash
export XAI_API_KEY=xai-...
node dist/cli.js examples/shop --fix
```

After the report, every bug gets its **own branch from the pristine checkpoint** of the app. Pristine means the crawled app plus the generated specs, not the branch where the bug happened. Five branches are fixed in parallel:

1. On the host, Grok (`grok-4.7` by default) receives the app's source, the detector, the repro steps, the failing Playwright spec and the server log tail. It answers with JSON search/replace edits.
2. The edits are applied to the branch's copy of the app. Inside the sandbox, ForkQA replays the bug, takes a **before** screenshot and runs all repro specs. It then restores the database, applies the edits, restarts the app, and replays again for the **after** screenshot, the detectors and every spec.
3. A bug counts as fixed only if its own spec passes, the detector no longer reports it, and no spec that passed before now fails. Otherwise the failure output goes back to the model for one retry.
4. Every successful fix is combined into `all-fixes.patch`, which is verified again on a fresh branch.

Your local files are never touched. Results go to `forkqa-report/fixes/<bug>.patch`, `all-fixes.patch` and `fixes.json`, plus a **Fixes** section in the report with before/after screenshots and diffs.

**Fixes address the root cause.** The prompt forbids adding routes, pages or handlers to silence a detector. A guard also rejects a patch before it runs if it adds a route-registration line or a new file under `pages/`, `routes/`, `app/` or `views/`. For a broken link it also requires that the broken target is edited where it is defined. The generated spec for a broken link reads the link's real `href` from the page, so the fix has to make that link work.

**Measured on the demo shop** (13 Dec 2026, grok-4.7): **9/9 fixed** (the 8 planted bugs plus the axe finding for the unnamed buttons), 1 attempt each, in a 130.4 s fix phase (209.7 s for the whole run including exploration and cleanup). `all-fixes.patch` applies with `git apply` to a clean `examples/shop`, and then all 9 generated specs pass locally (9 passed, 6.2 s). The broken-link fix still corrects the footer `href` from `/shiping` to `/shipping`. An earlier run of this branch was 8/9: the repro specs shared one database, so rows left by earlier specs made an exact locator match two "Remove" buttons. Each spec now runs on a restored database snapshot. The broken-link fix now edits the footer `href` from `/shiping` to `/shipping` instead of adding a route. An earlier run of this version on a shop without a `/shipping` page was 6/7: the guard rejected both attempts to add a page, and no existing page was left to link to.

![Fixes section](docs/img/role-fix-card.png)

## Use from your agent

ForkQA ships an MCP server (`forkqa mcp`, stdio) and an agent skill, so Claude Code, Codex, Cursor and any other MCP client can run it on the app they are editing.

### 1. Build and point your agent at it

```bash
git clone git@github.com:cvpfus/forkqa.git && cd forkqa && npm install && npm run build
export ARCHIL_API_KEY=...   # sandboxes, https://console.archil.com
export XAI_API_KEY=...      # only for fix:true
```

Below, `/abs/path/forkqa` is where you cloned it. The server reads `ARCHIL_API_KEY` and `XAI_API_KEY` from its own environment; they are never returned in tool output or logs.

**Claude Code** (docs: `claude mcp add`, everything after `--` is the server command):

```bash
claude mcp add --env ARCHIL_API_KEY=$ARCHIL_API_KEY --env XAI_API_KEY=$XAI_API_KEY --transport stdio forkqa -- node /abs/path/forkqa/dist/cli.js mcp
```

**Cursor**: `.cursor/mcp.json` in your project (or `~/.cursor/mcp.json` for every project):

```json
{
  "mcpServers": {
    "forkqa": {
      "command": "node",
      "args": ["/abs/path/forkqa/dist/cli.js", "mcp"],
      "env": { "ARCHIL_API_KEY": "${env:ARCHIL_API_KEY}", "XAI_API_KEY": "${env:XAI_API_KEY}" }
    }
  }
}
```

**Codex**: `~/.codex/config.toml` (or `.codex/config.toml` in a trusted project). `env_vars` forwards variables from your shell, so no key is written to disk:

```toml
[mcp_servers.forkqa]
command = "node"
args = ["/abs/path/forkqa/dist/cli.js", "mcp"]
env_vars = ["ARCHIL_API_KEY", "XAI_API_KEY"]
```

Or `codex mcp add forkqa --env ARCHIL_API_KEY=... -- node /abs/path/forkqa/dist/cli.js mcp`.

**Any other MCP client**: a stdio server with command `node`, args `["/abs/path/forkqa/dist/cli.js", "mcp"]` and the two env vars. `npm link` also puts `forkqa` on your PATH, then the command is just `forkqa mcp`.

### 2. Tools

| Tool | What it does |
| --- | --- |
| `forkqa_run` | Starts a background run (`path`, `start`, `port`, `fix`, `maxBranches`, `maxDepth`, `maxPages`, `concurrency`, `sequential`, `out`, `keepDisk`, `fixModel`), returns a `runId` at once. One active run at a time. |
| `forkqa_status` | `state` (running, done, failed), `phase`, branches done, last log lines. |
| `forkqa_findings` | Compact bug list: id, detector, severity, page, triggering action, branch path, repro spec path, screenshot path, report path. |
| `forkqa_fixes` | Per-bug fix status and patch (inline when small, else a file path), plus `all-fixes.patch`. Nothing is applied. |
| `forkqa_run_and_wait` | Blocking variant with MCP progress notifications. A run takes about 70-210 s, so prefer `forkqa_run` + `forkqa_status` if your client has a short tool timeout. |

Runs write to `./forkqa-report/<runId>/` in the server's working directory (override with `out`). Try it without an agent: `node scripts/mcp-client-demo.mjs examples/shop --fix` drives the server with the SDK client.

### 3. Install the skill

The skill (`skills/forkqa/SKILL.md`, [agentskills.io](https://agentskills.io) format) tells the agent when to run ForkQA, how to read findings and to review patches before `git apply`. Copy or symlink the folder into your agent's skills directory:

| Agent | Project | All projects |
| --- | --- | --- |
| Claude Code | `.claude/skills/forkqa/` | `~/.claude/skills/forkqa/` |
| Codex | `.agents/skills/forkqa/` | `~/.agents/skills/forkqa/` |
| Cursor | `.cursor/skills/forkqa/` (or `.agents/skills/`) | `~/.cursor/skills/forkqa/` |

```bash
mkdir -p ~/.claude/skills && ln -s /abs/path/forkqa/skills/forkqa ~/.claude/skills/forkqa
```

## Detectors

All detectors are deterministic. They run on every page and after every action:

| Detector | Catches |
|---|---|
| HTTP 5xx | server crashes after an action (screenshot shows the button that was clicked) |
| Console errors / uncaught exceptions | client-side breakage |
| axe-core (serious + critical) | missing labels, contrast, names, etc. |
| 375px viewport overflow | layouts that scroll sideways or push buttons off-screen |
| Broken links | same-origin links that return 4xx/5xx |
| XSS probe | `<b data-forkqa-xss>` typed into text fields coming back as a live element |
| Empty-submit data integrity | an all-empty form submission that still adds a row to any SQLite table in the app (the branch's DB is diffed before and after) |

## Architecture

```mermaid
flowchart LR
  subgraph Host["Your machine: forkqa CLI (TypeScript)"]
    CLI[cli.ts] --> EX[explore.ts<br/>state tree + pool of 5]
    EX --> REP[report.ts<br/>index.html + tests]
  end
  subgraph Archil["Archil (aws-us-east-1)"]
    D[(run disk<br/>app + Chromium + libs)]
    D -- "checkpoint cp-root" --> B1[(branch n1)]
    D --> B2[(branch n2)]
    D --> B3[(branch n3 ...)]
    B2 -- "checkpoint cp-n2" --> B21[(branch n8)]
    S0[[sandbox: crawl]] --- D
    S1[[sandbox: action]] --- B1
    S2[[sandbox: action]] --- B2
    S3[[sandbox: action]] --- B3
    S4[[sandbox: action]] --- B21
  end
  CLI -- "createDisk, putObject(app), exec(setup.sh)" --> D
  EX -- "createBranch + getDisk(branch).exec(agent.mjs)" --> B1
  B1 -- "findings JSON + screenshots (getObject)" --> REP
```

- **`src/cli.ts`** parses flags, creates a throwaway disk, uploads the app, installs Chromium, runs the explorer, writes the report, and deletes the disk. Archil can't delete branches one by one, so deleting the run disk is how the branches go away.
- **`src/explore.ts`** crawls on the root disk, then runs a pool of 5 workers. Each worker creates a branch from the parent's checkpoint, runs one action on it, and queues the children of any new state.
- **`agent/agent.mjs`** runs inside each sandbox. It starts the app, drives Playwright, runs the detectors, stops the app and checkpoints the disk with `archil checkpoints create`.
- **`src/report.ts`** renders the self-contained HTML (inline CSS, SVG tree, base64 screenshots) and the Playwright specs.

The Archil calls it relies on (npm `disk` SDK):

```ts
const { disk } = await archil.createDisk({ name });               // throwaway run disk
await disk.putObject("app/server.mjs", bytes);                   // upload the app
await disk.exec(cmd, { stream: true });                          // microVM with the disk at /mnt/archil
// inside the sandbox: archil checkpoints create /mnt/archil cp-root
const b = await disk.createBranch({ name, fromCheckpoint, fromBranch });
await (await archil.getDisk(b.filesystem_id)).exec(cmd, { stream: true });  // run on the branch
await disk.delete();                                             // removes the branches too
```

## Known limits

- JS-only actions are found by a heuristic: visible, enabled `<button>`, `[onclick]`, `[role=button]` and `input[type=button]` elements that are not real links or form submit buttons. Elements with `aria-expanded`/`aria-haspopup`, tabs, and labels like "close" or "menu" are skipped as pure UI toggles. Drag, hover and keyboard-only actions are not explored.
- Click targets are re-found by the locator recorded when they were listed. Icon-only buttons and buttons that share a name are told apart by the text of their row, list item or card. If no surrounding text is unique, the fallback is a position (`nth`), which breaks if the order of elements changes between listing and replay. Accessible names are computed by a small approximation (aria-label, aria-labelledby, text, value, title, image alt), not by the full accname algorithm. A locator that matches 0 or 2+ elements on replay is reported as "target not found / ambiguous" and not clicked; this also happens when an earlier step in the same branch removed the element, for example decreasing the last unit of a cart row and then trying to remove that row.
- Cookies and localStorage carry over between branches through a storage-state file on the disk. Anything kept in server memory instead of on disk is not forked.
- Each run spends about 30 s installing Chromium on a fresh disk.
- An optional LLM vision judge is planned but not implemented.
- Auto-fix sends the app's text sources to the LLM provider (up to 200 KB) and only edits those files. The root-cause guard is a heuristic on added lines, so it can reject a legitimate patch that adds a route, and it cannot tell a good fix from a bad one that avoids adding routes. Fixes still only have to satisfy the generated specs.
- Over MCP only one run can be active at a time (the Archil free plan allows 5 concurrent execs). Run state is kept in memory: restarting the MCP server forgets earlier runIds, but their report folders stay on disk.

## License

MIT
