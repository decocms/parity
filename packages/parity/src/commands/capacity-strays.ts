import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pairRuns, parseEvents } from "../timeline/compute.ts";

/**
 * Stray listeners for `parity capacity --strays`: TCP listeners whose process works
 * inside a linked git worktree of the target and that no live agent can own. Each
 * fixer/porter/qa starts a dev server in its own worktree; the rule is "stop what you
 * started", and this is the check that the rule was kept.
 *
 * Unreadable is never "none": without `lsof` the status is `unknown`, and a listener
 * whose owner cannot be judged (live agents exist, the process is under a worktree) is
 * `stray: null`, not `false`.
 */
export interface Listener {
  pid: number;
  port: number;
  cwd: string | null;
  command?: string;
}

export interface StrayReport {
  status: "ok" | "unknown";
  reason?: string;
  /** Agents with a start and no stop in the last LIVE_AGENT_MS; null = the event log was not readable. */
  liveAgents: number | null;
  /** Listeners under a root. `stray`: true = no live agent, false = n/a, null = live agents exist: owner unknown. */
  listeners: Array<Listener & { stray: boolean | null }>;
}

/** A start with no stop older than this is a killed session, not a live agent. */
const LIVE_AGENT_MS = 2 * 3_600_000;

/** `lsof -F` output: `p<pid>` opens a record, `c<command>`, `n<name>` (`*:3000`, `[::1]:5173`, or a path for cwd). */
function parseLsof(text: string): Array<{ pid: number; command?: string; names: string[] }> {
  const out: Array<{ pid: number; command?: string; names: string[] }> = [];
  for (const line of text.split("\n")) {
    const v = line.slice(1);
    if (line[0] === "p" && /^\d+$/.test(v)) out.push({ pid: Number(v), names: [] });
    else if (line[0] === "c") {
      const cur = out.at(-1);
      if (cur) cur.command = v;
    } else if (line[0] === "n") out.at(-1)?.names.push(v);
  }
  return out;
}

export function parseListeners(listenOut: string, cwdOut: string): Listener[] {
  const cwds = new Map(parseLsof(cwdOut).map((r) => [r.pid, r.names[0] ?? null]));
  return parseLsof(listenOut).flatMap((r) => {
    const ports = new Set(
      r.names.map((n) => /:(\d+)$/.exec(n)?.[1]).filter((p): p is string => !!p),
    );
    return [...ports].map((p) => ({
      pid: r.pid,
      port: Number(p),
      cwd: cwds.get(r.pid) ?? null,
      command: r.command,
    }));
  });
}

const inside = (cwd: string, root: string) => cwd === root || cwd.startsWith(`${root}/`);

/** Pure. `roots` are the worktrees to look under; `liveAgents` null = unknown. */
export function findStrays(
  listeners: Listener[],
  roots: string[],
  liveAgents: number | null,
): StrayReport["listeners"] {
  return listeners
    .filter((l) => l.cwd && roots.some((r) => inside(l.cwd as string, r)))
    .map((l) => ({ ...l, stray: liveAgents === 0 ? true : null }));
}

/** Linked worktrees of `dir`, the main one excluded (the orchestrator's own candidate server runs there). */
function parseWorktrees(porcelain: string): string[] {
  const all = porcelain
    .split("\n")
    .filter((l) => l.startsWith("worktree "))
    .map((l) => l.slice(9));
  return all.slice(1);
}

export function liveAgentsFromLog(parityDir: string, now = Date.now()): number | null {
  const file = join(parityDir, "events.jsonl");
  if (!existsSync(file)) return null;
  const { events } = parseEvents(readFileSync(file, "utf8"));
  return pairRuns(events).runs.filter(
    (r) => r.durationMs === undefined && now - r.startMs < LIVE_AGENT_MS,
  ).length;
}

export function strayReport(
  run: (cmd: string, args: string[]) => string | null,
  o: { dir: string; under?: string; now?: number },
): StrayReport {
  const unknown = (reason: string, liveAgents: number | null = null): StrayReport => ({
    status: "unknown",
    reason,
    liveAgents,
    listeners: [],
  });
  const roots = o.under
    ? [o.under]
    : parseWorktrees(run("git", ["-C", o.dir, "worktree", "list", "--porcelain"]) ?? "");
  if (!roots.length && !o.under)
    return unknown("no linked worktrees found (not a git checkout, or none exist)");
  const listen = run("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN", "-Fpcn"]);
  if (listen === null) return unknown("lsof not available or failed: listeners were not read");
  const pids = parseLsof(listen).map((r) => r.pid);
  const cwdOut = pids.length ? run("lsof", ["-a", "-d", "cwd", "-p", pids.join(","), "-Fpn"]) : "";
  if (cwdOut === null) return unknown("lsof could not read process directories");
  // `--under` is the check at an agent's stop: its owner has just finished, so nothing under
  // its worktree is live by definition, whatever other agents are running.
  const live = o.under ? 0 : liveAgentsFromLog(join(o.dir, ".parity"), o.now);
  return {
    status: "ok",
    liveAgents: live,
    listeners: findStrays(parseListeners(listen, cwdOut), roots, live),
  };
}

/**
 * Pure. Listeners serving a worktree under `worktreesRoot` that no longer exists. The orchestrator
 * removes a fixer's worktree after the merge; a dev server the fixer left up keeps listening with
 * its cwd on the deleted directory (Linux shows `<path> (deleted)`), holding memory nobody owns.
 * A live run had eleven of these. Nothing can be using them: the tree they serve is gone.
 */
export function orphanListeners(
  listeners: Listener[],
  worktreesRoot: string,
  exists: (p: string) => boolean = existsSync,
): Listener[] {
  return listeners.filter((l) => {
    const cwd = l.cwd?.replace(/ \(deleted\)$/, "");
    return !!cwd && cwd !== worktreesRoot && inside(cwd, worktreesRoot) && !exists(cwd);
  });
}

/** `parity capacity --reap`: SIGTERM every orphan listener of `<dir>/.parity/worktrees`. */
export function reapOrphans(
  run: (cmd: string, args: string[]) => string | null,
  o: { dir: string; kill?: (pid: number) => void; exists?: (p: string) => boolean },
): { status: "ok" | "unknown"; reason?: string; reaped: Listener[] } {
  const listen = run("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN", "-Fpcn"]);
  if (listen === null) return { status: "unknown", reason: "lsof not available", reaped: [] };
  const pids = [...new Set(parseLsof(listen).map((r) => r.pid))];
  const cwdOut = pids.length ? run("lsof", ["-a", "-d", "cwd", "-p", pids.join(","), "-Fpn"]) : "";
  if (cwdOut === null) return { status: "unknown", reason: "lsof could not read cwds", reaped: [] };
  const kill = o.kill ?? ((pid: number) => process.kill(pid, "SIGTERM"));
  const orphans = orphanListeners(
    parseListeners(listen, cwdOut),
    join(o.dir, ".parity", "worktrees"),
    o.exists,
  );
  const reaped: Listener[] = [];
  for (const pid of new Set(orphans.map((l) => l.pid))) {
    try {
      kill(pid);
      reaped.push(...orphans.filter((l) => l.pid === pid));
    } catch {
      /* exited meanwhile, or not ours to signal */
    }
  }
  return { status: "ok", reaped };
}
