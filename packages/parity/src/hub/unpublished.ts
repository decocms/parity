import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { memoizeBySignature } from "../server/hub-util.ts";
import { readJson } from "./data.ts";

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

const git = (cwd: string, args: string[]) => {
  const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", timeout: 3000 });
  return r.status === 0 ? (r.stdout ?? "") : null;
};

/** One worktree, or null when git cannot read it (a torn one is not "clean", it is skipped) or it holds nothing local. */
export function readWorktree(path: string, name: string): Unpublished | null {
  const status = git(path, ["status", "--porcelain=v1", "--branch"]);
  const count = git(path, ["rev-list", "--count", "HEAD", "--not", "--remotes"]);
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

/**
 * The migration's own worktrees (`<target>/.parity/worktrees/*`, where the orchestrator puts every
 * agent's) that hold unpublished work. A worktree that no longer exists is not a directory here, so
 * it never shows. Read with git on each, cached for TTL like the capacity view: every open screen
 * polls and a long migration keeps dozens of worktrees.
 */
export function unpublishedIn(dir: string): Unpublished[] {
  const d = resolve(dir);
  const state = readJson<{ target?: { dir?: string } }>(join(d, "migration.json"));
  const root = state?.target?.dir
    ? join(state.target.dir, ".parity", "worktrees")
    : join(d, "worktrees");
  if (!existsSync(root)) return [];
  const out: Unpublished[] = [];
  for (const e of readdirSync(root, { withFileTypes: true })) {
    // A linked worktree has a `.git` FILE pointing at the main repo; no `.git`, not a worktree.
    if (!e.isDirectory() || !existsSync(join(root, e.name, ".git"))) continue;
    const w = readWorktree(join(root, e.name), e.name);
    if (w) out.push(w);
  }
  return out.sort((a, b) => a.worktree.localeCompare(b.worktree));
}

const TTL_MS = 15_000;
const cached = new Map<string, () => Unpublished[]>();
export function unpublishedWork(dir: string): Unpublished[] {
  const key = resolve(dir);
  let read = cached.get(key);
  if (!read) {
    // The signature never changes: git state moves without touching any file we could stat cheaply.
    read = memoizeBySignature(
      () => "",
      () => unpublishedIn(key),
      TTL_MS,
    );
    cached.set(key, read);
  }
  return read();
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "");

/**
 * Which worktree an agent worked in. The log does not record it, so it is matched by what the
 * dispatch named: its card or component inside the worktree's name or branch. No match claims
 * nothing; a worktree is never attached to an agent on a guess about its page.
 * ponytail: name matching; record the worktree in `agent-start` if dispatches stop following it.
 */
export function belongsTo(w: Unpublished, a: { card?: string; component?: string }): boolean {
  const hay = slug(`${w.worktree} ${w.branch ?? ""}`);
  return [a.card, a.component].some((k) => k && slug(k).length >= 3 && hay.includes(slug(k)));
}
