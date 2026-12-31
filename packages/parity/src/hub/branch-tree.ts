/**
 * The migration branch as the steps that write code see it (#966): a worktree of `origin/<target.branch>`, and one
 * way to publish what was committed there. Shared by `template-bootstrap`, `workflows` and the transpiler, because
 * every later task (a porter, a fixer) is cut from `origin/<target.branch>`: work a step leaves in the local
 * checkout never reaches them.
 *
 * What holds:
 *   - The checkout's working tree is never touched: the worktree is detached, of its own, and removed at the end,
 *     whatever happened. A killed step leaves a worktree directory to delete, never a dirty checkout.
 *   - `publish` on the migration branch is a plain push: it fast-forwards the branch, and is refused if someone
 *     moved it meanwhile. Nothing here ever forces that branch, or the default one.
 *   - When the migration branch is the default branch, `publish` pushes to a branch of the step's own, opens a PR
 *     into it and asks the hub's one merge (`auto-merge.ts`). Nothing reviewed or QA'd that PR, so today it is not
 *     merged: a question is parked with why. While that question is open, the step does not start.
 *   - That branch of the step's own (`pr.head`, `parity/<step>`) may be there from an earlier attempt, cut from an
 *     older default branch, where a plain push is refused every time. With a PR open from it, the step waits on
 *     that PR and pushes nothing. With none, it alone is replaced, with a lease on the commit just read.
 *   - The steps run third-party code here (the transpiler's commands, an agent), and the worktree shares the
 *     checkout's `.git/config`: a filter they plant runs on the step's next `git add`. So git runs `untrusted`
 *     (`tools`): `add`, `diff`, `commit` with no credential and none of the hub's variables, `fetch`, `push` and
 *     `ls-remote` through `remoteEnv`. What stays: that filter still runs, as the hub's OS user, with its `HOME`
 *     (`dispatch-git.ts` says what only another user or a sandbox stops).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parkQuestion, readQuestions } from "../questions.ts";
import { type Verdict, ghMerger, hubMerge } from "./auto-merge.ts";
import { readJson } from "./data.ts";
import { plainEnv } from "./dispatch-git.ts";
import { type Run, type Tools, said, tools } from "./target-repo.ts";
import { runProcess } from "./worker.ts";

export interface BranchTarget {
  repo: string;
  /** The local checkout whose `origin` is `repo`: worktrees are added from it. */
  dir: string;
  branch: string;
  defaultBranch: string;
}

/** The `target.*` keys a step on the migration branch needs, or why they are not all there. */
export function branchTarget(t: unknown): BranchTarget | { reason: string } {
  const x = (t ?? {}) as Record<string, unknown>;
  const ok = (["repo", "dir", "branch", "defaultBranch"] as const).every(
    (k) => typeof x[k] === "string" && x[k],
  );
  return ok
    ? (x as unknown as BranchTarget)
    : {
        reason:
          "target.repo, target.dir, target.branch and target.defaultBranch are not all recorded: repo-setup records them",
      };
}

export interface BranchTreeOptions {
  /** The migration's `.parity/`, where the merge question is parked. */
  dir: string;
  target: BranchTarget;
  env: NodeJS.ProcessEnv;
  run?: Run;
  signal: AbortSignal;
  /** The worktree directory's name, for a tool that names what it writes after it. Absent: `tree`. */
  name?: string;
  /**
   * When the migration branch is the default branch: the step's own branch, its phase, what it publishes (as a
   * sentence's subject: "the template copy") and the PR's text.
   */
  pr: { head: string; phase: string; what: string; title: string; body: string };
}

export type Waiting = { status: "waiting"; reason: string; questionId: string };
export type Failed = { status: "failed"; reason: string };
/** `pushed`: the branch moved to the worktree's HEAD; false = nothing was committed since the last publish. */
export type Published = { status: "pushed"; pushed: boolean; head: string } | Waiting | Failed;

export interface BranchTree {
  /** The worktree's path. */
  path: string;
  /** `git` in the worktree: the caller's credential for `fetch`, `push`, `ls-remote` alone (`tools`, `untrusted`). */
  git: Tools["git"];
  gh: Tools["gh"];
  /** Any other command, in the worktree, with no credential. */
  run: (argv: string[]) => ReturnType<Run>;
  /** The commit the worktree was cut at: `origin/<branch>` when the step started. */
  base: string;
  publish: () => Promise<Published>;
}

/** What a repository holds before anyone wrote code in it: `gh repo create --add-readme` and git's own files. */
const NOT_CODE =
  /^(readme|license|licence|copying)(\..*)?$|^\.git(ignore|attributes|hub)$|^\.parity$/i;

/** The top-level names of a branch that are code: a step that scaffolds never writes over one. */
export const codeIn = (lsTree: string): string[] =>
  lsTree
    .split("\n")
    .map((f) => f.trim())
    .filter((f) => f && !NOT_CODE.test(f));

const mergeBlocks = (pr: BranchTreeOptions["pr"]) => `${pr.phase}: merge ${pr.head}`;

/**
 * Runs `work` in a worktree of the migration branch. The step decides when to publish: before a dispatch that needs
 * what it committed on GitHub, or at its end. What it never published is dropped with the worktree.
 */
export async function onMigrationBranch<R>(
  o: BranchTreeOptions,
  work: (tree: BranchTree) => Promise<R>,
): Promise<R | Waiting | Failed> {
  const t = o.target;
  const viaPr = t.branch === t.defaultBranch;
  const blocks = mergeBlocks(o.pr);
  const open = readQuestions(o.dir).find((q) => q.blocks === blocks && q.status === "open");
  const waiting = (questionId: string): Waiting => ({
    status: "waiting",
    reason: `${o.pr.what} waits in a PR into ${t.branch} for a person to merge it`,
    questionId,
  });
  if (viaPr && open) return waiting(open.id);
  const run: Run = o.run ?? ((argv, x) => runProcess(argv, x));
  const { git, gh } = tools(t.dir, { env: o.env, run }, o.signal, { untrusted: true });
  const fetched = await git("fetch", "-q", "origin");
  if (fetched.exit !== 0)
    return { status: "failed", reason: `git fetch origin failed: ${said(fetched)}` };
  const work0 = mkdtempSync(join(tmpdir(), "parity-branch-"));
  const path = join(work0, o.name && /^[\w][\w.-]*$/.test(o.name) ? o.name : "tree");
  try {
    const added = await git(
      "worktree",
      "add",
      "-q",
      "--detach",
      path,
      `refs/remotes/origin/${t.branch}`,
    );
    if (added.exit !== 0)
      return { status: "failed", reason: `no worktree of ${t.branch}: ${said(added)}` };
    const w = tools(path, { env: o.env, run }, o.signal, { untrusted: true });
    const head = async () => (await w.git("rev-parse", "HEAD")).out.trim();
    const base = await head();
    let published = base;
    const publish = async (): Promise<Published> => {
      const now = await head();
      if (now === published) return { status: "pushed", pushed: false, head: now };
      const to = viaPr ? o.pr.head : t.branch;
      let lease: string[] = [];
      if (viaPr) {
        const left = await leftover();
        if ("reason" in left) return { status: "failed", reason: left.reason };
        if (left.pr) return await ask(left.pr);
        if (left.sha) lease = [`--force-with-lease=refs/heads/${to}:${left.sha}`];
      }
      // Plain but for the step's own leftover: a fast-forward over what the step started from, never over anyone's
      // later work.
      const pushed = await w.git("push", "-q", ...lease, "origin", `HEAD:refs/heads/${to}`);
      if (pushed.exit !== 0)
        return { status: "failed", reason: `git push to ${to} failed: ${said(pushed)}` };
      published = now;
      if (!viaPr) return { status: "pushed", pushed: true, head: now };
      const pr = await gh(
        ...["pr", "create", "--repo", t.repo, "--base", t.branch, "--head", o.pr.head],
        ...["--title", o.pr.title, "--body", o.pr.body],
      );
      if (pr.exit !== 0) return { status: "failed", reason: `gh pr create failed: ${said(pr)}` };
      return await ask(pr.out.trim());
    };
    /** What an earlier attempt left on the step's own branch: its commit, and the PR open from it. */
    const leftover = async (): Promise<{ sha?: string; pr?: string } | { reason: string }> => {
      const ref = `refs/heads/${o.pr.head}`;
      const ls = await w.git("ls-remote", "origin", ref);
      if (ls.exit !== 0)
        return { reason: `whether ${o.pr.head} exists cannot be read: ${said(ls)}` };
      const sha = ls.out.split(/\s/)[0];
      if (!sha) return {};
      const list = await gh(
        ...["pr", "list", "--repo", t.repo, "--head", o.pr.head, "--state", "open"],
        ...["--json", "url,isCrossRepository"],
      );
      // Not knowing is not "no PR": the branch under an open one is never replaced.
      const unread = { reason: `the open PRs from ${o.pr.head} cannot be read: ${said(list)}` };
      if (list.exit !== 0) return unread;
      try {
        const prs = JSON.parse(list.out) as Array<{ url: string; isCrossRepository: boolean }>;
        // `--head` matches the name alone: a fork's branch of the same name is not this one.
        return { sha, pr: prs.find((p) => !p.isCrossRepository)?.url };
      } catch {
        return unread;
      }
    };
    const ask = async (url: string): Promise<Published> => {
      const n = Number(/\/pull\/(\d+)/.exec(url)?.[1]);
      // No step here is reviewed or QA'd: the one merge says so, and the question carries it.
      const verdicts: Verdict[] = [];
      const merged = n
        ? await hubMerge(
            {
              ...{ dir: o.dir, state: readJson(join(o.dir, "migration.json")) ?? {}, pr: n },
              ...{ prRepo: t.repo, verdicts, what: o.pr.what },
            },
            ghMerger(async (args) => {
              const r = await gh(...args);
              if (r.exit !== 0) throw new Error(said(r));
              return r.out;
            }),
          )
        : null;
      if (merged?.status === "merged") return { status: "pushed", pushed: true, head: merged.sha };
      const why =
        merged?.status === "refused" ? ` The hub did not merge it: ${merged.reason}.` : "";
      const q = parkQuestion(o.dir, {
        kind: "hard-stop",
        phase: o.pr.phase,
        question: `${o.pr.what[0]?.toUpperCase()}${o.pr.what.slice(1)} is in ${url || `a PR from ${o.pr.head}`} into ${t.branch}, the default branch. Merge it, then answer "done".${why}`,
        options: ["done"],
        applied: "blocked",
        blocks,
      });
      if (!q.ok)
        return { status: "failed", reason: `the question could not be parked: ${q.error}` };
      return waiting(q.value.id);
    };
    const inTree = (argv: string[]) =>
      run(argv, { cwd: path, env: plainEnv(o.env), signal: o.signal });
    return await work({ path, git: w.git, gh: w.gh, run: inTree, base, publish });
  } finally {
    await git("worktree", "remove", "--force", path);
    rmSync(work0, { recursive: true, force: true });
  }
}
