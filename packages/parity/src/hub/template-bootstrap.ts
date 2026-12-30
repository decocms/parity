/**
 * `template-bootstrap` in the hub (#966 d): the target's template copied into a repository that has no code yet,
 * with the starter theme the capture wrote, as the first commit of the migration branch. It replaces the template
 * copy of `skills/migration-orchestrator/phases/repo-setup.md` that an LLM ran through `runner`.
 *
 * What holds:
 *   - Never over code. A repository whose migration branch already holds more than a README, a licence and git
 *     files is adopted as it is, and the end says so: re-scaffolding would clobber real work.
 *   - Never on the default branch. The commit lands on `target.branch`, a plain push that only fast-forwards it.
 *     When the migration branch is the default branch, the copy goes to its own branch with a PR into it, and the
 *     run waits for a person to merge it: the hub merges nothing.
 *   - What is specific to one target (which template, where its theme goes) is its adapter's
 *     (`migrate/targets/index.ts`, `bootstrap`). A target that declares none is a failure, never a skip.
 *   - The work happens in a worktree of its own, removed at the end: the checkout's working tree is left alone.
 *   - Every `git` and `gh` call goes through `deps.run`, the template clone through `deps.clone`: the credential
 *     is the caller's, and tests make no network call.
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { emitEvent } from "../events.ts";
import { writeStateAtomic } from "../migrate/state-file.ts";
import { getTarget } from "../migrate/targets/index.ts";
import { parkQuestion, readQuestions } from "../questions.ts";
import { contractGate } from "./contract.ts";
import { readJson } from "./data.ts";
import { withWriteLock } from "./dir-lock.ts";
import { captureOut } from "./plan-step.ts";
import { type Run, packageManagerOf, said, tools } from "./target-repo.ts";
import { runProcess } from "./worker.ts";

// biome-ignore lint/suspicious/noExplicitAny: migration.json is free-form
type Json = Record<string, any>;

export type TemplateOutcome =
  | { status: "bootstrapped"; template: string; commit: string; theme: string }
  /** The branch already had code, or the source scaffolds the target itself: nothing was copied, and why. */
  | { status: "adopted" | "skipped"; reason: string }
  | { status: "waiting"; reason: string; questionId: string }
  | { status: "failed"; reason: string };

export interface TemplateDeps {
  /** The environment of every `git` and `gh` call: the organization's credential, from the caller. */
  env: NodeJS.ProcessEnv;
  run?: Run;
  /** The template's tree into `into` (a fresh directory). Null when it went through, else why not. */
  clone?: (template: string, into: string, signal: AbortSignal) => Promise<string | null>;
}

/** The branch a copy goes to when the migration branch is the default one. */
export const BOOTSTRAP_BRANCH = "parity/template-bootstrap";
/** What a repository holds before anyone wrote code in it: `gh repo create --add-readme` and git's own files. */
const NOT_CODE =
  /^(readme|license|licence|copying)(\..*)?$|^\.git(ignore|attributes|hub)$|^\.parity$/i;

export async function runTemplateBootstrap(
  o: { dir: string; signal?: AbortSignal },
  deps: TemplateDeps,
): Promise<TemplateOutcome> {
  const dir = resolve(o.dir);
  const signal = o.signal ?? new AbortController().signal;
  const end = (out: TemplateOutcome): TemplateOutcome => {
    emitEvent(dir, "template-end", out);
    return out;
  };
  const gate = contractGate(dir);
  if (gate) return end({ status: "failed", reason: `template-bootstrap did not start: ${gate}` });
  const state = readJson<Json>(join(dir, "migration.json"));
  if (!state)
    return end({ status: "failed", reason: `cannot read ${join(dir, "migration.json")}` });
  const t: Json = state.target ?? {};
  if (!t.repo || !t.dir || !t.branch || !t.defaultBranch)
    return end({
      status: "failed",
      reason:
        "target.repo, target.dir, target.branch and target.defaultBranch are not all recorded: repo-setup records them",
    });
  // `repo-setup.md`: deco-migrate scaffolds the target from the source repository in `migrate-script`.
  if (state.source?.kind === "deco-fresh")
    return end({
      status: "skipped",
      reason: "the source is deco-fresh: deco-migrate scaffolds the target in migrate-script",
    });
  const platform = t.platform ?? state.platform;
  const target = typeof platform === "string" ? getTarget(platform) : undefined;
  if (!target?.bootstrap)
    return end({
      status: "failed",
      reason: `the target ${platform ?? "(none recorded)"} declares no template to copy (migrate/targets/index.ts)`,
    });
  const { template, themeAt } = target.bootstrap;
  const run = deps.run ?? ((argv, x) => runProcess(argv, x));
  const { gh, git } = tools(t.dir, { env: deps.env, run }, signal);

  // ---- never over code -----------------------------------------------------------------------------
  const fetched = await git("fetch", "-q", "origin");
  if (fetched.exit !== 0)
    return end({ status: "failed", reason: `git fetch origin failed: ${said(fetched)}` });
  const ls = await git("ls-tree", "--name-only", `refs/remotes/origin/${t.branch}`);
  if (ls.exit !== 0)
    return end({
      status: "failed",
      reason: `the files of ${t.branch} cannot be listed: ${said(ls)}`,
    });
  const code = ls.out
    .split("\n")
    .map((f) => f.trim())
    .filter((f) => f && !NOT_CODE.test(f));
  if (code.length)
    return end({
      status: "adopted",
      reason: `${t.branch} of ${t.repo} already has code (${code.slice(0, 5).join(", ")}${code.length > 5 ? ", …" : ""}): adopted as it is, nothing copied`,
    });

  // ---- the starter theme the plan's capture wrote (`commands/migrate.ts`, `--target`) ----------------------
  const host = URL.canParse(state.source?.prodUrl) ? new URL(state.source.prodUrl).host : "";
  const theme = join(captureOut(dir), host, target.theme?.filename ?? "");
  if (!host || !target.theme || !existsSync(theme))
    return end({
      status: "failed",
      reason: `no starter theme at ${theme}: the reconcile phase's capture writes it with --target ${platform}`,
    });

  // ---- the default branch takes a PR, and only a person merges it ----------------------------------------
  const viaPr = t.branch === t.defaultBranch;
  const blocks = `template-bootstrap: merge ${BOOTSTRAP_BRANCH}`;
  const open = readQuestions(dir).find((q) => q.blocks === blocks && q.status === "open");
  if (viaPr && open)
    return end({
      status: "waiting",
      reason: `the template copy waits in a PR into ${t.branch} for a person to merge it`,
      questionId: open.id,
    });

  // ---- copy, commit, push, in a worktree of its own ------------------------------------------------------
  const work = mkdtempSync(join(tmpdir(), "parity-bootstrap-"));
  const tree = join(work, "tree");
  const from = join(work, "template");
  try {
    const added = await git(
      "worktree",
      "add",
      "-q",
      "--detach",
      tree,
      `refs/remotes/origin/${t.branch}`,
    );
    if (added.exit !== 0)
      return end({ status: "failed", reason: `git worktree add failed: ${said(added)}` });
    const cloned = await (
      deps.clone ??
      (async (repo, into, s) => {
        const r = await run(["gh", "repo", "clone", repo, into, "--", "--depth", "1"], {
          cwd: work,
          env: deps.env,
          signal: s,
        });
        return r.exit === 0 ? null : said(r);
      })
    )(template, from, signal);
    if (cloned !== null)
      return end({
        status: "failed",
        reason: `the template ${template} could not be cloned: ${cloned}`,
      });
    cpSync(from, tree, { recursive: true, filter: (src) => !/[\\/]\.git$/.test(src) });
    mkdirSync(dirname(join(tree, themeAt)), { recursive: true });
    cpSync(theme, join(tree, themeAt));
    const w = tools(tree, { env: deps.env, run }, signal).git;
    const message = `chore: scaffold from ${template}, with the starter theme at ${themeAt}`;
    const staged = await w("add", "-A");
    const made =
      staged.exit === 0
        ? await w("-c", "commit.gpgsign=false", "commit", "--no-verify", "-q", "-m", message)
        : staged;
    if (made.exit !== 0)
      return end({ status: "failed", reason: `the copy could not be committed: ${said(made)}` });
    const commit = (await w("rev-parse", "HEAD")).out.trim();
    // A plain push: it fast-forwards the branch over the README commit, and never moves anyone's work.
    const to = viaPr ? BOOTSTRAP_BRANCH : t.branch;
    const pushed = await w("push", "-q", "origin", `HEAD:refs/heads/${to}`);
    if (pushed.exit !== 0)
      return end({ status: "failed", reason: `git push to ${to} failed: ${said(pushed)}` });
    if (viaPr) {
      const pr = await gh(
        ...["pr", "create", "--repo", t.repo, "--base", t.branch, "--head", BOOTSTRAP_BRANCH],
        ...[
          "--title",
          message,
          "--body",
          `Scaffolded by parity from ${template} (template-bootstrap).`,
        ],
      );
      if (pr.exit !== 0)
        return end({ status: "failed", reason: `gh pr create failed: ${said(pr)}` });
      const q = parkQuestion(dir, {
        kind: "hard-stop",
        phase: "template-bootstrap",
        question: `The template copy is in ${pr.out.trim() || `a PR from ${BOOTSTRAP_BRANCH}`} into ${t.branch}, the default branch. Merge it, then answer "done".`,
        options: ["done"],
        applied: "blocked",
        blocks,
      });
      if (!q.ok)
        return end({ status: "failed", reason: `the question could not be parked: ${q.error}` });
      return end({
        status: "waiting",
        reason: `the template copy waits in a PR into ${t.branch} for a person to merge it`,
        questionId: q.value.id,
      });
    }
    // `package-manager.md`: the lockfile the template committed decides, right after the copy.
    if (!state.conventions?.packageManager) {
      await git("fetch", "-q", "origin");
      const pm = await packageManagerOf({ gh, git }, t.branch);
      if ("pm" in pm)
        withWriteLock(dir, () => {
          const s = readJson<Json>(join(dir, "migration.json"));
          if (!s || s.conventions?.packageManager) return;
          s.conventions = { ...s.conventions, packageManager: pm.pm };
          writeStateAtomic(dir, s);
          emitEvent(dir, "state-set", { key: "conventions", by: "template-bootstrap" });
        });
    }
    return end({ status: "bootstrapped", template, commit, theme: themeAt });
  } finally {
    await git("worktree", "remove", "--force", tree);
    rmSync(work, { recursive: true, force: true });
  }
}
