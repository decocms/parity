import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import chalk from "chalk";

/**
 * `parity drift` — how far has the SOURCE repo moved since the migration was
 * cut (or last reconciled)?
 *
 * This replaces raw `git log base..@{upstream}` run by an agent in prose. The
 * failure that motivates a command: a git error (unknown base, no upstream,
 * failed fetch) prints nothing, and "nothing" reads as "no drift". Here every
 * path that could not measure returns exit 2 with a reason; exit 0 is only ever
 * "git ran, and the range was empty".
 *
 * READ-ONLY: it never writes `migration.json`. Advancing `reconciledTo` (and
 * never `snapshot`) belongs to the end of a reconcile round, not to a probe.
 */

/** Excluded on purpose: published CMS content has its own sync, it is not ported by hand. */
export const DRIFT_EXCLUDES = [":!.deco"] as const;

export interface DriftFlags {
  source?: string;
  base?: string;
  state?: string;
  head?: string;
  fetch?: boolean;
  json?: boolean;
}

export type DriftErrorCode =
  | "no_state"
  | "state_unreadable"
  | "no_source"
  | "live_only"
  | "no_base"
  | "bad_base"
  | "bad_head"
  | "not_a_repo"
  | "fetch_failed"
  | "no_upstream"
  | "head_not_found"
  | "base_not_found"
  | "base_not_ancestor"
  | "git_failed";

export interface DriftError {
  code: DriftErrorCode;
  message: string;
}

export interface DriftInputs {
  source: string;
  base: string;
  baseFrom: "flag" | "reconciledTo" | "snapshot";
}

export interface DriftCommit {
  sha: string;
  subject: string;
  author: string;
  date: string;
}

export interface DriftFile {
  path: string;
  /** First letter of git's status: A, M, D, R, C, T. */
  status: string;
  /** Set for renames/copies: the path the content came from. `path` is the new one. */
  oldPath?: string;
  group: string;
}

export interface DriftReport {
  source: string;
  base: string;
  baseFrom: DriftInputs["baseFrom"];
  head: { ref: string; sha: string };
  commits: number;
  commitList: DriftCommit[];
  files: DriftFile[];
  groups: Array<{ group: string; files: number }>;
  excluded: string[];
  fetched: boolean;
}

// A SHA or abbreviation, nothing else. Rejecting refs/branch names here is
// deliberate: the base is a recorded cut, and a moving ref would change the
// answer between two runs.
const SHA_RE = /^[0-9a-f]{7,64}$/i;

interface MigrationStateLike {
  source?: {
    kind?: string | null;
    repo?: string | null;
    snapshot?: { sha?: string | null } | null;
    reconciledTo?: { sha?: string | null } | null;
  };
}

/** Pure: flags override the file; `reconciledTo` wins over `snapshot` (it is the later point). */
export function resolveDriftInputs(
  state: MigrationStateLike | null,
  flags: Pick<DriftFlags, "source" | "base">,
): DriftInputs | { error: DriftError } {
  const src = state?.source;
  let source = flags.source;
  if (!source) {
    if (!state) {
      return {
        error: {
          code: "no_state",
          message: "no state file and no --source/--base given, so there is nothing to compare",
        },
      };
    }
    if (src?.kind === "live-only") {
      return {
        error: {
          code: "live_only",
          message:
            "source.kind is live-only: there is no source repo, so there are no source commits to count. Re-run `parity run` against prod instead (the weaker check)",
        },
      };
    }
    if (!src?.repo) {
      return { error: { code: "no_source", message: "source.repo is not set in the state file" } };
    }
    source = src.repo;
  }

  let base = flags.base;
  let baseFrom: DriftInputs["baseFrom"] = "flag";
  if (!base) {
    if (src?.reconciledTo?.sha) {
      base = src.reconciledTo.sha;
      baseFrom = "reconciledTo";
    } else if (src?.snapshot?.sha) {
      base = src.snapshot.sha;
      baseFrom = "snapshot";
    }
  }
  if (!base) {
    return {
      error: {
        code: "no_base",
        message:
          "no base commit: pass --base, or the state file has neither source.reconciledTo.sha nor source.snapshot.sha (the cut was never recorded)",
      },
    };
  }
  if (!SHA_RE.test(base)) {
    return { error: { code: "bad_base", message: `base "${base}" is not a commit SHA` } };
  }
  return { source, base, baseFrom };
}

/**
 * Format is `%H \x1f %an \x1f %aI \x1f %s \x1e`. Separators are control chars
 * that cannot appear in a subject or name, so no quoting scheme is needed.
 */
export function parseCommitLog(stdout: string): DriftCommit[] {
  const out: DriftCommit[] = [];
  for (const rec of stdout.split("\x1e")) {
    const r = rec.replace(/^\n+/, "");
    if (!r.trim()) continue;
    const [sha = "", author = "", date = "", ...subject] = r.split("\x1f");
    if (sha) out.push({ sha, author, date, subject: subject.join("\x1f").trim() });
  }
  return out;
}

const WRAPPER_DIRS = new Set(["src", "packages", "apps"]);

/**
 * Top-level directory, except under a wrapper dir (`src/`, `packages/`,
 * `apps/`) where it is the first two segments — `src` alone would lump every
 * section, loader and component of a Fresh app into one group, which is the
 * one thing a reconciler wants split. Root-level files group as "(root)".
 */
export function groupOf(path: string): string {
  const seg = path.split("/");
  if (seg.length === 1) return "(root)";
  if (WRAPPER_DIRS.has(seg[0] as string) && seg.length > 2) return `${seg[0]}/${seg[1]}`;
  return seg[0] as string;
}

/**
 * Parses `git diff --name-status` (tab-separated). Renames/copies carry two
 * paths; we keep the new one in `path` and the old in `oldPath` so a group
 * count reflects where the file lives now.
 */
export function parseNameStatus(stdout: string): DriftFile[] {
  const out: DriftFile[] = [];
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    const parts = line.split("\t");
    const status = (parts[0] ?? "").charAt(0);
    if (!status) continue;
    if ((status === "R" || status === "C") && parts.length >= 3) {
      out.push({
        path: parts[2] as string,
        status,
        oldPath: parts[1] as string,
        group: groupOf(parts[2] as string),
      });
    } else if (parts[1]) {
      out.push({ path: parts[1], status, group: groupOf(parts[1]) });
    }
  }
  return out;
}

export function groupFiles(files: DriftFile[]): Array<{ group: string; files: number }> {
  const m = new Map<string, number>();
  for (const f of files) m.set(f.group, (m.get(f.group) ?? 0) + 1);
  return [...m.entries()]
    .map(([group, files]) => ({ group, files }))
    .sort((a, b) => b.files - a.files || a.group.localeCompare(b.group));
}

type GitResult = { ok: true; stdout: string } | { ok: false; stderr: string };

// Argument array, never a shell: SHAs and paths come from a file.
function git(source: string, args: string[]): GitResult {
  const r = spawnSync("git", ["-C", source, "-c", "core.quotepath=false", ...args], {
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  if (r.error || r.status !== 0) {
    return { ok: false, stderr: (r.error?.message ?? r.stderr ?? "").trim() };
  }
  return { ok: true, stdout: r.stdout };
}

export function computeDrift(
  inputs: DriftInputs,
  opts: { head?: string; fetch?: boolean },
): DriftReport | { error: DriftError } {
  const { source, base, baseFrom } = inputs;
  const headRef = opts.head ?? "@{upstream}";
  const fail = (code: DriftErrorCode, message: string) => ({ error: { code, message } });

  if (headRef.startsWith("-")) return fail("bad_head", `head "${headRef}" looks like a flag`);
  if (!existsSync(source)) return fail("not_a_repo", `${source} does not exist`);
  const inside = git(source, ["rev-parse", "--is-inside-work-tree"]);
  if (!inside.ok || inside.stdout.trim() !== "true") {
    return fail("not_a_repo", `${source} is not a git work tree`);
  }

  const doFetch = opts.fetch !== false;
  if (doFetch) {
    const f = git(source, ["fetch", "--quiet"]);
    if (!f.ok) {
      return fail(
        "fetch_failed",
        `git fetch failed (${f.stderr || "no output"}); pass --no-fetch to measure against what is already local`,
      );
    }
  }

  const head = git(source, ["rev-parse", "--verify", "--end-of-options", `${headRef}^{commit}`]);
  if (!head.ok) {
    return headRef === "@{upstream}"
      ? fail("no_upstream", `the current branch of ${source} has no upstream to compare against`)
      : fail("head_not_found", `${headRef} does not resolve to a commit in ${source}`);
  }
  const headSha = head.stdout.trim();

  const b = git(source, ["rev-parse", "--verify", "--end-of-options", `${base}^{commit}`]);
  if (!b.ok) {
    return fail(
      "base_not_found",
      `base ${base} is not a commit in ${source}; the clone may be shallow or a different repo`,
    );
  }
  const baseSha = b.stdout.trim();

  // After a force-push/rebase the base can exist locally but not under head;
  // base..head would then list history that was never "new", so refuse.
  const anc = spawnSync("git", ["-C", source, "merge-base", "--is-ancestor", baseSha, headSha]);
  if (anc.status === 1) {
    return fail(
      "base_not_ancestor",
      `base ${base} is not an ancestor of ${headRef} (history rewritten?)`,
    );
  }
  if (anc.status !== 0)
    return fail("git_failed", `git merge-base failed: ${anc.stderr?.toString().trim()}`);

  const range = `${baseSha}..${headSha}`;
  const log = git(source, [
    "log",
    "--format=%H%x1f%an%x1f%aI%x1f%s%x1e",
    range,
    "--",
    ".",
    ...DRIFT_EXCLUDES,
  ]);
  if (!log.ok) return fail("git_failed", `git log failed: ${log.stderr}`);
  const diff = git(source, [
    "diff",
    "--name-status",
    "-M",
    baseSha,
    headSha,
    "--",
    ".",
    ...DRIFT_EXCLUDES,
  ]);
  if (!diff.ok) return fail("git_failed", `git diff failed: ${diff.stderr}`);

  const commitList = parseCommitLog(log.stdout);
  const files = parseNameStatus(diff.stdout);
  return {
    source,
    base,
    baseFrom,
    head: { ref: headRef, sha: headSha },
    commits: commitList.length,
    commitList,
    files,
    groups: groupFiles(files),
    excluded: [...DRIFT_EXCLUDES],
    fetched: doFetch,
  };
}

function loadState(path: string): MigrationStateLike | null | { error: DriftError } {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as MigrationStateLike;
  } catch (err) {
    return { error: { code: "state_unreadable", message: `${path}: ${(err as Error).message}` } };
  }
}

export function runDrift(flags: DriftFlags): DriftReport | { error: DriftError } {
  let state: MigrationStateLike | null = null;
  // Only read the file when a flag does not already supply everything.
  if (!(flags.source && flags.base)) {
    const loaded = loadState(resolve(flags.state ?? ".parity/migration.json"));
    if (loaded && "error" in loaded) return loaded;
    state = loaded;
  }
  const inputs = resolveDriftInputs(state, flags);
  if ("error" in inputs) return inputs;
  return computeDrift(inputs, { head: flags.head, fetch: flags.fetch });
}

/** 0 no drift, 1 drift, 2 could not tell. */
export function driftCommand(flags: DriftFlags): number {
  const r = runDrift(flags);
  if ("error" in r) {
    if (flags.json) console.log(JSON.stringify({ error: r.error }));
    else
      console.error(chalk.red(`  could not measure drift [${r.error.code}]: ${r.error.message}`));
    return 2;
  }
  if (flags.json) {
    console.log(JSON.stringify(r));
  } else {
    const base = `${r.base.slice(0, 7)} (${r.baseFrom})`;
    console.log(`  source  ${r.source}`);
    console.log(`  range   ${base} .. ${r.head.sha.slice(0, 7)} (${r.head.ref})`);
    console.log(
      `  drift   ${r.commits} commit(s), ${r.files.length} file(s)${r.fetched ? "" : "  [not fetched]"}`,
    );
    for (const g of r.groups) console.log(`    ${String(g.files).padStart(4)}  ${g.group}`);
    for (const c of r.commitList) console.log(`  ${c.sha.slice(0, 7)} ${c.subject}`);
  }
  return r.commits > 0 ? 1 : 0;
}
