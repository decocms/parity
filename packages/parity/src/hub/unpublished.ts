import { execFile } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { readJson } from "./data.ts";
import { mergedSeen, peekPr, prCtx } from "./pr-state.ts";
import { prOf } from "./previews.ts";

/** Work that lives only on this machine: commits no remote has, or changes nobody committed. */
export interface Unpublished {
  worktree: string;
  /** `null` on a detached HEAD. */
  branch: string | null;
  /** Commits reachable from HEAD that no remote-tracking ref has. */
  ahead: number;
  /** Changed or untracked paths not committed. */
  dirty: number;
}

/**
 * Read-only on purpose. `git status` refreshes the index opportunistically and takes `index.lock` to
 * write it back; on a worktree an agent is committing in, that makes the agent's own `git add` fail
 * with "index.lock exists". `--no-optional-locks` (and the env form, for a git that predates the
 * flag) keeps this a pure read.
 */
const git = (cwd: string, args: string[]) =>
  new Promise<string | null>((done) =>
    execFile(
      "git",
      ["--no-optional-locks", "-C", cwd, ...args],
      {
        encoding: "utf8",
        timeout: 3000,
        maxBuffer: 8 << 20,
        env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
      },
      (err, out) => done(err ? null : out),
    ),
  );

/** One worktree, or null when git cannot read it (a torn one is not "clean", it is skipped) or it holds nothing local. */
export async function readWorktree(path: string, name: string): Promise<Unpublished | null> {
  const [status, count] = await Promise.all([
    git(path, ["status", "--porcelain=v1", "--branch"]),
    git(path, ["rev-list", "--count", "HEAD", "--not", "--remotes"]),
  ]);
  if (status === null || count === null) return null;
  const lines = status.split("\n").filter(Boolean);
  const head = lines.find((l) => l.startsWith("## ")) ?? "";
  // `## feat/x...origin/feat/x [ahead 2]`, `## feat/x` (no upstream), `## HEAD (no branch)`, `## No commits yet on x`
  const branch = /^## (?:No commits yet on )?(.+?)(?:\.\.\.|\s|$)/.exec(head)?.[1];
  const ahead = Number.parseInt(count, 10) || 0;
  const dirty = lines.filter((l) => !l.startsWith("## ")).length;
  if (!ahead && !dirty) return null;
  return { worktree: name, branch: !branch || branch === "HEAD" ? null : branch, ahead, dirty };
}

/** `fn` over `items`, at most `limit` at a time: 32 worktrees must not mean 64 git processes at once. */
async function pool<T, R>(items: T[], limit: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i] as T);
      }
    }),
  );
  return out;
}

/**
 * The migration's own worktrees (`<target>/.parity/worktrees/*`, where the orchestrator puts every
 * agent's) that hold unpublished work. A worktree that no longer exists is not a directory here, so
 * it never shows. A branch whose PR was merged is dropped: after a squash merge its commits are
 * "not on any remote" but the work is on main (`prOf` finds the PR from the gates, `mergedSeen` /
 * the PR cache say it merged).
 */
export async function unpublishedIn(dir: string): Promise<Unpublished[]> {
  const d = resolve(dir);
  const state = readJson<Record<string, unknown> & { target?: { dir?: string } }>(
    join(d, "migration.json"),
  );
  const root = state?.target?.dir
    ? join(state.target.dir, ".parity", "worktrees")
    : join(d, "worktrees");
  if (!existsSync(root)) return [];
  // A linked worktree has a `.git` FILE pointing at the main repo; no `.git`, not a worktree.
  const names = readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isDirectory() && existsSync(join(root, e.name, ".git")))
    .map((e) => e.name);
  const read = await pool(names, 8, (n) => readWorktree(join(root, n), n));
  const seen = mergedSeen(d);
  const ctx = prCtx(d);
  const merged = (name: string) => {
    const pr = prOf(state, name).pr;
    return pr !== undefined && (seen.has(pr) || peekPr(ctx, pr).state === "merged");
  };
  return read
    .filter((w): w is Unpublished => w !== null && !merged(w.worktree))
    .sort((a, b) => a.worktree.localeCompare(b.worktree));
}

const TTL_MS = 15_000;
const cache = new Map<
  string,
  { items: Unpublished[]; at: number; pending?: Promise<Unpublished[]> }
>();

/** Re-read now (one read at a time per migration); what a poll triggers in the background and what tests await. */
export function refreshUnpublished(dir: string): Promise<Unpublished[]> {
  const key = resolve(dir);
  const cur = cache.get(key) ?? { items: [], at: 0 };
  cache.set(key, cur);
  cur.pending ??= unpublishedIn(key)
    .then((items) => {
      cur.items = items;
      cur.at = Date.now();
      return items;
    })
    // A read that failed keeps the last answer: no list is not the same as an empty one, and it retries next poll.
    .catch(() => cur.items)
    .finally(() => {
      cur.pending = undefined;
    });
  return cur.pending;
}

/**
 * What a request handler calls: the last answer, immediately. Never waits for git. Stale (or never
 * read) starts a refresh in the background, so the first poll of a hub answers `[]` and the next one
 * has the list: that `[]` means "not read yet", and the screen shows nothing for it, never a pass.
 */
export function unpublishedWork(dir: string): Unpublished[] {
  const cur = cache.get(resolve(dir));
  if (!cur || Date.now() - cur.at > TTL_MS) void refreshUnpublished(dir);
  return cur?.items ?? [];
}

const kebab = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

/** The worktree directory name of a recorded path: the segment right under `worktrees/`, else the last one. */
const nameOf = (p: string) =>
  /[\\/]worktrees[\\/]([^\\/]+)/.exec(p)?.[1] ?? p.split(/[\\/]/).filter(Boolean).pop() ?? p;

/**
 * Which worktree an agent worked in. The `worktree` the dispatch recorded decides, exactly. Only for
 * logs and dispatches that did not record one, the card or component is matched against the whole
 * worktree name or the branch's last segment, with the role prefix (`port-`, `fix/`) allowed: `header`
 * is `port-header` / `port/header`, not `fix-header-2` nor `header-footer`. No match claims nothing.
 */
export function belongsTo(
  w: Unpublished,
  a: { card?: string; component?: string; worktree?: string },
): boolean {
  if (a.worktree) return nameOf(a.worktree) === w.worktree;
  const names = [w.worktree, w.branch?.split("/").pop() ?? ""].map(kebab).filter(Boolean);
  const candidates = new Set([...names, ...names.map((n) => n.replace(/^[a-z]+-/, ""))]);
  return [a.card, a.component].some((k) => k && kebab(k).length >= 3 && candidates.has(kebab(k)));
}
