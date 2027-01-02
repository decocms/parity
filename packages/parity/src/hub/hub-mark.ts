/**
 * What a hub killed with SIGKILL leaves running: its agents (the Claude Code process each dispatch starts), the
 * `parity` children of its steps, the browsers those start, a build. Nothing stops them: they lost their parent, not
 * their work, and a fixer still running beside the next hub's pushes to the same branch.
 *
 * They are told apart by a mark, never by a name (other people's `claude` and `node` run on the same machine): a
 * random value this process puts in its environment before it runs a migration, which every child inherits
 * (`INHERITED` in dispatch.ts lets it through the agents' scrubbed environment) and passes on to its own children. The
 * run's lease records it (`run-loop.ts`). The next holder of a lease whose holder is dead ends the processes that
 * carry that mark, and only those: a random value of a dead process can be in no other environment.
 *
 * What a person started from the hub and is made to outlive it (a chat, a task, a re-index: `detached`, with its exit
 * read from a file) is started with `UNMARKED`: it is not the run's, and the next hub picks it up instead.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { alive } from "./dir-lock.ts";

export const MARK_ENV = "PARITY_HUB_MARK";
/** Spread last into the environment of a child that has to outlive the hub. `spawn` leaves an undefined value out. */
export const UNMARKED = { [MARK_ENV]: undefined };
let mine: string | undefined;

/** This process's mark, set in its environment the first time it is asked for. An inherited one is replaced: it is the parent's. */
export function hubMark(): string {
  if (!mine) {
    mine = `${process.pid}-${randomBytes(8).toString("hex")}`;
    process.env[MARK_ENV] = mine;
  }
  return mine;
}

/** The processes whose environment carries `mark`, but this one. null = this system cannot say. */
export function marked(mark: string): number[] | null {
  const want = `${MARK_ENV}=${mark}`;
  const out: number[] = [];
  if (process.platform === "linux") {
    let pids: string[];
    try {
      pids = readdirSync("/proc").filter((d) => /^\d+$/.test(d));
    } catch {
      return null;
    }
    for (const d of pids) {
      try {
        // Another user's process is unreadable here, and cannot be a child of ours.
        if (readFileSync(`/proc/${d}/environ`, "latin1").split("\0").includes(want))
          out.push(Number(d));
      } catch {}
    }
  } else if (process.platform === "darwin") {
    // `ps -E` appends each process's environment to its command line (the user's own processes only).
    const r = spawnSync("ps", ["-wwEax", "-o", "pid=,command="], {
      encoding: "utf8",
      timeout: 5000,
      maxBuffer: 64 << 20,
    });
    if (r.status !== 0) return null;
    for (const line of r.stdout.split("\n")) {
      const m = /^\s*(\d+)\s(.*)$/.exec(line);
      if (m && ` ${m[2]} `.includes(` ${want} `)) out.push(Number(m[1]));
    }
  } else return null;
  return out.filter((p) => p !== process.pid);
}

/**
 * End what a dead holder left running: SIGTERM, then SIGKILL to what is still there after `graceMs`. `unknown` when
 * this system cannot list environments: said, never read as "nothing was left".
 */
export async function endMarked(
  mark: string,
  graceMs = 3000,
): Promise<{ status: "ok"; ended: number[] } | { status: "unknown"; reason: string }> {
  const found = marked(mark);
  if (found === null)
    return {
      status: "unknown",
      reason: `${process.platform} does not say which processes carry the mark`,
    };
  const send = (pid: number, sig: NodeJS.Signals) => {
    try {
      process.kill(pid, sig);
    } catch {}
  };
  for (const p of found) send(p, "SIGTERM");
  const end = Date.now() + graceMs;
  while (found.some((p) => alive(p)) && Date.now() < end) await delay(50);
  for (const p of found) if (alive(p)) send(p, "SIGKILL");
  return { status: "ok", ended: found };
}
