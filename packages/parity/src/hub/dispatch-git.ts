/**
 * What a dispatch needs from git: where it may push, and how its unfinished work is kept.
 *
 * The agent can write the repository's settings through a script, and git runs what they name (a
 * filter, a credential helper, an ssh command). So git runs here as in a repository nobody vetted:
 * without hooks and fsmonitor, and with none of the hub's secrets in its environment. Only a command
 * that talks to a remote gets the hub's token, and only when no setting of the repository can read it.
 *
 * What this does not stop: a filter still runs, as this OS user, with `HOME`; a script that changes
 * the user's own `~/.gitconfig`, a program left running that changes the settings between the check
 * and the push, and one that reads the memory or the environment of the hub's process. Another OS
 * user or a sandbox for the agent is the wall for those.
 */
import { execFile } from "node:child_process";
import { lstatSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { readJson } from "./data.ts";
import { NoGitAccess, gitChildEnv } from "./org-git.ts";

/**
 * What an agent reaches GitHub with: this process's own `GH_TOKEN`, for `gh` and for `git push`. Without it an
 * agent uses the account `gh` is logged in to, which may be another person's; so there is nothing to give, and
 * that stays as it is. git takes the token from `gh`, whatever helper (a keychain) the user has set: the
 * settings travel in the environment and name the helper, never the token.
 */
export function githubEnv(): Record<string, string> | undefined {
  const token = process.env.GH_TOKEN;
  if (!token) return undefined;
  const helper = "credential.https://github.com.helper";
  return {
    GH_TOKEN: token,
    GIT_CONFIG_COUNT: "2",
    // An empty one drops the helpers named before it.
    GIT_CONFIG_KEY_0: helper,
    GIT_CONFIG_VALUE_0: "",
    GIT_CONFIG_KEY_1: helper,
    GIT_CONFIG_VALUE_1: "!gh auth git-credential",
  };
}

interface GitResult {
  ok: boolean;
  out: string;
  err: string;
}
/** What git needs to run, find the user's settings and sign a commit. No credential is in this list. */
const PLAIN =
  /^(PATH|HOME|USER|LOGNAME|LANG|LC_\w+|TZ|TMPDIR|XDG_CONFIG_HOME|DEVELOPER_DIR|GIT_(AUTHOR|COMMITTER)_\w+|GIT_CONFIG_(GLOBAL|SYSTEM|NOSYSTEM)|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|TEMP|TMP|USERPROFILE|HOMEDRIVE|HOMEPATH|(LOCAL)?APPDATA|PROGRAMDATA|PROGRAMFILES)$/i;
/** How the user reaches a remote. The agent's own environment has these too, or they hold no secret. */
const REACH =
  /^(SSH_AUTH_SOCK|SSH_AGENT_PID|SSH_ASKPASS|GIT_(SSH|SSH_COMMAND|SSH_VARIANT|ASKPASS)|GH_(HOST|CONFIG_DIR)|XDG_\w+|DBUS_SESSION_BUS_ADDRESS|SSL_CERT_(FILE|DIR)|GIT_SSL_\w+|(HTTPS?|NO|ALL)_PROXY)$/i;
/** The hub's own credentials for a git host (`gh auth git-credential` reads the first four). */
const TOKENS =
  /^((GH|GITHUB)(_ENTERPRISE)?_TOKEN|GITLAB_TOKEN|GIT_CONFIG_(PARAMETERS|COUNT|(KEY|VALUE)_\d+))$/;
/** Settings that put a program or another host between git and an https remote. */
const SEES_TOKEN = /^(credential|https?|url|protocol)\.|^core\.askpass$|^remote\..*\.(vcs|proxy)$/i;

const pickFrom = (base: NodeJS.ProcessEnv, ...lists: RegExp[]): NodeJS.ProcessEnv =>
  Object.fromEntries(Object.entries(base).filter(([k]) => lists.some((l) => l.test(k))));
const pick = (...lists: RegExp[]) => pickFrom(process.env, ...lists);
/** What a local command needs of `base`, and none of its credentials. */
export const plainEnv = (base: NodeJS.ProcessEnv) => pickFrom(base, PLAIN);
/** How `gh` and git are told never to ask a person, and where `gh` reads its settings (org-git.ts sets them). */
const QUIET =
  /^(GIT_TERMINAL_PROMPT|GIT_CONFIG_NOSYSTEM|GH_PROMPT_DISABLED|GH_NO_UPDATE_NOTIFIER|CURL_CA_BUNDLE)$/;
/**
 * What `git` and `gh` read of `base` to reach a trusted remote, with its credential (the organization's, when
 * `base` came from `gitChildEnv`), and nothing else: a step that only runs them has no use for the rest of the
 * hub's environment, which holds its model keys and every other secret it was started with.
 */
export const remoteToolsEnv = (base: NodeJS.ProcessEnv) =>
  pickFrom(base, PLAIN, REACH, TOKENS, QUIET);

const spawnGit = (cwd: string, args: string[], timeout: number, env: NodeJS.ProcessEnv) =>
  new Promise<GitResult>((done) =>
    execFile(
      "git",
      ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-C", cwd, ...args],
      {
        encoding: "utf8",
        timeout,
        maxBuffer: 16 << 20,
        env: { ...env, GIT_TERMINAL_PROMPT: "0" },
      },
      (e, out, err) => done({ ok: !e, out: out.trim(), err: (err || e?.message || "").trim() }),
    ),
  );

/** The environment of a command that talks to `remote`, out of `base` (a step's: the organization's credential). */
export async function remoteEnv(
  cwd: string,
  remote: string,
  base: NodeJS.ProcessEnv = process.env,
): Promise<NodeJS.ProcessEnv> {
  const plain = (args: string[]) => spawnGit(cwd, args, 15_000, pick(PLAIN));
  const [url, settings] = await Promise.all([
    plain(["remote", "get-url", "--push", "--all", remote]),
    plain(["config", "--list", "--show-scope", "--name-only", "-z"]),
  ]);
  // `-z` puts scope and name in fields of their own. The user's own settings are not the agent's doing.
  const fields = settings.out.split("\0");
  const planted = fields.some(
    (f, i) => i % 2 === 1 && /^(local|worktree)$/.test(fields[i - 1] ?? "") && SEES_TOKEN.test(f),
  );
  // A path on this disk is a repository whose hooks run here, with this environment.
  const web = url.ok && url.out.split("\n").every((u) => /^https:\/\//i.test(u));
  const safe = web && settings.ok && !planted;
  // A signed-in organization's migration: its token instead of the hub's, under the same test.
  return gitChildEnv(safe ? pickFrom(base, PLAIN, REACH, TOKENS) : pickFrom(base, PLAIN, REACH), {
    token: safe,
  });
}

const REMOTE = /^(push|fetch|pull|ls-remote)$/;

/**
 * The environment of `git <args>` in a tree where something unvetted ran (a step's agent, a transpiler's
 * commands), out of `base`: what `remoteEnv` allows for a command that talks to a remote, and `PLAIN` for every
 * other. A filter or a textconv they planted runs on `add`, `diff` or `commit`, never on `push`, and there it
 * sees no credential. Throws `NoGitAccess` as `remoteEnv` does.
 */
export async function untrustedEnv(
  cwd: string,
  args: string[],
  base: NodeJS.ProcessEnv,
): Promise<NodeJS.ProcessEnv> {
  let i = 0;
  // git's own options before the command: `-c k=v` and `-C dir` take the next word.
  while (args[i]?.startsWith("-")) i += /^-[cC]$/.test(args[i] as string) ? 2 : 1;
  if (!REMOTE.test(args[i] ?? "")) return plainEnv(base);
  return remoteEnv(cwd, args.slice(i + 1).find((a) => !a.startsWith("-")) ?? "", base);
}
export const git = async (cwd: string, args: string[], timeout = 15_000): Promise<GitResult> => {
  // Without a remote in the arguments git chooses one: `remoteEnv` then finds no url, and gives no token.
  let env: NodeJS.ProcessEnv;
  try {
    env = REMOTE.test(args[0] ?? "")
      ? await remoteEnv(cwd, args.slice(1).find((a) => !a.startsWith("-")) ?? "")
      : pick(PLAIN);
  } catch (e) {
    if (e instanceof NoGitAccess) return { ok: false, out: "", err: e.message };
    throw e;
  }
  const r = await spawnGit(cwd, args, timeout, env);
  // Worktrees share their clone's remote refs, and a push from any of them (a landing's, an agent's own) moves one under
  // a fetch that already read it. The fetch fails on that ref alone, and the next one finds it settled.
  return !r.ok && args[0] === "fetch" && r.err.includes("refs/remotes/")
    ? spawnGit(cwd, args, timeout, env)
    : r;
};

export interface RepoFacts {
  root: string;
  branch: string | null;
  /** Remotes `branch` may be pushed to. Empty = no push at all. */
  pushTo: string[];
  aliases: Record<string, string>;
}

/** The migration's own target branch, when it names one. */
export function targetBranch(dir: string): string | undefined {
  const state = readJson<{ target?: { branch?: unknown } }>(join(dir, "migration.json"));
  const branch = state?.target?.branch;
  return typeof branch === "string" && branch ? branch : undefined;
}

/**
 * The branch `remote` says is its default; undefined when it cannot tell.
 * The remote is asked, because `refs/remotes/<r>/HEAD` is a copy from the clone that nobody updates,
 * and git before 2.48 writes none at all when the remote was empty at the clone or was added later.
 */
export async function remoteDefault(root: string, remote: string): Promise<string | undefined> {
  const asked = await git(root, ["ls-remote", "--symref", remote, "HEAD"]);
  const local = asked.ok ? null : await git(root, ["symbolic-ref", `refs/remotes/${remote}/HEAD`]);
  return (
    /^ref: refs\/heads\/(\S+)\tHEAD/m.exec(asked.out)?.[1] ??
    (local?.ok ? local.out.replace(`refs/remotes/${remote}/`, "") : undefined)
  );
}

/**
 * The remotes a task may push `branch` to; empty = it is not a task's branch.
 * @param base the migration's own target branch: never a task's branch, whatever the remote's default is.
 */
export async function pushableTo(root: string, branch: string, base?: string): Promise<string[]> {
  const remotes = await git(root, ["remote"]);
  // A remote whose default cannot be read is not pushed to.
  const defaults = await Promise.all(
    remotes.out
      .split("\n")
      .filter(Boolean)
      .map(async (r) => [r, await remoteDefault(root, r)] as const),
  );
  const taken = new Set(["main", "master", base, ...defaults.map(([, d]) => d)]);
  return taken.has(branch) ? [] : defaults.filter(([, d]) => d).map(([r]) => r);
}

/** @param base see `pushableTo`. */
export async function repoFacts(cwd: string, base?: string): Promise<RepoFacts> {
  const top = await git(cwd, ["rev-parse", "--show-toplevel"]);
  if (!top.ok) throw new Error(`${cwd} is not a git worktree: ${top.err}`);
  const root = realpathSync(top.out);
  const [head, alias] = await Promise.all([
    git(root, ["symbolic-ref", "--short", "-q", "HEAD"]),
    git(root, ["config", "--get-regexp", "^alias\\."]),
  ]);
  const branch = head.ok && head.out ? head.out : null;
  return {
    root,
    branch,
    pushTo: branch ? await pushableTo(root, branch, base) : [],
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

export const KEEP_OUT = [
  ".parity",
  "**/.env",
  "**/.env.*",
  "**/.dev.vars",
  "**/*.pem",
  "**/*.key",
  "**/*.p12",
  "**/*.pfx",
  "**/id_rsa*",
  "**/id_dsa*",
  "**/id_ecdsa*",
  "**/id_ed25519*",
  "**/.envrc",
  "**/.npmrc",
];

/**
 * On Linux the agent's shell runs in bubblewrap, which needs a file to mount over each path it protects, so it makes
 * an empty one where there is none, and leaves it when the agent is stopped. Committed, an empty `package-lock.json`
 * or `.yarnrc` changes how the store installs. An empty one of these says nothing, so only an empty one goes.
 */
const BOX_FILES =
  /^(\.env(\..+)?|\.npmrc|\.yarnrc(\.yml)?|bunfig\.toml|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|\.git(modules|config)|\.mcp\.json|\.ripgreprc|\.(bash|z)rc|\.bash_profile|\.z?profile)$/;
export const isBoxFile = (root: string, file: string): boolean => {
  if (!BOX_FILES.test(file)) return false;
  const s = lstatSync(join(root, file), { throwIfNoEntry: false });
  return Boolean(s?.isFile() && s.size === 0);
};
export async function sweepBoxFiles(root: string): Promise<void> {
  // No exclude rules: the store's .gitignore hides half of them, and an ignored one still changes an install.
  const loose = await git(root, ["ls-files", "--others", "-z", "--", ":(glob)*"]);
  for (const f of loose.out.split("\0"))
    if (isBoxFile(root, f)) rmSync(join(root, f), { force: true });
}

/** Commit everything but `KEEP_OUT`. Returns why it could not. */
export async function commitAll(root: string, message: string): Promise<string | null> {
  // The commit takes the whole index, so what the agent staged itself has to leave it first.
  const unstaged = await git(root, ["reset", "-q", "--", ...KEEP_OUT.map((g) => `:(glob)${g}`)]);
  if (!unstaged.ok) return `git reset: ${unstaged.err}`;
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
  // No signature: a passphrase prompt would hang a shutdown.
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
    [
      "push",
      "--no-verify",
      "--no-follow-tags",
      "--recurse-submodules=no",
      remote,
      `HEAD:refs/heads/${branch}`,
    ],
    120_000,
  );
  return pushed.ok ? { ...wip, pushed: true } : problem(`git push: ${pushed.err}`);
}
