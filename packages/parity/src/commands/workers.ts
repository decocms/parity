/**
 * `parity workers up|status|down --backend local|conductor-cloud|deco-sandbox`
 *
 * Start N headless workers on one migration plan. The backend is just WHERE a worker runs.
 * What `up` started is recorded in `<dir>/workers.json`, so `status` and `down` act on exactly
 * that and never on something they would have to guess by name.
 *
 * `local` spawns detached `claude -p` the way `hooks/lib/spawn-claude.mjs` does (same flags, log
 * file instead of a terminal); the published CLI cannot import the plugin's hooks, hence the copy.
 * Local workers share one `migration-plan.json` and coordinate through the page lease.
 *
 * `conductor-cloud` goes through the `conductor` CLI, the same client `hooks/resume-when-ready.mjs`
 * drives (auth: CONDUCTOR_API_TOKEN / CONDUCTOR_API_KEY / the keychain login; PARITY_CONDUCTOR_BIN
 * overrides the binary). Each worker is its own cloud workspace, i.e. its own clone: a lease
 * taken in one clone is invisible to the others, so the lease cannot keep two of them off the same
 * page. `up` therefore splits the open pages between the workers up front, disjointly, and each
 * worker only ever touches its own list.
 *
 * `deco-sandbox` stays a dry run. `SANDBOX_ENSURE` provisions a sandbox and returns its daemon's
 * address, but takes no command to run, and nothing in the control plane's tool list starts a
 * process in it. Parity also has no authenticated client for the control plane (the MCP server
 * is OAuth'd by Claude Code, not by a token this CLI could read). Without `--dry-run` it exits 1,
 * so a script never mistakes "printed a plan" for "workers are running".
 */
import { spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import chalk from "chalk";
import { emitEvent } from "../events.ts";
import { CLAIM_RENEW_MS, isExpired, loadPlan } from "../migrate/plan.ts";

const BACKENDS = ["local", "conductor-cloud", "deco-sandbox"] as const;
type Backend = (typeof BACKENDS)[number];

export interface WorkerRecord {
  id: string;
  backend: "local" | "conductor-cloud";
  /** pid (local) or Conductor workspace id. */
  ref: string;
  startedAt: string;
  /** conductor-cloud only: the pages this worker was given. */
  pages?: string[];
}

const conductorBin = () => process.env.PARITY_CONDUCTOR_BIN ?? "conductor";
const workersFile = (dir: string) => join(dir, "workers.json");

export function readWorkers(dir: string): WorkerRecord[] {
  const f = workersFile(dir);
  return existsSync(f) ? (JSON.parse(readFileSync(f, "utf8")).workers ?? []) : [];
}

function writeWorkers(dir: string, workers: WorkerRecord[]): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(workersFile(dir), `${JSON.stringify({ workers }, null, 2)}\n`);
}

export function workerPrompt(dir: string, id: string): string {
  const d = JSON.stringify(dir);
  return [
    `You are parity worker ${id}. Loop until \`parity plan claim\` has nothing left:`,
    `1. TOKEN=$(parity plan claim --by ${id} --dir ${d}) — exit 2 means nothing is free: stop. The claimed page is on stderr.`,
    `2. While you work the page, keep the lease alive in the background: \`while parity plan heartbeat <page> "$TOKEN" --dir ${d}; do sleep ${CLAIM_RENEW_MS / 1000}; done\`. If it exits 2 (claim-lost), stop working that page at once: another worker owns it now.`,
    `3. Port the page, then record it with \`parity plan set-page-status <page> <code|done> --token "$TOKEN" --dir ${d}\` (exit 2 = claim-lost: discard, do not retry).`,
    `4. \`parity plan release <page> "$TOKEN" --dir ${d}\`, stop the heartbeat loop, and claim the next page.`,
  ].join("\n");
}

/** A worker in its own clone: no shared lease, so it gets a fixed page list instead. */
export function remoteWorkerPrompt(id: string, pages: string[]): string {
  return [
    `You are parity worker ${id}, running in your own clone of the repo. Other workers run in other clones on other pages.`,
    `Port ONLY these pages, in order, and nothing else: ${pages.map((p) => JSON.stringify(p)).join(", ")}.`,
    "For each: port it, record it with `parity plan set-page-status <page> <code|done> --dir .parity`, and commit.",
    "When the list is done, push your branch and open a pull request. Do not claim or touch any other page.",
  ].join("\n");
}

/**
 * Split the open pages (pending first, then code; none held by a live claim) round-robin. Order
 * matches `claimRow`, so remote workers start where local ones would.
 */
export function partitionPages(dir: string, n: number, now = Date.now()): string[][] {
  const plan = loadPlan(dir);
  const free = (p: { claim?: Parameters<typeof isExpired>[0] }) =>
    !p.claim || isExpired(p.claim, now);
  const open = plan
    ? [
        ...plan.pages.filter((p) => (p.status ?? "pending") === "pending" && free(p)),
        ...plan.pages.filter((p) => p.status === "code" && free(p)),
      ].map((p) => p.path)
    : [];
  const parts: string[][] = Array.from({ length: n }, () => []);
  open.forEach((p, i) => parts[i % n]?.push(p));
  return parts.filter((p) => p.length > 0);
}

function sh(cmd: string, args: string[], cwd?: string) {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8" });
  return {
    ok: r.status === 0,
    out: r.stdout ?? "",
    err: (r.stderr || r.error?.message || `exit ${r.status}`).trim(),
  };
}

export function workersUpCommand(opts: {
  backend: string;
  n: string | number;
  dir: string;
  dryRun?: boolean;
  projectId?: string;
  branch?: string;
}): number {
  const backend = opts.backend as Backend;
  const n = Number(opts.n);
  if (!BACKENDS.includes(backend)) {
    console.error(
      chalk.red(`Unknown backend "${opts.backend}". Use one of: ${BACKENDS.join(", ")}`),
    );
    return 1;
  }
  if (!Number.isInteger(n) || n < 1) {
    console.error(chalk.red(`-n must be a positive integer, got "${opts.n}"`));
    return 1;
  }
  const dir = resolve(opts.dir);
  const cwd = resolve(dir, "..");
  const ids = Array.from({ length: n }, (_, i) => `worker-${i + 1}`);

  if (backend === "deco-sandbox") return sandboxDryRun(ids, cwd, opts.dryRun);
  if (backend === "conductor-cloud") return conductorUp(dir, cwd, n, opts);

  const claude = process.env.PARITY_CLAUDE_BIN ?? "claude";
  if (opts.dryRun) {
    for (const id of ids)
      console.log(
        `${claude} --permission-mode acceptEdits -p <worker prompt for ${id}>  (cwd ${cwd})`,
      );
    console.log(`\n${workerPrompt(dir, ids[0] as string)}`);
    return 0;
  }
  const logDir = join(dir, "workers");
  mkdirSync(logDir, { recursive: true });
  const records: WorkerRecord[] = [];
  for (const id of ids) {
    const log = openSync(join(logDir, `${id}.log`), "a");
    try {
      const child = spawn(
        claude,
        ["--permission-mode", "acceptEdits", "-p", workerPrompt(dir, id)],
        {
          cwd,
          detached: true,
          stdio: ["ignore", log, log],
          env: { ...process.env, PARITY_AGENT: id, CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH: "2" },
        },
      );
      child.on("error", (e) => console.error(chalk.red(`${id}: ${e.message}`)));
      child.unref();
      if (child.pid) {
        records.push({
          id,
          backend,
          ref: String(child.pid),
          startedAt: new Date().toISOString(),
        });
        console.log(`${chalk.green("✓")} ${id} pid ${child.pid} → ${join(logDir, `${id}.log`)}`);
      }
    } finally {
      closeSync(log);
    }
  }
  writeWorkers(dir, [...readWorkers(dir), ...records]);
  emitEvent(dir, "workers-up", { backend, n, started: records.length });
  return records.length === n ? 0 : 1;
}

function conductorUp(
  dir: string,
  cwd: string,
  n: number,
  opts: { dryRun?: boolean; projectId?: string; branch?: string },
): number {
  const parts = partitionPages(dir, n);
  if (parts.length === 0) {
    console.error(
      chalk.red(`No open page in ${join(dir, "migration-plan.json")}: nothing to hand a worker.`),
    );
    return 1;
  }
  if (parts.length < n)
    console.error(chalk.yellow(`Only ${parts.length} open page(s): starting ${parts.length}.`));
  // The workspace clones the repo, so the plan it reads is the one on this branch upstream.
  const branch = opts.branch ?? sh("git", ["rev-parse", "--abbrev-ref", "HEAD"], cwd).out.trim();
  let source: string[];
  if (opts.projectId) source = ["--project-id", opts.projectId];
  else {
    const origin = sh("git", ["remote", "get-url", "origin"], cwd);
    if (!origin.ok) {
      console.error(
        chalk.red(`Pass --project-id, or run from a repo with an origin: ${origin.err}`),
      );
      return 1;
    }
    source = ["--repo-url", origin.out.trim()];
  }
  const argv = parts.map((pages, i) => {
    const id = `worker-${i + 1}`;
    return {
      id,
      pages,
      args: [
        "--json",
        "workspace",
        "create",
        ...source,
        ...(branch && branch !== "HEAD" ? ["--branch", branch] : []),
        "--name",
        `parity ${id}`,
        "--agent",
        "claude",
        "--env",
        `PARITY_AGENT=${id}`,
        "--message",
        remoteWorkerPrompt(id, pages),
      ],
    };
  });
  if (opts.dryRun) {
    for (const a of argv) console.log(JSON.stringify([conductorBin(), ...a.args]));
    return 0;
  }
  const records: WorkerRecord[] = [];
  let failure: string | undefined;
  for (const { id, pages, args } of argv) {
    const r = sh(conductorBin(), args, cwd);
    let ref: string | undefined;
    try {
      const j = JSON.parse(r.out);
      ref = j.id ?? j.workspaceId ?? j.workspace?.id;
    } catch {}
    if (!r.ok || !ref) {
      failure = `${id}: conductor workspace create failed: ${r.ok ? `no workspace id in ${r.out.slice(0, 200)}` : r.err}`;
      break; // an auth or quota error would only repeat N times
    }
    records.push({
      id,
      backend: "conductor-cloud",
      ref,
      startedAt: new Date().toISOString(),
      pages,
    });
    console.log(`${chalk.green("✓")} ${id} workspace ${ref} (${pages.length} page(s))`);
  }
  // Record what did start even on failure, so `down` can stop it.
  writeWorkers(dir, [...readWorkers(dir), ...records]);
  emitEvent(dir, "workers-up", { backend: "conductor-cloud", n, started: records.length });
  if (failure) {
    console.error(chalk.red(failure));
    return 1;
  }
  return 0;
}

function sandboxDryRun(ids: string[], cwd: string, dryRun?: boolean): number {
  if (dryRun) {
    // Matches the control plane's SANDBOX_ENSURE input schema. Placeholders in <> are the
    // caller's; no credential goes in here.
    const origin = sh("git", ["remote", "get-url", "origin"], cwd).out.trim() || "<clone url>";
    const requests = ids.map((id) => ({
      tool: "SANDBOX_ENSURE",
      arguments: {
        id: { userId: "<user id>", projectRef: `parity-${id}` },
        opts: {
          purpose: "harness-run",
          repo: { cloneUrl: origin, userName: "<git user>", userEmail: "<git email>" },
          env: { PARITY_AGENT: id },
        },
      },
      missing: "start the worker in the sandbox — no control-plane tool does this yet",
    }));
    console.log(JSON.stringify(requests, null, 2));
  }
  console.error(
    chalk.yellow(
      "backend deco-sandbox is not wired: SANDBOX_ENSURE provisions a sandbox but cannot start a command in it, and parity has no control-plane client. Nothing was started.",
    ),
  );
  return dryRun ? 0 : 1;
}

function localAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function workersStatusCommand(opts: { dir: string }): number {
  const dir = resolve(opts.dir);
  const workers = readWorkers(dir);
  if (workers.length === 0) {
    console.log("No workers recorded in workers.json.");
    return 0;
  }
  let failed = 0;
  for (const w of workers) {
    let state: string;
    if (w.backend === "local") state = localAlive(Number(w.ref)) ? "running" : "exited";
    else {
      const r = sh(conductorBin(), ["--json", "workspace", "status", w.ref]);
      if (r.ok) {
        try {
          const j = JSON.parse(r.out);
          state = j.status ?? j.state ?? r.out.trim();
        } catch {
          state = r.out.trim();
        }
      } else {
        failed++;
        state = chalk.red(`unknown (${r.err})`);
      }
    }
    console.log(`${w.id}  ${w.backend}  ${w.ref}  ${state}`);
  }
  return failed ? 1 : 0;
}

export function workersDownCommand(opts: { dir: string }): number {
  const dir = resolve(opts.dir);
  const left: WorkerRecord[] = [];
  for (const w of readWorkers(dir)) {
    let err: string | undefined;
    if (w.backend === "local") {
      const pid = Number(w.ref);
      // Detached: the worker leads its own process group, so -pid also stops its heartbeat loop.
      if (localAlive(pid))
        try {
          process.kill(-pid, "SIGTERM");
        } catch (e) {
          err = (e as Error).message;
        }
    } else {
      const r = sh(conductorBin(), ["workspace", "archive", w.ref]);
      if (!r.ok) err = r.err;
    }
    if (err) {
      left.push(w);
      console.error(chalk.red(`${w.id} (${w.ref}): not stopped: ${err}`));
    } else console.log(`${chalk.green("✓")} ${w.id} stopped`);
  }
  // Only what failed to stop stays recorded, so a rerun retries exactly that.
  writeWorkers(dir, left);
  emitEvent(dir, "workers-down", { left: left.length });
  return left.length ? 1 : 0;
}
