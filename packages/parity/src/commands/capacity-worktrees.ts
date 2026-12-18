import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { basename, join } from "node:path";
import { type PrHead, inside, parseListeners, parseLsof } from "./capacity-strays.ts";

/**
 * `parity capacity --reap`, worktree half. The servers were never the whole cost: a live run held
 * 32 agent worktrees of ~1.2 GB each (a full `node_modules` apiece) for PRs that had merged or
 * closed hours earlier, and 24 GB of a 26 GB `.parity`. Stopping a server frees RAM; only removing
 * the worktree frees the disk, and nothing did.
 *
 * Removal is irreversible, so every rule below is a way to say "keep": the reaper removes a
 * worktree only when it can show that nothing is lost — clean, locked by no one, its work
 * published, its PR settled — and an input it cannot read is "keep", never "remove".
 */

export interface WorktreeFacts {
  /** Directory name under `<dir>/.parity/worktrees`. */
  name: string;
  path: string;
  /** null = detached HEAD. */
  branch: string | null;
  locked: boolean;
  /** `git status --porcelain` empty? null = could not read. */
  dirty: boolean | null;
}

export interface Verdict {
  name: string;
  path: string;
  remove: boolean;
  reason: string;
}

const ROUND_MAIN = /^r(\d+)-main$/;

/**
 * Pure. `published(w)` answers "is everything on this worktree's HEAD somewhere a remote has it?"
 * (null = could not tell) and is asked only of removal candidates: it costs a git call per worktree.
 *
 * - A detached `rN-main` is a round preview of main: removable once the CURRENT round is past N.
 *   The active round's (and any later) is never touched, and an unreadable round keeps them all.
 * - A named branch is removable when its PR is MERGED or CLOSED and none is open. A branch with no
 *   PR is work in progress; main/master is the default branch's own checkout.
 * - Any other detached worktree (a framework-upgrade tree, a hand-made one) is not ours to judge.
 */
export function planWorktrees(
  wts: WorktreeFacts[],
  prs: PrHead[] | null,
  round: number | null,
  published: (w: WorktreeFacts) => boolean | null,
): Verdict[] {
  const keep = (w: WorktreeFacts, reason: string): Verdict => ({
    name: w.name,
    path: w.path,
    remove: false,
    reason,
  });
  return wts.map((w) => {
    if (w.locked) return keep(w, "locked");
    if (w.dirty === null) return keep(w, "could not read git status");
    if (w.dirty) return keep(w, "uncommitted changes");

    let reason: string;
    if (w.branch === null) {
      const m = ROUND_MAIN.exec(w.name);
      if (!m) return keep(w, "detached, not a round preview");
      if (round === null) return keep(w, "current round unknown");
      if (Number(m[1]) >= round) return keep(w, `preview of the active round (r${round})`);
      reason = `round preview r${m[1]} (current r${round})`;
    } else {
      if (w.branch === "main" || w.branch === "master") return keep(w, "default branch");
      if (prs === null) return keep(w, "PR list unreadable");
      const st = prs.filter((p) => p.headRefName === w.branch).map((p) => p.state.toUpperCase());
      if (!st.length) return keep(w, "no PR yet");
      if (st.includes("OPEN")) return keep(w, "PR open");
      reason = st.includes("MERGED") ? "PR merged" : "PR closed";
    }

    const pub = published(w);
    if (pub === null) return keep(w, "could not tell whether its commits are published");
    if (!pub) return keep(w, "unpublished commits");
    return { name: w.name, path: w.path, remove: true, reason };
  });
}

/** `git worktree list --porcelain`, minus the main checkout (first entry). */
export function parseWorktreeList(
  porcelain: string,
  root: string,
): Array<Omit<WorktreeFacts, "dirty"> & { head: string }> {
  const out: Array<Omit<WorktreeFacts, "dirty"> & { head: string }> = [];
  for (const block of porcelain.split("\n\n").slice(1)) {
    const f = (k: string) => new RegExp(`^${k} (.*)$`, "m").exec(block)?.[1];
    const path = f("worktree");
    if (!path || path === root || !inside(path, root)) continue;
    const ref = f("branch");
    out.push({
      name: path.slice(root.length + 1),
      path,
      head: f("HEAD") ?? "",
      branch: ref ? ref.replace(/^refs\/heads\//, "") : null,
      locked: /^locked/m.test(block),
    });
  }
  return out;
}

type Run = (cmd: string, args: string[], cwd?: string, timeoutMs?: number) => string | null;

/** `git worktree remove` deletes a ~1 GB `node_modules`; the shared 5 s probe timeout would kill git mid-delete. */
const REMOVE_TIMEOUT_MS = 120_000;

/**
 * Command LINES that only wrap a server (`sh -c next start`, `npm exec`, `npx`): they die with it and
 * hold its cwd. Matched on the full line, never the process name: `claude` shows up as `node`, so a name
 * match would walk from a server up through `sh -c` into the agent session that started it.
 */
const WRAPPER_ARGS =
  /^(?:\S*\/)?(?:(?:sh|dash) -c |(?:npm|npx|bun|bunx|yarn|pnpm) (?:exec|run|x|start|dev|dlx)\b|node \S*\/(?:npm|npx)-cli\.js )/;

export interface WorktreeReap {
  status: "ok" | "unknown";
  reason?: string;
  removed: Array<Verdict & { killed: number[] }>;
  kept: Verdict[];
  /** Entries under the worktrees root that git does not know: reported, never deleted (not ours to judge). */
  notWorktrees: string[];
}

/** pid -> ppid and pid -> full command line for every process. Empty when `ps` fails. */
function psTable(run: Run): { ppid: Map<number, number>; args: Map<number, string> } {
  const ppid = new Map<number, number>();
  const args = new Map<number, string>();
  for (const l of (run("ps", ["-axo", "pid=,ppid=,args="]) ?? "").split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s*(.*)$/.exec(l);
    if (!m) continue;
    ppid.set(Number(m[1]), Number(m[2]));
    args.set(Number(m[1]), m[3] ?? "");
  }
  return { ppid, args };
}

/** Ancestors of this process: the hook that launched us, the agent's shell. Never ours to kill. */
function ancestors(table: Map<number, number>, pid: number): Set<number> {
  const out = new Set([pid]);
  for (let p = table.get(pid); p && !out.has(p); p = table.get(p)) out.add(p);
  return out;
}

export function reapWorktrees(
  run: Run,
  o: {
    dir: string;
    prs: PrHead[] | null;
    round: number | null;
    dryRun?: boolean;
    pid?: number;
    kill?: (pid: number, sig: "SIGTERM" | "SIGKILL") => void;
    alive?: (pid: number) => boolean;
    wait?: (ms: number) => void;
    exists?: (p: string) => boolean;
    list?: (p: string) => string[];
  },
): WorktreeReap {
  // git and lsof print real paths; a `--dir` that arrives through a symlink (macOS /var, a mounted disk)
  // would otherwise match none of the worktrees and the reaper would see an empty tree and "succeed".
  const real = (() => {
    try {
      return realpathSync(o.dir);
    } catch {
      return o.dir;
    }
  })();
  const root = join(real, ".parity", "worktrees");
  const none = (reason: string): WorktreeReap => ({
    status: "unknown",
    reason,
    removed: [],
    kept: [],
    notWorktrees: [],
  });
  const porcelain = run("git", ["-C", real, "worktree", "list", "--porcelain"]);
  if (porcelain === null) return none("git worktree list failed");
  const wts = parseWorktreeList(porcelain, root);
  const facts: WorktreeFacts[] = wts.map((w) => {
    // --untracked-files=all: a collapsed `?? dir/` hides nothing here, but a status config that hides untracked files would.
    const st = run("git", ["-C", w.path, "status", "--porcelain", "--untracked-files=all"]);
    return {
      name: basename(w.path),
      path: w.path,
      branch: w.branch,
      locked: w.locked,
      dirty: st === null ? null : st.trim() !== "",
    };
  });
  const headOf = new Map(wts.map((w) => [w.path, w.head]));
  const published = (w: WorktreeFacts): boolean | null => {
    // Reachable from any remote ref → published. A squash-merge deletes the remote branch, so fall back
    // to the PR's own last commit, which GitHub keeps.
    const unreachable = run("git", ["-C", w.path, "rev-list", "-1", "HEAD", "--not", "--remotes"]);
    if (unreachable === null) return null;
    if (unreachable.trim() === "") return true;
    const head = headOf.get(w.path);
    const heads = (o.prs ?? []).filter((p) => p.headRefName === w.branch && p.headRefOid);
    return head ? heads.some((p) => p.headRefOid === head) : null;
  };
  const verdicts = planWorktrees(facts, o.prs, o.round, published);

  const exists = o.exists ?? existsSync;
  const known = new Set(wts.map((w) => basename(w.path)));
  const notWorktrees = (o.list ?? ((p) => (exists(p) ? readdirSync(p) : [])))(root).filter(
    (n) => !known.has(n),
  );

  const kill = o.kill ?? ((pid, sig) => process.kill(pid, sig));
  const alive =
    o.alive ??
    ((pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    });
  const wait = o.wait ?? ((ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms));
  const { ppid: table, args: argsOf } = psTable(run);
  const protect = ancestors(table, o.pid ?? process.pid);

  const removed: WorktreeReap["removed"] = [];
  const kept: Verdict[] = verdicts.filter((v) => !v.remove);
  const doomed = verdicts.filter((v) => v.remove);
  const hold = (v: Verdict, reason: string) => kept.push({ ...v, remove: false, reason });

  // Who is inside a doomed worktree. Unreadable cwds are "keep": reading nothing must not look like
  // "nothing is running there" (the same rule as every other input).
  const cwdOut = doomed.length ? run("lsof", ["-nP", "-d", "cwd", "-Fpcn"]) : "";
  if (cwdOut === null) {
    for (const v of doomed) hold(v, "could not read process cwds");
    return { status: "ok", removed, kept, notWorktrees };
  }
  const procs = parseLsof(cwdOut).map((r) => ({
    pid: r.pid,
    command: r.command ?? "?",
    cwd: (r.names[0] ?? "").replace(/ \(deleted\)$/, ""),
  }));
  // lsof exits 1 when nothing listens, which the probe reads as null: no listeners is then the safe
  // reading, because every process left inside is "in use" and keeps the worktree.
  const listenOut = doomed.length
    ? (run("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN", "-Fpcn"]) ?? "")
    : "";
  const listenerPids = new Set(parseListeners(listenOut, "").map((l) => l.pid));

  for (const v of doomed) {
    const here = procs.filter((r) => inside(r.cwd, v.path));
    const byPid = new Map(here.map((r) => [r.pid, r]));
    // What may be stopped: this worktree's servers, whatever they spawned, and the wrappers directly
    // above them. Never "everything with this cwd": that is the user's shell, an editor, or another
    // agent's Bash (a gate still working in a just-merged tree).
    const ours = new Set(here.filter((r) => listenerPids.has(r.pid)).map((r) => r.pid));
    for (const [pid, ppid] of table) {
      for (let p: number | undefined = ppid; p && !ours.has(pid); p = table.get(p))
        if (ours.has(p)) ours.add(pid);
    }
    // Climb through a wrapper only when its command line says it is one AND every child it has is
    // already marked: a wrapper that also holds something else is not ours to stop.
    const childrenOf = (p: number) => [...table].filter(([, pp]) => pp === p).map(([c]) => c);
    for (const pid of [...ours]) {
      for (let p = table.get(pid); p; p = table.get(p)) {
        if (!byPid.has(p) || protect.has(p) || !WRAPPER_ARGS.test(argsOf.get(p) ?? "")) break;
        if (!childrenOf(p).every((c) => ours.has(c))) break;
        ours.add(p);
      }
    }
    const inUse = here.find((r) => !ours.has(r.pid) || protect.has(r.pid));
    if (inUse) {
      hold(v, `in use by pid ${inUse.pid} (${inUse.command})`);
      continue;
    }
    const pids = [...ours].filter((p) => !protect.has(p));
    if (o.dryRun) {
      removed.push({ ...v, killed: pids });
      continue;
    }
    for (const pid of pids) {
      try {
        kill(pid, "SIGTERM");
      } catch {
        /* exited meanwhile */
      }
    }
    // SIGTERM is a request. A server that ignores it keeps its cwd, and removing the tree under it leaves
    // a process serving a deleted directory, which is the leak this exists to end.
    if (pids.some(alive)) wait(1500);
    for (const pid of pids.filter(alive)) {
      try {
        kill(pid, "SIGKILL");
      } catch {
        /* gone */
      }
    }
    const left = here.find((r) => alive(r.pid));
    if (left) {
      hold(v, `in use by pid ${left.pid} (${left.command})`);
      continue;
    }
    // No --force: git refuses an unclean worktree, which is the last guard if a file appeared since we looked.
    run("git", ["-C", real, "worktree", "remove", v.path], undefined, REMOVE_TIMEOUT_MS);
    if (exists(v.path)) hold(v, "git refused to remove it");
    else removed.push({ ...v, killed: pids });
  }
  return { status: "ok", removed, kept, notWorktrees };
}

/** The current round of the migration (`migration.json` → `round`), or null when it cannot be read. */
export function readRound(dir: string): number | null {
  try {
    const r = JSON.parse(readFileSync(join(dir, ".parity", "migration.json"), "utf8")).round;
    return Number.isInteger(r) ? r : null;
  } catch {
    return null;
  }
}
