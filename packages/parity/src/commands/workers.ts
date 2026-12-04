/**
 * `parity workers up --backend local|conductor-cloud|deco-sandbox -n <N> [--dry-run]`
 *
 * Start N headless workers on one migration plan. Workers coordinate only through the page
 * lease in `migration-plan.json` (`parity plan claim|heartbeat|release`), so the backend is just
 * WHERE a worker runs; nothing about it changes how rows are shared.
 *
 * `local` spawns detached `claude -p` the way `hooks/lib/spawn-claude.mjs` does (same flags, log
 * file instead of a terminal); the published CLI cannot import the plugin's hooks, hence the copy.
 * The two remote backends are not wired: `--dry-run` prints the request they would send, and
 * without it they exit 1, so a script never mistakes "printed a plan" for "workers are running".
 */
import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { join, resolve } from "node:path";
import chalk from "chalk";
import { emitEvent } from "../events.ts";
import { CLAIM_RENEW_MS } from "../migrate/plan.ts";

const BACKENDS = ["local", "conductor-cloud", "deco-sandbox"] as const;
type Backend = (typeof BACKENDS)[number];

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

export function workersUpCommand(opts: {
  backend: string;
  n: string | number;
  dir: string;
  dryRun?: boolean;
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

  if (backend !== "local") {
    // ponytail: printed, not sent. Wire the real call when a run needs workers off this machine.
    const requests = ids.map((id) =>
      backend === "conductor-cloud"
        ? {
            tool: "conductor CreateWorkspace + CreateSession",
            repo: cwd,
            session: { name: id, prompt: workerPrompt(".parity", id) },
          }
        : {
            tool: "deco-control-plane SANDBOX_ENSURE",
            repo: cwd,
            command: [
              "claude",
              "--permission-mode",
              "acceptEdits",
              "-p",
              workerPrompt(".parity", id),
            ],
          },
    );
    if (opts.dryRun) console.log(JSON.stringify(requests, null, 2));
    console.error(
      chalk.yellow(
        `backend ${backend} is not wired yet: nothing was started.${opts.dryRun ? " Above is what it would send." : " --dry-run prints the request it would send."}`,
      ),
    );
    return opts.dryRun ? 0 : 1;
  }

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
  let started = 0;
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
          env: { ...process.env, PARITY_AGENT: id },
        },
      );
      child.on("error", (e) => console.error(chalk.red(`${id}: ${e.message}`)));
      child.unref();
      if (child.pid) {
        started++;
        console.log(`${chalk.green("✓")} ${id} pid ${child.pid} → ${join(logDir, `${id}.log`)}`);
      }
    } finally {
      closeSync(log);
    }
  }
  emitEvent(dir, "workers-up", { backend, n, started });
  return started === n ? 0 : 1;
}
