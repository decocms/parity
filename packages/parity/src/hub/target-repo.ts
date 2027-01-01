/**
 * The target repository in the hub (#966 d): adopt it or create it, switch its Actions off, record its package
 * manager, and put the migration on its own branch of it. It replaces `repo-setup` in
 * `skills/migration-orchestrator/phases/repo-setup.md` (steps 0, 0b and the package manager) that an LLM ran
 * through `runner`.
 *
 * What holds:
 *   - Creating a repository on GitHub is a hard stop: it runs only when the contract names it
 *     (`autonomy.authorized` holds `create-repo:<owner>/<name>`), or a person answered its parked question.
 *     Anything else parks the question once and waits. A repository whose existence cannot be read is a failure,
 *     never "missing": a network error must not become a `gh repo create`.
 *   - Switching Actions off on a repository the run did not create is a hard stop too: the contract names it
 *     (`disable-actions:<owner>/<name>`) or a person answered. It turns off every workflow somebody else uses.
 *   - Private, always (`repo-setup.md`, step 4): a public repository cannot be un-leaked.
 *   - The branch mode: the migration lands on `target.branch` (default `parity/migration`), cut from the default
 *     branch, and every task branches from it and opens its PR to it (`worker.ts`, `page-loop-steps.ts` read
 *     it). The default branch is never written by the run.
 *   - Preflight refuses when the branch the run would write to is the default branch and it is not protected,
 *     or when it cannot tell. "Cannot tell" is never a pass.
 *   - What is recorded is kept: `target.repo`, `target.branch`, `target.actions` and
 *     `conventions.packageManager` are written only where nothing is.
 *   - Every `git` and `gh` call goes through `deps.run`, with `deps.env`: the credential is the caller's.
 *
 * Not here yet: the template copy and the starter theme (`template-bootstrap`), and `conventions.rules` /
 * `conventions.gates` (scout's `find-conventions`).
 */
import { join, resolve } from "node:path";
import { emitEvent } from "../events.ts";
import { writeStateAtomic } from "../migrate/state-file.ts";
import { parkQuestion, readQuestions } from "../questions.ts";
import { contractGate } from "./contract.ts";
import { readEvents, readJson } from "./data.ts";
import { withWriteLock } from "./dir-lock.ts";
import { remoteToolsEnv, untrustedEnv } from "./dispatch-git.ts";
import { NoGitAccess } from "./org-git.ts";
import { runProcess } from "./worker.ts";

// biome-ignore lint/suspicious/noExplicitAny: migration.json is free-form
type Json = Record<string, any>;

/** The branch the migration lands on when the state names none. */
export const MIGRATION_BRANCH = "parity/migration";

export type Run = (
  argv: string[],
  o: { cwd: string; env: NodeJS.ProcessEnv; signal: AbortSignal },
) => Promise<{ exit: number | null; out: string; err: string }>;

export interface TargetRepoDeps {
  /** The environment of every `git` and `gh` call: the organization's credential, from the caller. */
  env: NodeJS.ProcessEnv;
  run?: Run;
}

export interface TargetRepoOptions {
  /** The migration's `.parity/`. */
  dir: string;
  signal?: AbortSignal;
}

export type TargetRepoOutcome =
  | {
      status: "ready";
      repo: string;
      branch: string;
      defaultBranch: string;
      created: boolean;
      recorded: string[];
      kept: string[];
      /** Questions parked that do not stop the run (Actions it could not switch off, two lockfiles). */
      asked: string[];
      /** What it could not settle and left to a later step, said out loud. */
      missing: string[];
    }
  | { status: "waiting"; reason: string; questionId: string }
  | { status: "failed"; reason: string };

/** The last target step's end, for the run router's input. */
export function lastTargetRepo(
  events: Array<{ type: string; [k: string]: unknown }>,
): { status: TargetRepoOutcome["status"]; reason?: string } | null {
  const e = events.filter((x) => x.type === "target-repo-end").at(-1);
  return e
    ? { status: e.status as TargetRepoOutcome["status"], reason: e.reason as string | undefined }
    : null;
}

/** `owner/name` from what a form or a person wrote: `owner/name`, an https or an ssh GitHub URL. */
export function repoSlug(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const m =
    /^(?:https:\/\/github\.com\/|git@github\.com:)?([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(
      v.trim(),
    );
  return m ? `${m[1]}/${m[2]}` : null;
}

const NAME = /^[\w.][\w./-]*$/;

/**
 * A gh/git caller bound to one checkout and one credential. `untrusted`: an agent or a third-party command runs,
 * or ran, in this checkout or a worktree of it (they share `.git/config`), so git's environment is split as in
 * `dispatch-git.ts` (`untrustedEnv`): the credential only for a command that talks to the remote, and only when no
 * setting of the repository can read it. `gh` is left as it is: with `--repo` and `--head` it reads git's settings
 * and runs `git remote -v`, none of which starts a program a setting names.
 */
export function tools(
  cwd: string,
  deps: TargetRepoDeps,
  signal: AbortSignal,
  o: { untrusted?: boolean } = {},
) {
  const run = deps.run ?? ((argv, o) => runProcess(argv, o));
  const gh = (...args: string[]) => run(["gh", ...args], { cwd, env: deps.env, signal });
  // As in `dispatch-git.ts`: agents write to this checkout, so git runs here as in a repository nobody vetted.
  const git = async (...args: string[]) => {
    let env = deps.env;
    if (o.untrusted)
      try {
        env = await untrustedEnv(cwd, args, deps.env);
      } catch (e) {
        if (!(e instanceof NoGitAccess)) throw e;
        return { exit: 1, out: "", err: e.message };
      }
    return run(
      ["git", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-C", cwd, ...args],
      { cwd, env, signal },
    );
  };
  return { gh, git };
}
export type Tools = ReturnType<typeof tools>;
export const said = (r: { out: string; err: string }) =>
  // V8 prints its reason first and a stack of addresses after: the last lines alone say nothing to anybody.
  /JavaScript heap out of memory/.test(r.err)
    ? "the process ran out of memory"
    : // `runProcess` puts why it stopped a process first, and the process's last lines would hide it.
      /^it took too long/.test(r.err)
      ? "it took too long and was stopped"
      : (r.err || r.out).trim().split("\n").slice(-2).join(" / ").slice(0, 300) || "no output";

/**
 * Whether the run may write to `branch` of `repo`: null when it may, else why not. The run writes to the
 * migration branch; when that is the default branch, only a protection on it stands between an agent's mistake
 * and production, so an unprotected one, or one whose protection cannot be read, is refused.
 */
export async function branchPreflight(
  t: Pick<Tools, "gh">,
  o: { repo: string; branch: string; defaultBranch: string | null },
): Promise<string | null> {
  if (!o.defaultBranch)
    return `the default branch of ${o.repo} cannot be read, so the run cannot tell where it writes`;
  if (o.branch !== o.defaultBranch) return null;
  const b = await t.gh("api", `repos/${o.repo}/branches/${o.branch}`, "--jq", ".protected");
  if (b.exit !== 0)
    return `the run would write to ${o.branch}, the default branch, and its protection cannot be read: ${said(b)}`;
  if (b.out.trim() === "true") return null;
  // A ruleset protects a branch without the classic protection `.protected` reports.
  const rules = await t.gh(
    "api",
    `repos/${o.repo}/rules/branches/${o.branch}`,
    "--jq",
    '[.[].type] | join(",")',
  );
  if (rules.exit !== 0)
    return `the run would write to ${o.branch}, the default branch, and its rules cannot be read: ${said(rules)}`;
  if (rules.out.trim().split(",").includes("pull_request")) return null;
  return `the run would write to ${o.branch}, the default branch of ${o.repo}, and it is not protected: protect it, or let the migration land on its own branch`;
}

/** The preflight against what is recorded, for the run loop to ask before it starts work on the target. */
export async function targetPreflight(
  o: TargetRepoOptions,
  deps: TargetRepoDeps,
): Promise<string | null> {
  const dir = resolve(o.dir);
  const state = readJson<Json>(join(dir, "migration.json"));
  if (!state) return `cannot read ${join(dir, "migration.json")}`;
  const repo = repoSlug(state.target?.repo);
  if (!repo) return "target.repo is not recorded: the target repository step records it";
  const t = tools(
    state.target?.dir ?? resolve(dir, ".."),
    { ...deps, env: remoteToolsEnv(deps.env) },
    o.signal ?? new AbortController().signal,
  );
  const def = await defaultBranchOf(t, repo);
  // No branch on record: the worker cuts tasks from the default branch, so that is where the run writes.
  const branch = await branchPreflight(t, {
    repo,
    branch: state.target?.branch ?? def ?? "",
    defaultBranch: def,
  });
  if (branch) return branch;
  // Over ssh the push goes with the user's key, and the token's scopes say nothing of it.
  const url = await t.git("remote", "get-url", "--push", "--all", "origin");
  const urls = url.exit === 0 ? url.out.trim().split("\n").filter(Boolean) : [];
  if (urls.length && !urls.some((u) => /^https?:/i.test(u))) return null;
  const scope = await workflowScope(t);
  if ("refused" in scope) return scope.refused;
  // Said once, never a refusal: most credentials the hub holds (an App, a fine-grained token) do not say it.
  if ("unknown" in scope && !readEvents(dir).some((e) => e.type === "credential-scope"))
    emitEvent(dir, "credential-scope", {
      scope: "workflow",
      status: "unknown",
      reason: scope.unknown,
    });
  return null;
}

/**
 * Whether the credential may write a workflow file. GitHub refuses a push that adds, changes or removes a file
 * under `.github/workflows/` without the `workflow` scope (a classic token) or workflows write (a fine-grained
 * token, an App), and the template copy and the transpiler's output carry some: without this, the push after a
 * transpiler's half hour is the first to find out. Only a classic token says its scopes (`X-OAuth-Scopes`).
 */
export async function workflowScope(
  t: Pick<Tools, "gh">,
): Promise<{ ok: true } | { refused: string } | { unknown: string }> {
  const r = await t.gh("api", "-i", "/");
  if (r.exit !== 0) return { unknown: `the credential's scopes cannot be read: ${said(r)}` };
  // At the start of a line: `Access-Control-Expose-Headers` names the header too.
  const m = /^x-oauth-scopes:[ \t]*(.*)$/im.exec(r.out);
  if (!m)
    return {
      unknown:
        "the credential does not say its scopes (a fine-grained token or an App): whether it may write workflow files is known at the first push that carries one",
    };
  const scopes = (m[1] ?? "").split(",").map((x) => x.trim());
  return scopes.includes("workflow")
    ? { ok: true }
    : {
        refused: `the GitHub credential has no \`workflow\` scope (it has: ${scopes.filter(Boolean).join(", ") || "none"}), and the run pushes workflow files: add the scope, or use a fine-grained token or App with workflows write`,
      };
}

async function defaultBranchOf(t: Tools, repo: string): Promise<string | null> {
  const r = await t.gh(
    "repo",
    "view",
    repo,
    "--json",
    "defaultBranchRef",
    "--jq",
    ".defaultBranchRef.name",
  );
  const name = r.out.trim();
  return r.exit === 0 && NAME.test(name) ? name : null;
}

/** An open question this step parked under `blocks`, so a repeated run does not ask twice. */
const openAsked = (dir: string, blocks: string) =>
  readQuestions(dir).find((q) => q.blocks === blocks && q.status === "open");

export async function runTargetRepo(
  o: TargetRepoOptions,
  deps: TargetRepoDeps,
): Promise<TargetRepoOutcome> {
  const dir = resolve(o.dir);
  const end = (out: TargetRepoOutcome): TargetRepoOutcome => {
    emitEvent(dir, "target-repo-end", out);
    return out;
  };
  const gate = contractGate(dir);
  if (gate)
    return end({ status: "failed", reason: `the target repository step did not start: ${gate}` });
  const state = readJson<Json>(join(dir, "migration.json"));
  if (!state)
    return end({ status: "failed", reason: `cannot read ${join(dir, "migration.json")}` });
  const intake = readJson<Json>(join(dir, "intake.json"));
  const authorized: string[] = Array.isArray(state.autonomy?.authorized)
    ? state.autonomy.authorized
    : [];
  const named = authorized
    .filter((a) => a.startsWith("create-repo:"))
    .map((a) => repoSlug(a.slice(12)));
  // The contract's own name for it when the form gave none; a guess from the live host is not a name.
  const repo =
    repoSlug(state.target?.repo) ??
    repoSlug(intake?.target?.repo) ??
    (named.length === 1 ? named[0] : null);
  if (!repo)
    return end({
      status: "failed",
      reason:
        "no target repository is named: the form's target.repo, or create-repo:<owner>/<name> in the contract",
    });
  const checkout: string = state.target?.dir ?? intake?.target?.dir ?? resolve(dir, "..");
  // Only what git and gh read: the step was handed the hub's whole environment, model keys included.
  const t = tools(
    checkout,
    { ...deps, env: remoteToolsEnv(deps.env) },
    o.signal ?? new AbortController().signal,
  );
  const blocksCreate = `repo-setup: create-repo:${repo}`;

  // ---- adopt it, or create it --------------------------------------------------------------------
  const view = await t.gh("repo", "view", repo, "--json", "nameWithOwner");
  let created = false;
  if (view.exit !== 0) {
    if (!/Could not resolve to a Repository/i.test(`${view.err}\n${view.out}`))
      return end({ status: "failed", reason: `cannot tell whether ${repo} exists: ${said(view)}` });
    const answered = readQuestions(dir).find(
      (q) =>
        q.blocks === blocksCreate &&
        q.status === "answered" &&
        /^\s*create\b/i.test(q.answer ?? ""),
    );
    if (!authorized.includes(`create-repo:${repo}`) && !answered) {
      const open = openAsked(dir, blocksCreate);
      const why = `${repo} does not exist, and the contract does not authorise creating it`;
      if (open) return end({ status: "waiting", reason: why, questionId: open.id });
      const q = parkQuestion(dir, {
        code: "repo-missing",
        kind: "hard-stop",
        phase: "repo-setup",
        question: `No target repository at ${repo}. Create it (private, with a README so it has a first commit), or name an existing one in the form's target repo.`,
        options: ["create", "another repository"],
        applied: "blocked",
        blocks: blocksCreate,
      });
      if (!q.ok)
        return end({ status: "failed", reason: `the question could not be parked: ${q.error}` });
      return end({ status: "waiting", reason: why, questionId: q.value.id });
    }
    const made = await t.gh("repo", "create", repo, "--private", "--add-readme");
    if (made.exit !== 0)
      return end({ status: "failed", reason: `gh repo create ${repo} failed: ${said(made)}` });
    created = true;
    emitEvent(dir, "target-repo-created", {
      repo,
      by: answered ? `question ${answered.id}` : "contract",
    });
  }

  // ---- the checkout points at it ------------------------------------------------------------------
  const url = `https://github.com/${repo}.git`;
  const origin = await t.git("remote", "get-url", "origin");
  if (origin.exit === 0) {
    if (repoSlug(origin.out.trim())?.toLowerCase() !== repo.toLowerCase())
      return end({
        status: "failed",
        // Never the URL itself: a remote can carry a token.
        reason: `the checkout at ${checkout} has origin ${repoSlug(origin.out) ?? "at an address that is not a plain GitHub one"}, not ${repo}`,
      });
  } else {
    // The launcher's `git init` for a repository repo-setup creates: it has .parity/ and no remote.
    const added = await t.git("remote", "add", "origin", url);
    if (added.exit !== 0)
      return end({ status: "failed", reason: `git remote add origin failed: ${said(added)}` });
  }
  const fetched = await t.git("fetch", "-q", "origin");
  if (fetched.exit !== 0)
    return end({ status: "failed", reason: `git fetch origin failed: ${said(fetched)}` });

  // ---- the branch mode -----------------------------------------------------------------------------
  const defaultBranch = await defaultBranchOf(t, repo);
  if (!defaultBranch)
    return end({
      status: "failed",
      reason: `the default branch of ${repo} cannot be read (an empty repository has none)`,
    });
  const branch: string =
    typeof state.target?.branch === "string" && state.target.branch
      ? state.target.branch
      : MIGRATION_BRANCH;
  if (!NAME.test(branch) || branch.includes(".."))
    return end({ status: "failed", reason: `target.branch is not a branch name: ${branch}` });
  const refused = await branchPreflight(t, { repo, branch, defaultBranch });
  if (refused) return end({ status: "failed", reason: `preflight: ${refused}` });
  // ---- Actions off, before the first push (`repo-setup.md`, step 0b) ---------------------------------
  const asked: string[] = [];
  const missing: string[] = [];
  const ask = (blocks: string, question: string, options: string[]) => {
    const open = openAsked(dir, blocks);
    if (open) return asked.push(open.id);
    const q = parkQuestion(dir, {
      code: "repo-package-manager",
      kind: "hard-stop",
      phase: "repo-setup",
      question,
      options,
      applied: "continued",
      blocks,
    });
    q.ok
      ? asked.push(q.value.id)
      : missing.push(`${blocks} (the question could not be parked: ${q.error})`);
  };
  let actions: string | undefined;
  const enabled = () => t.gh("api", `repos/${repo}/actions/permissions`, "--jq", ".enabled");
  // A repository somebody already uses may deploy or check its default branch with Actions, and the switch turns
  // off every workflow it has. Only the owner may. The run waits: the first push is right after this.
  const ours =
    created || readEvents(dir).some((e) => e.type === "target-repo-created" && e.repo === repo);
  const blocksActions = `repo-setup: disable-actions:${repo}`;
  const ruling =
    readQuestions(dir)
      .filter((q) => q.blocks === blocksActions && q.status === "answered")
      .at(-1)
      ?.answer?.trim() ?? "";
  const keep = /^keep\b/i.test(ruling);
  const stopFor = (why: string, question: string, options: string[]) => {
    const open = openAsked(dir, blocksActions);
    if (open) return end({ status: "waiting", reason: why, questionId: open.id });
    const q = parkQuestion(dir, {
      code: "repo-actions",
      ...{ kind: "hard-stop", phase: "repo-setup", question, options },
      ...{ applied: "blocked", blocks: blocksActions },
    });
    if (!q.ok)
      return end({ status: "failed", reason: `the question could not be parked: ${q.error}` });
    return end({ status: "waiting", reason: why, questionId: q.value.id });
  };
  if (
    state.target?.actions !== "disabled" &&
    !ours &&
    !keep &&
    !/^disable\b/i.test(ruling) &&
    !authorized.includes(`disable-actions:${repo}`)
  ) {
    const now = await enabled();
    if (now.exit === 0 && now.out.trim() === "false") actions = "disabled";
    else
      return stopFor(
        `${repo} already existed, and the contract does not authorise switching its Actions off`,
        `Switch GitHub Actions off on ${repo}? It turns off every workflow of the repository, deploys and scheduled ones too, until go-live. Kept on, each push of the migration runs the workflows that match it.`,
        ["disable", "keep on"],
      );
  }
  if (state.target?.actions !== "disabled" && !actions && !keep) {
    const put = await t.gh(
      "api",
      "-X",
      "PUT",
      `repos/${repo}/actions/permissions`,
      "-F",
      "enabled=false",
    );
    // Read whatever the write said: a person without the token's rights may have switched it off by hand.
    const get = await enabled();
    if (get.exit === 0 && get.out.trim() === "false") actions = "disabled";
    // Not "asked and gone on": the first push is right after this, and the minutes it spends are the organization's
    // clients'. Nothing here needs Actions; only the owner may choose to spend them.
    else
      return stopFor(
        `Actions could not be switched off on ${repo}, and nothing is pushed while they are on`,
        `Actions could not be switched off on ${repo} (${said(put.exit === 0 ? get : put)}). Switch them off in Settings > Actions and answer "disabled", or "keep on" to let every push of the migration run its workflows on the organization's minutes.`,
        ["disabled", "keep on"],
      );
  }

  if (branch !== defaultBranch) {
    const there = await t.git("ls-remote", "--heads", "origin", `refs/heads/${branch}`);
    if (there.exit !== 0)
      return end({
        status: "failed",
        reason: `cannot tell whether ${branch} is on origin: ${said(there)}`,
      });
    if (!there.out.trim()) {
      // Cut from the default branch as origin has it now. A plain push: it creates, and never moves, a branch.
      const cut = await t.git(
        "push",
        "-q",
        "origin",
        `refs/remotes/origin/${defaultBranch}:refs/heads/${branch}`,
      );
      if (cut.exit !== 0)
        return end({
          status: "failed",
          reason: `could not create ${branch} on origin: ${said(cut)}`,
        });
      emitEvent(dir, "target-branch-created", { repo, branch, from: defaultBranch });
    }
  }

  // ---- the package manager ----------------------------------------------------------------------------
  let pm: string | undefined;
  if (!state.conventions?.packageManager) {
    const found = await packageManagerOf(t, branch);
    if ("pm" in found) pm = found.pm;
    else if (found.two)
      ask(
        "repo-setup: package manager",
        `${repo} has ${found.two}: which one is the package manager? (skills/migration-orchestrator/package-manager.md)`,
        ["bun", "pnpm", "yarn", "npm"],
      );
    else missing.push(`conventions.packageManager: ${found.reason}`);
  }
  missing.push(
    "the template copy and the starter theme",
    "conventions.rules and conventions.gates",
  );

  // ---- one write, only where nothing is recorded ----------------------------------------------------
  const recorded: string[] = [];
  const kept: string[] = [];
  let failed = null as string | null;
  withWriteLock(dir, () => {
    const s = readJson<Json>(join(dir, "migration.json"));
    if (!s) {
      failed = `cannot read ${join(dir, "migration.json")}`;
      return;
    }
    const target: Json = { ...s.target };
    const put = (k: string, v: unknown) => {
      if (v === undefined) return;
      if (target[k] !== undefined && target[k] !== null && target[k] !== "")
        kept.push(`target.${k}`);
      else {
        target[k] = v;
        recorded.push(`target.${k}`);
      }
    };
    put("repo", repo);
    put("dir", checkout);
    put("branch", branch);
    put("defaultBranch", defaultBranch);
    put("actions", actions);
    s.target = target;
    if (pm) {
      if (s.conventions?.packageManager) kept.push("conventions.packageManager");
      else {
        s.conventions = { ...s.conventions, packageManager: pm };
        recorded.push("conventions.packageManager");
      }
    }
    writeStateAtomic(dir, s);
  });
  if (failed) return end({ status: "failed", reason: failed });
  for (const key of new Set(recorded.map((k) => k.split(".")[0] as string)))
    emitEvent(dir, "state-set", { key, by: "repo-setup" });
  return end({
    status: "ready",
    repo,
    branch,
    defaultBranch,
    created,
    recorded,
    kept,
    asked,
    missing,
  });
}

/** `package-manager.md`, section 1: the lockfile decides; two of them are a person's call; none is not npm. */
const LOCKS: Array<[RegExp, string]> = [
  [/^bun\.lockb?$/, "bun"],
  [/^pnpm-lock\.yaml$/, "pnpm"],
  [/^yarn\.lock$/, "yarn"],
  [/^package-lock\.json$/, "npm"],
];
export async function packageManagerOf(
  t: Tools,
  branch: string,
): Promise<{ pm: string } | { two?: string; reason: string }> {
  const ref = `refs/remotes/origin/${branch}`;
  const ls = await t.git("ls-tree", "--name-only", ref);
  if (ls.exit !== 0) return { reason: `the files of ${branch} cannot be listed: ${said(ls)}` };
  const files = ls.out.split("\n").map((f) => f.trim());
  const by = [
    ...new Set(files.flatMap((f) => LOCKS.filter(([re]) => re.test(f)).map(([, pm]) => pm))),
  ];
  if (by.length === 1) return { pm: by[0] as string };
  if (by.length > 1) return { two: `lockfiles of ${by.join(" and ")}`, reason: "two lockfiles" };
  if (!files.includes("package.json")) return { reason: `${branch} has no package.json yet` };
  const pkg = await t.git("show", `${ref}:package.json`);
  const field = /"packageManager"\s*:\s*"(bun|pnpm|yarn|npm)@/.exec(pkg.out)?.[1];
  return field
    ? { pm: field }
    : { reason: `${branch} has no lockfile and no packageManager field` };
}
