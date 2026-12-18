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
export function parseLsof(text: string): Array<{ pid: number; command?: string; names: string[] }> {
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

export const inside = (cwd: string, root: string) => cwd === root || cwd.startsWith(`${root}/`);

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

/** The linked worktree a listener's cwd sits in (`<root>/<name>`), or null when it is not under `root`. */
function worktreeOf(cwd: string | null, root: string): string | null {
  if (!cwd || cwd === root || !inside(cwd, root)) return null;
  return join(root, cwd.slice(root.length + 1).split("/")[0] ?? "");
}

export interface PrHead {
  headRefName: string;
  state: string;
  /** The PR's last commit: published work even after the remote branch was deleted by the merge. */
  headRefOid?: string;
  /** A fork's PR can reuse a branch name of ours; it says nothing about our worktree. */
  isCrossRepository?: boolean;
}

/**
 * Pure. Listeners serving a worktree whose branch's PR has MERGED and has no PR still open: the
 * fix is in the target, so the dev server only holds memory (a live run kept eight `next start`
 * up, several for PRs merged hours earlier, because the worktree-removal step is skipped when the
 * merge goes through a runner or a porter's PR).
 *
 * False positives are what this guards against, so the rule is narrow: the branch must be a named
 * one (a detached `rN-main` preview has none, and is never matched), never the default branch (the
 * main checkout's own server), and every PR ever opened from that name must be settled — a branch
 * name reused for a new open PR keeps its server. `closed` without a merge is NOT enough: the
 * owner may reopen it. An unreadable branch or PR list is "unknown", never "merged".
 */
export function mergedListeners(
  listeners: Listener[],
  worktreesRoot: string,
  branchOf: (worktree: string) => string | null,
  prs: PrHead[],
): Listener[] {
  const byBranch = new Map<string, PrHead[]>();
  for (const p of prs) byBranch.set(p.headRefName, [...(byBranch.get(p.headRefName) ?? []), p]);
  return listeners.filter((l) => {
    const wt = worktreeOf(l.cwd?.replace(/ \(deleted\)$/, "") ?? null, worktreesRoot);
    if (!wt) return false;
    const branch = branchOf(wt);
    if (!branch || branch === "HEAD" || branch === "main" || branch === "master") return false;
    const heads = byBranch.get(branch) ?? [];
    const st = heads.map((h) => h.state.toUpperCase());
    return st.includes("MERGED") && !st.includes("OPEN");
  });
}

const ROUND_MAIN = /^r(\d+)-main$/;

/**
 * Pure. The detached per-round preview of `main` (`rN-main`) keeps serving after its round ends,
 * and nothing removes it: a live run held four old ones, each a `next start`. A preview is stale
 * only when a NEWER round's (`rM-main`, M > N) is itself listening, so the one the next
 * measurement needs is always up. The newest is never touched; a newer worktree that exists but
 * does not serve yet, a lone preview and any detached worktree not named `rN-main` are kept. A
 * branch that cannot be read, or one that is not detached, is not a preview: unknown never kills.
 */
export function staleRoundPreviews(
  listeners: Listener[],
  worktreesRoot: string,
  branchOf: (worktree: string) => string | null,
): Listener[] {
  const round = (l: Listener) => {
    const wt = worktreeOf(l.cwd?.replace(/ \(deleted\)$/, "") ?? null, worktreesRoot);
    const m = wt ? ROUND_MAIN.exec(wt.slice(worktreesRoot.length + 1)) : null;
    return wt && m && branchOf(wt) === "HEAD" ? Number(m[1]) : null;
  };
  const rounds = listeners.map((l) => ({ l, n: round(l) }));
  const newest = Math.max(-1, ...rounds.map((r) => r.n ?? -1));
  return rounds.filter((r) => r.n !== null && r.n < newest).map((r) => r.l);
}

/**
 * Every PR of the target by head branch and state, or why it could not be read. The reason is
 * returned (and logged by the caller) because "gh failed" used to look exactly like "nothing is
 * merged": the reaper silently did nothing and a run could not tell it had never worked.
 */
export function fetchPrs(
  run: (cmd: string, args: string[], cwd?: string) => string | null,
  dir: string,
): { prs: PrHead[] | null; reason?: string } {
  const raw = run(
    "gh",
    ["pr", "list", "--state", "all", "--limit", "500", "--json", "headRefName,state,headRefOid,isCrossRepository"],
    dir,
  );
  if (raw === null)
    return {
      prs: null,
      reason: "gh failed (missing, not authenticated, offline, or no default repo)",
    };
  try {
    const j = JSON.parse(raw);
    if (Array.isArray(j)) return { prs: (j as PrHead[]).filter((p) => !p.isCrossRepository) };
  } catch {
    /* fall through */
  }
  return { prs: null, reason: "gh output unreadable" };
}

/** `parity capacity --reap`: SIGTERM every orphan listener of `<dir>/.parity/worktrees`. */
export function reapOrphans(
  run: (cmd: string, args: string[], cwd?: string) => string | null,
  o: {
    dir: string;
    dryRun?: boolean;
    /** Already fetched by the caller (`fetchPrs`): one `gh` call per reap. */
    prs?: { prs: PrHead[] | null; reason?: string };
    kill?: (pid: number) => void;
    exists?: (p: string) => boolean;
  },
): { status: "ok" | "unknown"; reason?: string; reaped: Listener[] } {
  const listen = run("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN", "-Fpcn"]);
  if (listen === null) return { status: "unknown", reason: "lsof not available", reaped: [] };
  const pids = [...new Set(parseLsof(listen).map((r) => r.pid))];
  const cwdOut = pids.length ? run("lsof", ["-a", "-d", "cwd", "-p", pids.join(","), "-Fpn"]) : "";
  if (cwdOut === null) return { status: "unknown", reason: "lsof could not read cwds", reaped: [] };
  const kill = o.dryRun ? () => {} : (o.kill ?? ((pid: number) => process.kill(pid, "SIGTERM")));
  const orphans = orphanListeners(
    parseListeners(listen, cwdOut),
    join(o.dir, ".parity", "worktrees"),
    o.exists,
  );
  // Servers of a worktree that still exists but whose PR merged. One `gh` call (settled PRs are
  // permanent facts), and only when some listener could qualify; any failure reaps nothing extra.
  const root = join(o.dir, ".parity", "worktrees");
  const all = parseListeners(listen, cwdOut);
  const orphanPids = new Set(orphans.map((l) => l.pid));
  const live = all.filter((l) => !orphanPids.has(l.pid) && worktreeOf(l.cwd, root));
  const branches = new Map<string, string | null>();
  const branchOf = (wt: string) => {
    if (!branches.has(wt)) {
      const b = run("git", ["-C", wt, "rev-parse", "--abbrev-ref", "HEAD"])?.trim();
      branches.set(wt, b || null);
    }
    return branches.get(wt) ?? null;
  };
  let merged: Listener[] = [];
  if (live.length) {
    const { prs } = o.prs ?? fetchPrs(run, o.dir);
    if (prs?.length) {
      merged = mergedListeners(live, root, branchOf, prs);
    }
  }
  const done = new Set([...orphanPids, ...merged.map((l) => l.pid)]);
  const stale = staleRoundPreviews(
    live.filter((l) => !done.has(l.pid)),
    root,
    branchOf,
  );
  const toKill = [...orphans, ...merged, ...stale];
  const reaped: Listener[] = [];
  for (const pid of new Set(toKill.map((l) => l.pid))) {
    try {
      kill(pid);
      reaped.push(...toKill.filter((l) => l.pid === pid));
    } catch {
      /* exited meanwhile, or not ours to signal */
    }
  }
  return { status: "ok", reaped };
}
