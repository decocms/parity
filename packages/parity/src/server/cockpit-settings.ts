import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

/**
 * Per-migration settings the cockpit needs and a repo must never hold: which
 * GitHub account speaks for this client, where its PRs go, where task
 * worktrees are cut from. In `~/.parity/config.json`, mode 600 — the file can
 * name an account; tokens themselves stay in `gh`'s keyring.
 *
 * Why these exist: the first "done" task was cut from `origin/main` because
 * that is the repo's default branch, while this client's work goes to
 * `develop` (git-flow: features → develop, releases → main); and the gh
 * account active on the machine had no access to the client's org.
 */

export interface MigrationSettings {
  /** A `gh` account (`gh auth status`) that can reach the target repo. */
  githubUser?: string;
  /** Where task PRs go, e.g. `develop`. */
  prBase?: string;
  /** Where task worktrees are cut from, e.g. `origin/develop`. */
  cutFrom?: string;
  /** Where releases go (e.g. `main`) — named in the prompt so no task PR targets it. */
  releaseBase?: string;
  /** How this repo merges into prBase: `merge` (merge commits), `squash` or `rebase`. */
  mergeMethod?: string;
  /** Set when the values were read from the repo rather than typed by a person. */
  detectedAt?: string;
}

const FILE = () => join(process.env.PARITY_HOME ?? join(homedir(), ".parity"), "config.json");

function readAll(): { migrations?: Record<string, MigrationSettings> } {
  try {
    return JSON.parse(readFileSync(FILE(), "utf8"));
  } catch {
    return {};
  }
}

export function getSettings(planDir: string): MigrationSettings {
  return readAll().migrations?.[resolve(planDir)] ?? {};
}

export function saveSettings(planDir: string, next: MigrationSettings): MigrationSettings {
  for (const [k, v] of Object.entries(next)) {
    if (k === "detectedAt") continue;
    if (v !== undefined && (typeof v !== "string" || v.length > 200 || /[\s;&|`$]/.test(v))) {
      throw new Error(`invalid ${k}`);
    }
  }
  const all = readAll();
  all.migrations = {
    ...(all.migrations ?? {}),
    [resolve(planDir)]: { ...getSettings(planDir), ...next },
  };
  mkdirSync(join(FILE(), ".."), { recursive: true });
  writeFileSync(FILE(), JSON.stringify(all, null, 2));
  chmodSync(FILE(), 0o600);
  return getSettings(planDir);
}

const run = (cmd: string, args: string[], env?: Record<string, string>) => {
  try {
    return execFileSync(cmd, args, {
      encoding: "utf8",
      timeout: 20_000,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, ...env },
    }).trim();
  } catch {
    return "";
  }
};

/** `owner/name` from the checkout's own remote — what the repo really is,
 *  over whatever migration.json was told. */
export function remoteRepo(repoDir: string): string | null {
  const u = run("git", ["-C", repoDir, "remote", "get-url", "origin"]);
  const m = u.match(/[:/]([\w.-]+\/[\w.-]+?)(\.git)?$/);
  return m?.[1] ?? null;
}

export function ghAccounts(): string[] {
  const out = run("gh", ["auth", "status"]) || "";
  return [...out.matchAll(/account (\S+)/g)].map((m) => m[1] as string);
}

/** A token for one gh account, for one command — never switching the
 *  machine's active account under the person's other sessions. */
export function ghEnv(user?: string): Record<string, string> {
  if (!user) return {};
  const token = run("gh", ["auth", "token", "--user", user]);
  return token ? { GH_TOKEN: token } : {};
}

/**
 * What this repo's history says: the branch most merged work targets
 * (release/hotfix/main→develop sync PRs excluded), and whether each gh account
 * can see the repo. A default read from the repo, not a guess about git-flow.
 */
export function detectSettings(repoDir: string) {
  const repo = remoteRepo(repoDir);
  const branches = run("git", ["-C", repoDir, "branch", "-r", "--format=%(refname:short)"])
    .split("\n")
    .filter((b) => b.startsWith("origin/") && b !== "origin/HEAD")
    .map((b) => b.slice("origin/".length));
  const accounts = ghAccounts().map((user) => ({
    user,
    canSee: repo
      ? Boolean(run("gh", ["repo", "view", repo, "--json", "name"], ghEnv(user)))
      : false,
  }));
  const usable = accounts.find((a) => a.canSee)?.user;
  let prBase: string | null = null;
  let releaseBase: string | null = null;
  let mergeMethod: string | null = null;
  if (repo && usable) {
    const json = run(
      "gh",
      [
        "pr",
        "list",
        "--repo",
        repo,
        "--state",
        "merged",
        "--limit",
        "40",
        "--json",
        "number,baseRefName,headRefName",
      ],
      ghEnv(usable),
    );
    try {
      const prs = JSON.parse(json || "[]") as Array<{
        number: number;
        baseRefName: string;
        headRefName: string;
      }>;
      const counts = new Map<string, number>();
      const releases = new Map<string, number>();
      for (const p of prs) {
        if (/^release\//.test(p.headRefName))
          releases.set(p.baseRefName, (releases.get(p.baseRefName) ?? 0) + 1);
        if (
          /^(release|hotfix)\//.test(p.headRefName) ||
          p.headRefName === "main" ||
          p.headRefName === "master"
        )
          continue;
        counts.set(p.baseRefName, (counts.get(p.baseRefName) ?? 0) + 1);
      }
      prBase = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
      // A merge commit has two parents; squash and rebase leave one. Read off
      // the last feature PRs merged into prBase — the repo's habit, not ours.
      const sample = prs
        .filter(
          (p) =>
            p.baseRefName === prBase &&
            !/^(release|hotfix)\//.test(p.headRefName) &&
            p.headRefName !== "main",
        )
        .slice(0, 3);
      const parents = sample.map((p) => {
        const oid = run(
          "gh",
          [
            "pr",
            "view",
            String(p.number),
            "--repo",
            repo,
            "--json",
            "mergeCommit",
            "--jq",
            ".mergeCommit.oid",
          ],
          ghEnv(usable),
        );
        return oid
          ? Number(
              run(
                "gh",
                ["api", `repos/${repo}/commits/${oid}`, "--jq", ".parents | length"],
                ghEnv(usable),
              ),
            )
          : 0;
      });
      mergeMethod =
        parents.length && parents.every((n) => n === 2)
          ? "merge"
          : parents.some((n) => n === 1)
            ? "squash"
            : null;
      releaseBase = [...releases.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
    } catch {
      prBase = null;
    }
  }
  const defaultBranch = run("git", [
    "-C",
    repoDir,
    "symbolic-ref",
    "--short",
    "refs/remotes/origin/HEAD",
  ]).replace(/^origin\//, "");
  return {
    repo,
    branches,
    accounts,
    suggested: {
      githubUser: usable ?? null,
      prBase: prBase ?? (defaultBranch || null),
      cutFrom: `origin/${prBase ?? (defaultBranch || "main")}`,
      releaseBase,
      mergeMethod,
    },
  };
}

export function hasConfig(): boolean {
  return existsSync(FILE());
}

/**
 * What a run uses: saved settings, completed from the repo's own history the
 * first time and saved — so every task of a migration cuts from and targets
 * the same branches, and a person can see and change what was assumed.
 */
export function effectiveSettings(planDir: string, repoDir: string): MigrationSettings {
  const saved = getSettings(planDir);
  if (saved.githubUser && saved.prBase && saved.cutFrom && saved.mergeMethod) return saved;
  const d = detectSettings(repoDir).suggested;
  return saveSettings(planDir, {
    githubUser: saved.githubUser ?? d.githubUser ?? undefined,
    prBase: saved.prBase ?? d.prBase ?? undefined,
    cutFrom: saved.cutFrom ?? d.cutFrom ?? undefined,
    releaseBase: saved.releaseBase ?? d.releaseBase ?? undefined,
    mergeMethod: saved.mergeMethod ?? d.mergeMethod ?? undefined,
    detectedAt: saved.detectedAt ?? new Date().toISOString(),
  });
}
