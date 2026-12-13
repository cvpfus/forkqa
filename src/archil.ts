import * as archil from "disk";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export type Disk = archil.Disk;
export const AGENT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "agent");
const SANDBOX_ENV = "export PLAYWRIGHT_BROWSERS_PATH=/mnt/archil/pw/browsers LD_LIBRARY_PATH=/mnt/archil/pw/libs; ";

export interface ExecOut { ms: number; exitCode?: number; stdout: string; stderr: string }

/** Run a bash script in a fresh microVM with this disk (or branch) mounted at /mnt/archil. */
export async function bash(disk: Disk, script: string): Promise<ExecOut> {
  const t = Date.now();
  const b64 = Buffer.from(script).toString("base64");
  const proc = await disk.exec(`echo ${b64} | base64 -d > /tmp/s.sh && bash /tmp/s.sh`, { stream: true });
  const res = await proc.wait();
  return { ms: Date.now() - t, exitCode: res.exitCode, stdout: res.stdout, stderr: res.stderr };
}

export async function createRunDisk(runId: string): Promise<Disk> {
  const { disk } = await archil.createDisk({ name: `forkqa-run-${runId}` });
  return disk;
}

export async function setupBrowser(disk: Disk): Promise<ExecOut> {
  const out = await bash(disk, fs.readFileSync(path.join(AGENT_DIR, "setup.sh"), "utf8"));
  if (!out.stdout.includes("FORKQA_SETUP_OK")) throw new Error("sandbox setup failed: " + out.stderr.slice(-800));
  return out;
}

const SKIP = new Set(["node_modules", ".git", "forkqa-report", ".next", "dist", ".DS_Store"]);
export function listAppFiles(dir: string, rel = ""): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    if (SKIP.has(e.name) || /\.(db|sqlite3?)(-journal|-wal|-shm)?$/i.test(e.name)) continue;
    const r = path.join(rel, e.name);
    if (e.isDirectory()) out.push(...listAppFiles(dir, r));
    else if (e.isFile()) out.push(r);
  }
  return out;
}

export async function uploadApp(disk: Disk, appDir: string): Promise<number> {
  const files = listAppFiles(appDir);
  for (let i = 0; i < files.length; i += 8)
    await Promise.all(files.slice(i, i + 8).map((f) => disk.putObject("app/" + f.split(path.sep).join("/"), fs.readFileSync(path.join(appDir, f)))));
  await disk.putObject("forkqa/agent.mjs", fs.readFileSync(path.join(AGENT_DIR, "agent.mjs")));
  await disk.putObject("forkqa/locator.mjs", fs.readFileSync(path.join(AGENT_DIR, "locator.mjs")));
  return files.length;
}

export function needsInstall(appDir: string): boolean {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(appDir, "package.json"), "utf8"));
    return Object.keys(pkg.dependencies ?? {}).length > 0;
  } catch { return false; }
}

export async function runAgent(disk: Disk, job: object): Promise<{ ms: number; result: any; raw: ExecOut }> {
  const b64 = Buffer.from(JSON.stringify(job)).toString("base64");
  const raw = await bash(disk, SANDBOX_ENV + "node /mnt/archil/forkqa/agent.mjs " + b64);
  const line = raw.stdout.split("\n").find((l) => l.startsWith("FORKQA_RESULT "));
  if (!line) throw new Error(`agent produced no result (exit ${raw.exitCode}): ${(raw.stdout + raw.stderr).slice(-1200)}`);
  return { ms: raw.ms, result: JSON.parse(line.slice("FORKQA_RESULT ".length)), raw };
}

export async function branchDisk(root: Disk, name: string, fromCheckpoint: string, fromBranch: string | null): Promise<{ disk: Disk; ms: number }> {
  const t = Date.now();
  const b = await root.createBranch({ name, fromCheckpoint, ...(fromBranch ? { fromBranch } : {}) });
  const disk = await archil.getDisk(b.filesystem_id);
  return { disk, ms: Date.now() - t };
}

export async function getDiskById(id: string): Promise<Disk> { return archil.getDisk(id); }
