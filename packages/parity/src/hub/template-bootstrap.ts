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
 *     run waits for a person to merge it: nothing reviewed it, so the hub's own merge refuses it (`auto-merge.ts`).
 *   - What is specific to one target (which template, where its theme goes) is its adapter's
 *     (`migrate/targets/index.ts`, `bootstrap`). A target that declares none is a failure, never a skip.
 *   - The work happens in a worktree of the migration branch, removed at the end (`branch-tree.ts`), shared with
 *     the steps after it: the checkout's working tree is left alone.
 *   - Every `git` and `gh` call goes through `deps.run`, the template clone through `deps.clone`: the credential
 *     is the caller's, and tests make no network call. A template can be a private repository, so that credential
 *     has to read it too: asked before the copy, and a refusal names the access to grant.
 */
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { emitEvent } from "../events.ts";
import { writeStateAtomic } from "../migrate/state-file.ts";
import { getTarget, transpilerFor } from "../migrate/targets/index.ts";
import { vtexAccountOf } from "../migrate/vtex/public-commerce.ts";
import { codeIn, onMigrationBranch } from "./branch-tree.ts";
import { contractGate } from "./contract.ts";
import { readJson } from "./data.ts";
import { withWriteLock } from "./dir-lock.ts";
import { captureOut } from "./plan-step.ts";
import { type Run, packageManagerOf, said, tools } from "./target-repo.ts";
import { runProcess } from "./worker.ts";

// biome-ignore lint/suspicious/noExplicitAny: migration.json is free-form
type Json = Record<string, any>;

export type TemplateOutcome =
  | {
      status: "bootstrapped";
      template: string;
      commit: string;
      theme: string;
      /** The store's VTEX account set in the copy, or why not (`bootstrap.account` of the target). */
      account?: string;
    }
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
  // `repo-setup.md`: the pair's transpiler scaffolds the target from the source repository in `migrate-script`.
  // By the pair, as the run router orders the phases: `deco-fresh` to another target has none, and needs the copy.
  const found = transpilerFor(state.source?.kind, t.platform ?? t.name);
  if ("transpiler" in found)
    return end({
      status: "skipped",
      reason: `the source is ${state.source.kind}: ${found.transpiler.name} scaffolds the target in migrate-script`,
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
  const { gh, git } = tools(t.dir, { env: deps.env, run }, signal, { untrusted: true });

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
  const code = codeIn(ls.out);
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

  // ---- the template, readable by this run's credential ---------------------------------------------------
  // Its contents, not its name: a token can see a private repository and still not read it.
  const read = await gh("api", `repos/${template}/commits/HEAD`, "--jq", ".sha");
  if (read.exit !== 0)
    return end({
      status: "failed",
      reason:
        /HTTP 40[134]/.test(read.err) && !/rate limit/i.test(read.err)
          ? `the template ${template} is not readable with this run's GitHub credential: grant that credential (the organization's, or this machine's login without sign-in) read access to the contents of ${template} (${said(read)})`
          : `whether the template ${template} is readable cannot be told: ${said(read)}`,
    });

  // ---- copy, commit, publish, in a worktree of the migration branch (`branch-tree.ts`) ------------------
  const message = `chore: scaffold from ${template}, with the starter theme at ${themeAt}`;
  return end(
    await onMigrationBranch<TemplateOutcome>(
      {
        dir,
        target: { repo: t.repo, dir: t.dir, branch: t.branch, defaultBranch: t.defaultBranch },
        env: deps.env,
        run,
        signal,
        pr: {
          head: BOOTSTRAP_BRANCH,
          phase: "template-bootstrap",
          what: "the template copy",
          title: message,
          body: `Scaffolded by parity from ${template} (template-bootstrap).`,
        },
      },
      async (tree) => {
        const work = mkdtempSync(join(tmpdir(), "parity-template-"));
        const from = join(work, "template");
        try {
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
            return {
              status: "failed",
              reason: `the template ${template} could not be cloned: ${cloned}`,
            };
          cpSync(from, tree.path, {
            recursive: true,
            filter: (src) => !/[\\/]\.git$/.test(src),
          });
        } finally {
          rmSync(work, { recursive: true, force: true });
        }
        mkdirSync(dirname(join(tree.path, themeAt)), { recursive: true });
        // The FastStore template's `custom-theme.scss` is its entry: it loads the base tokens, the fonts and the
        // component overrides. The starter is a `.theme` of brand tokens only, so it goes after them and wins
        // where it says something, instead of taking every other token of the template away.
        const at = join(tree.path, themeAt);
        if (existsSync(at))
          writeFileSync(
            at,
            `${readFileSync(at, "utf8").trimEnd()}\n\n${readFileSync(theme, "utf8")}`,
          );
        else cpSync(theme, at);
        // The account the detection found, where the target reads it: a placeholder left there is said, not hidden.
        let account: string | undefined;
        if (target.bootstrap?.account) {
          const { file, set } = target.bootstrap.account;
          const found = vtexAccountOf(dir, state);
          const path = join(tree.path, file);
          if (!found)
            account = `no VTEX account was detected or recorded: ${file} keeps the template's`;
          else if (!existsSync(path))
            account = `${file} is not in the template: account ${found.account} not set`;
          else {
            const r = set(readFileSync(path, "utf8"), found.account);
            if ("error" in r) account = `${file}: ${r.error}; account ${found.account} not set`;
            else {
              writeFileSync(path, r.text);
              account = `account ${found.account} (from ${found.from}) in ${file}`;
            }
          }
        }
        const staged = await tree.git("add", "-A");
        const made =
          staged.exit === 0
            ? await tree.git(
                ...["-c", "commit.gpgsign=false", "commit", "--no-verify", "-q", "-m", message],
              )
            : staged;
        if (made.exit !== 0)
          return { status: "failed", reason: `the copy could not be committed: ${said(made)}` };
        const pub = await tree.publish();
        if (pub.status !== "pushed") return pub;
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
        const out: TemplateOutcome = {
          status: "bootstrapped",
          template,
          commit: pub.head,
          theme: themeAt,
        };
        if (account) out.account = account;
        return out;
      },
    ),
  );
}
