/** What a dispatch needs from git: where it may push, and how its unfinished work is kept. */
import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";

interface GitResult {
  ok: boolean;
  out: string;
  err: string;
}
/** With the hub's own environment: the agent's has no git credential in it. */
export const git = (cwd: string, args: string[], timeout = 15_000) =>
  new Promise<GitResult>((done) =>
    execFile(
      "git",
      ["-C", cwd, ...args],
      {
        encoding: "utf8",
        timeout,
        maxBuffer: 16 << 20,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      },
      (e, out, err) => done({ ok: !e, out: out.trim(), err: (err || e?.message || "").trim() }),
    ),
  );

export interface RepoFacts {
  root: string;
  branch: string | null;
  /** Remotes `branch` may be pushed to. Empty = no push at all. */
  pushTo: string[];
  aliases: Record<string, string>;
}

/** @param base the migration's own target branch: never a task's branch, whatever the remote's default is. */
export async function repoFacts(cwd: string, base?: string): Promise<RepoFacts> {
  const top = await git(cwd, ["rev-parse", "--show-toplevel"]);
  if (!top.ok) throw new Error(`${cwd} is not a git worktree: ${top.err}`);
  const root = realpathSync(top.out);
  const [head, remotes, alias] = await Promise.all([
    git(root, ["symbolic-ref", "--short", "-q", "HEAD"]),
    git(root, ["remote"]),
    git(root, ["config", "--get-regexp", "^alias\\."]),
  ]);
  const branch = head.ok && head.out ? head.out : null;
  // The remote is asked, because `refs/remotes/<r>/HEAD` is a copy from the clone and nobody updates it.
  // A remote whose default cannot be read is not pushed to.
  const defaults = await Promise.all(
    remotes.out
      .split("\n")
      .filter(Boolean)
      .map(async (r): Promise<[string, string | undefined]> => {
        const asked = await git(root, ["ls-remote", "--symref", r, "HEAD"]);
        const local = asked.ok ? null : await git(root, ["symbolic-ref", `refs/remotes/${r}/HEAD`]);
        return [
          r,
          /^ref: refs\/heads\/(\S+)\tHEAD/m.exec(asked.out)?.[1] ??
            (local?.ok ? local.out.replace(`refs/remotes/${r}/`, "") : undefined),
        ];
      }),
  );
  const taken = new Set(["main", "master", base, ...defaults.map(([, d]) => d)]);
  return {
    root,
    branch,
    pushTo: branch && !taken.has(branch) ? defaults.filter(([, d]) => d).map(([r]) => r) : [],
    aliases: Object.fromEntries(
      alias.out
        .split("\n")
        .filter(Boolean)
        .map((l) => {
          const at = l.indexOf(" ");
          return [l.slice("alias.".length, at), l.slice(at + 1)];
        }),
    ),
  };
}

export interface Wip {
  /** The commit that holds the work, when there is any; null when nothing was left to keep. */
  sha: string | null;
  pushed: boolean;
  /** Changed files that stayed out of the commit: secrets by name, and `.parity/`. */
  left: string[];
  /** Why the work is not on a remote. */
  problem?: string;
}

const KEEP_OUT = [
  ".parity",
  "**/.env",
  "**/.env.*",
  "**/.dev.vars",
  "**/*.pem",
  "**/*.key",
  "**/.npmrc",
];

/** Commit everything but `KEEP_OUT`. Returns why it could not. */
export async function commitAll(root: string, message: string): Promise<string | null> {
  const added = await git(root, [
    "add",
    "-A",
    "--",
    ".",
    ...KEEP_OUT.map((g) => `:(exclude,glob)${g}`),
    ":(exclude).parity",
  ]);
  if (!added.ok) return `git add: ${added.err}`;
  if ((await git(root, ["diff", "--cached", "--quiet"])).ok) return null;
  // No hooks and no signature: a WIP does not pass a lint, and a passphrase prompt would hang a shutdown.
  const done = await git(
    root,
    ["-c", "commit.gpgsign=false", "commit", "--no-verify", "-q", "-m", message],
    60_000,
  );
  return done.ok ? null : `git commit: ${done.err}`;
}

/** Commit what the agent left and push it to the task's own branch. Never throws, never forces. */
export async function saveWip(repo: RepoFacts, message: string): Promise<Wip> {
  const { root, branch } = repo;
  const wip: Wip = { sha: null, pushed: false, left: [] };
  const problem = (why: string): Wip => ({ ...wip, problem: why });
  const now = await git(root, ["symbolic-ref", "--short", "-q", "HEAD"]);
  if (!branch || now.out !== branch)
    return problem(`the worktree is on ${now.out || "no branch"}, not on the task's branch`);
  if (!repo.pushTo.length)
    return problem(
      `${branch} may not be pushed: it is a default branch, or no remote's default is known`,
    );

  const failed = await commitAll(root, message);
  if (failed) return problem(failed);
  const status = await git(root, ["status", "--porcelain", "-z"]);
  wip.left = status.out
    .split("\0")
    .filter(Boolean)
    .map((l) => l.replace(/^.. ?/, ""));
  const ahead = await git(root, ["rev-list", "--count", "HEAD", "--not", "--remotes"]);
  if (ahead.out === "0") return wip;
  wip.sha = (await git(root, ["rev-parse", "HEAD"])).out;
  const own = await git(root, ["config", `branch.${branch}.remote`]);
  const remote = repo.pushTo.includes(own.out) ? own.out : (repo.pushTo[0] as string);
  const pushed = await git(
    root,
    ["push", "--no-verify", remote, `HEAD:refs/heads/${branch}`],
    120_000,
  );
  return pushed.ok ? { ...wip, pushed: true } : problem(`git push: ${pushed.err}`);
}
