# ForkQA

**Fork-powered UI QA.** ForkQA crawls your web app inside [Archil](https://archil.com) sandboxes. Every risky click (form submit, JS-only button, delete, checkout) runs on its **own copy-on-write branch of the disk**, so destructive paths get explored safely, in parallel, each with a private copy of the app and its database. You get a polished HTML bug report and a Playwright regression test for every bug.

```
npx forkqa ./my-app --start "npm start" --port 3000
```

![ForkQA report](docs/img/js-report.png)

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
5. Buttons outside forms (`<button>`, `[onclick]`, `role=button`) are branched the same way. The click measures its own effect (a POST/PUT/PATCH/DELETE request or a DOM change), and only branches where something changed are explored further.
6. A branch that reaches a new state (an item in the cart, say) is checkpointed again and its own risky actions get branched. That builds a **state tree**, which is how ForkQA reaches "remove an item from the cart". That bug only exists after another destructive action.

## Measured on the demo shop

Real runs against [`examples/shop`](examples/shop) (7 planted bugs, one of them behind a JS-only button) on Archil `aws-us-east-1` (free plan, 2 vCPU sandboxes), on 13 Dec 2026.

| | Parallel (5 sandboxes) | `--sequential` |
|---|---|---|
| Planted bugs found | **7 / 7**, 0 false positives | 7 / 7 |
| Disk branches explored | 25 (depth 2) | 25 |
| Branch phase wall time | **25.0 s and 26.6 s** (two runs) | 110.7 s |
| Total wall time (setup, crawl, branches) | 69.3–75.5 s | 150.6 s |

- The branch phase is about **4.2–4.4× faster** in parallel than truly sequential (110.7 s vs 25.0–26.6 s).
- Without the JS-action branching, the same shop gives 6 / 7 over 19 branches (63.3 s, branch phase 20.4 s). The JS-only "−" quantity button is never clicked.
- Fixed costs per run: about 32 s to put Chromium and its libs on a fresh disk, then about 4 s to crawl 5 pages.
- The 7 generated Playwright tests all **fail against the buggy shop**, for the right reason. They are real repros.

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
| `--max-branches <n>` | `24` | cap on branches |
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

**Measured on the demo shop** (13 Dec 2026, grok-4.7): **7/7 fixed** in 7 attempts, in a 70.1 s fix phase (143.5 s for the whole run including exploration and cleanup). `all-fixes.patch` applies with `git apply` to a clean `examples/shop`, and then all 7 generated specs pass locally. The broken-link fix now edits the footer `href` from `/shiping` to `/shipping` instead of adding a route. An earlier run of this version on a shop without a `/shipping` page was 6/7: the guard rejected both attempts to add a page, and no existing page was left to link to.

![Fixes section](docs/img/js-fixes-top.png)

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

- JS-only actions are found by a heuristic: visible, enabled `<button>`, `[onclick]`, `[role=button]` and `input[type=button]` elements that are not real links or form submit buttons. Elements with `aria-expanded`/`aria-haspopup`, tabs, and labels like "close" or "menu" are skipped as pure UI toggles. Click targets without a stable `id`, `aria-label` or text (icon-only buttons with no name) are matched by tag and text, so they may be missed or replayed on the wrong element. Drag, hover and keyboard-only actions are not explored.
- Cookies and localStorage carry over between branches through a storage-state file on the disk. Anything kept in server memory instead of on disk is not forked.
- Each run spends about 30 s installing Chromium on a fresh disk.
- An optional LLM vision judge is planned but not implemented.
- Auto-fix sends the app's text sources to the LLM provider (up to 200 KB) and only edits those files. The root-cause guard is a heuristic on added lines, so it can reject a legitimate patch that adds a route, and it cannot tell a good fix from a bad one that avoids adding routes. Fixes still only have to satisfy the generated specs.

## License

MIT
