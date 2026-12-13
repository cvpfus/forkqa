# ForkQA

**Fork-powered UI QA.** ForkQA crawls your web app inside [Archil](https://archil.com) sandboxes. Every risky click (submit, delete, checkout) runs on its **own copy-on-write branch of the disk**, so destructive paths get explored safely, in parallel, each with a private copy of the app and its database. You get a polished HTML bug report and a Playwright regression test for every bug.

```
npx forkqa ./my-app --start "npm start" --port 3000
```

![ForkQA report](docs/report.png)

## Why forking matters

Testing a UI means pressing the dangerous buttons: *Delete*, *Checkout*, *Submit with an empty form*. On a shared environment each of those changes the state for the next test, so explorers either avoid them or run them one by one and reset the database in between.

With Archil, ForkQA does this instead:

1. It starts the app once on a throwaway disk and crawls it.
2. It **checkpoints the disk** (about 15 ms inside the sandbox) when it reaches a state with risky actions.
3. For each risky action and input variant (valid, empty, XSS probe), it **creates a branch** from that checkpoint. That is an instant writable fork of the app, its `node_modules`, Chromium, and the SQLite file.
4. Up to 5 sandboxes press those buttons at the same time, each on its own branch. Writes never leak between branches or back to the parent.
5. A branch that reaches a new state (an item in the cart, say) is checkpointed again and its own risky actions get branched. That builds a **state tree**, which is how ForkQA reaches "remove an item from the cart". That bug only exists after another destructive action.

## Measured on the demo shop

These are real runs against [`examples/shop`](examples/shop) on Archil `aws-us-east-1` (free plan, 2 vCPU sandboxes), on 13 Dec 2026.

| | Parallel (5 sandboxes) | `--sequential` |
|---|---|---|
| Planted bugs found | **6 / 6**, 0 false positives | 6 / 6 |
| Disk branches explored | 19 (depth 2) | 19 |
| Branch phase wall time | **18.9–19.6 s** (three runs) | 81.8 s |
| Total wall time | 57.5–61.1 s | 123.1 s |

- The branch phase is **4.3× faster** in parallel than truly sequential (81.8 s vs about 19 s).
- Fixed costs per run: about 30 s to put Chromium and its libs on a fresh disk, then about 4 s to crawl 5 pages.
- One branch takes about 3.2 s (median) for a fresh microVM, app start, Chromium, all detectors and a checkpoint. `createBranch` + `getDisk` adds a median of 1.2 s, measured from the CLI host.
- The 6 generated Playwright tests all **fail against the buggy shop**, for the right reason. They are real repros.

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

**Measured on the demo shop** (13 Dec 2026, grok-4.7): **6/6 fixed** in 7 attempts. One bug (empty quantity) needed the retry. The fix phase took 84 s, and the whole run, crawl and combined check included, took 152 s. `all-fixes.patch` applies with `git apply` to a clean `examples/shop`, and then all 6 generated specs pass locally.

![Fixes section](docs/fixes.png)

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

- Only HTML `<form>` actions are explored. JS-only buttons (`onclick` without a form) are not branched yet.
- Cookies and localStorage carry over between branches through a storage-state file on the disk. Anything kept in server memory instead of on disk is not forked.
- Each run spends about 30 s installing Chromium on a fresh disk.
- An optional LLM vision judge is planned but not implemented.
- Auto-fix sends the app's text sources to the LLM provider (up to 200 KB) and only edits those files. Fixes satisfy the generated specs, which can be narrower than the real intent. The demo's broken-link fix added a `/shiping` route instead of correcting the link, for example.

## License

MIT
