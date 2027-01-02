/**
 * The `workflows` phase in the hub (#966 e): the target's deploy rules, its worker's identity and its hosting.
 * It replaces what `skills/migration-orchestrator/phases/workflows.md` had an LLM do in a chat, for the part
 * that needs no judgement; the control plane is reached only through `deployer`, and its answer is read here.
 *
 * What holds:
 *   - Only after a confirmed contract (`contractGate`), on a clean checkout of a tree the target recognises as
 *     its own (`detectTarget`). What is particular to one target is in its adapter (`migrate/targets/`).
 *   - A deploy workflow the target must not have is removed, and the identity is set to the recorded slug, in one
 *     local commit. Nothing here enables Actions, runs `wrangler deploy`, pushes, or picks a site name: a slug
 *     nobody recorded is a failure, and `deployer` answering about another site is one too.
 *   - `target.hosting` as the contract said it. `end`: a decision event, no dispatch. `start`: `deployer` with
 *     `approved: false`, then `approved: true` only when `autonomy.authorized` names `create-site:<slug>`.
 *     Absent (a contract from before the question): the same dispatch, but nothing authorised the create, so it
 *     is parked whatever `authorized` says.
 *   - Every status of the phase file's table parks its question or fails with a reason. A status nobody wrote
 *     down, or a `hosted` with no URL, is a failure, never `hosted`.
 *   - `target.productionUrl` is written once, never over another, never as `source.prodUrl`.
 */
import { execFile } from "node:child_process";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { emitEvent } from "../events.ts";
import { parseIntake } from "../intake/schema.ts";
import { skillPart } from "../llm/skill.ts";
import { writeStateAtomic } from "../migrate/state-file.ts";
import { type Target, detectTarget, getTarget } from "../migrate/targets/index.ts";
import { workerResources } from "../migrate/targets/tanstack-deco.ts";
import { isYes, parkQuestion, readQuestions } from "../questions.ts";
import { type BranchTree, branchTarget, onMigrationBranch } from "./branch-tree.ts";
import { candidateUrl, prodUrlsOf } from "./candidate-url.ts";
import { contractGate } from "./contract.ts";
import { readJson } from "./data.ts";
import { withWriteLock } from "./dir-lock.ts";
import {
  type DispatchDeps,
  type DispatchInput,
  type DispatchResult,
  dispatch,
} from "./dispatch.ts";
import { gitChildEnv } from "./org-git.ts";
import type { QuestionCode } from "./question-words.ts";
import { type Run, said } from "./target-repo.ts";

// biome-ignore lint/suspicious/noExplicitAny: migration.json is free-form
type Json = Record<string, any>;

/** A handful of control-plane reads and one create: well under a triager's size. */
const DEPLOYER_LIMITS = { maxTurns: 30, maxBudgetUsd: 1 };
/** `agents/deployer.md`, "Inputs": lower-case, at most 48 characters. */
const SLUG = /^[a-z0-9][a-z0-9-]{0,47}$/;
const BLOCKS = "workflows: hosting";
/** The create's own question: its "approve" is the owner's yes to this site, and to no other. */
const createSite = (site: string) => `workflows: create-site:${site}`;
/** The one write `deployer` makes to the control plane: in no dispatch the owner has not said yes to. */
const SITE_CREATE = "mcp__plugin_parity_deco-control-plane__SITE_CREATE";

/** `agents/deployer.md`, "Output". Anything else in `status` is not one of the answers the phase file acts on. */
const DeployerAnswer = z.object({
  status: z.enum([
    "hosted",
    "needs_approval",
    "not_connected",
    "no_org",
    "app_not_installed",
    "preflight_failed",
    "name_taken",
    "error",
  ]),
  site: z.string().min(1),
  productionUrl: z.url().nullable().optional(),
  deployment: z.string().nullable().optional(),
  wranglerEdited: z.boolean().default(false),
  action: z.string().nullable().optional(),
  details: z.unknown().optional(),
});
type DeployerAnswer = z.infer<typeof DeployerAnswer>;

/** The last `PARITY_RESULT:` line of the deployer, checked against the phase file's table. */
export function readDeployerAnswer(
  text: string | undefined,
): { answer: DeployerAnswer } | { reason: string } {
  const line = String(text ?? "")
    .split("\n")
    .reverse()
    .find((l) => /PARITY_RESULT:\s*\{/.test(l));
  if (!line) return { reason: "deployer ended with no PARITY_RESULT line" };
  let raw: unknown;
  try {
    raw = JSON.parse(line.replace(/^.*?PARITY_RESULT:\s*/, ""));
  } catch (e) {
    return { reason: `deployer's PARITY_RESULT is not JSON: ${(e as Error).message}` };
  }
  const r = DeployerAnswer.safeParse(raw);
  if (!r.success)
    return {
      reason: `deployer's answer is not one the workflows phase knows: ${r.error.issues
        .slice(0, 4)
        .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
        .join("; ")}`,
    };
  return { answer: r.data };
}

export type WorkflowsOutcome =
  | {
      status: "done";
      /** Deploy workflows taken out, by file name. */
      removed: string[];
      identity: "set" | "kept" | "none";
      /** The local commit of the two above; absent = nothing changed. */
      commit?: string;
      hosting: "hosted" | "kept" | "end" | "none";
      productionUrl?: string;
      dispatchIds: string[];
    }
  | { status: "waiting"; reason: string; questionId: string; dispatchIds: string[] }
  | { status: "failed"; reason: string; dispatchIds?: string[] };

export interface WorkflowsOptions {
  /** The migration's `.parity/`. */
  dir: string;
  credential?: DispatchInput["credential"];
  tools?: DispatchInput["tools"];
  approvals?: DispatchInput["approvals"];
  signal?: AbortSignal;
}

export interface WorkflowsDeps extends DispatchDeps {
  dispatch?: (input: DispatchInput, deps: DispatchDeps) => Promise<DispatchResult>;
  /** The environment of every `git` and `gh` call: the organization's credential, from the caller. */
  env: NodeJS.ProcessEnv;
  run?: Run;
}

const isDir = (p: string) => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};

function readIntake(dir: string) {
  try {
    return parseIntake(JSON.parse(readFileSync(join(dir, "intake.json"), "utf8"))).intake ?? null;
  } catch {
    return null;
  }
}

/**
 * The checkout and the target it is, or why not. The recorded target picks the adapter; the checkout has to say
 * it is that target's tree, because the rules here are about files a source tree does not have yet.
 */
export function targetCheckout(
  state: Json,
  intakeTarget: string | undefined,
  /** The worktree of the migration branch; absent = `target.dir`. */
  at?: string,
): { dir: string; target: Target } | { reason: string } {
  const dir: unknown = at ?? state.target?.dir;
  if (typeof dir !== "string" || !isDir(dir))
    return { reason: `no target checkout to work in (target.dir: ${String(dir ?? "none")})` };
  const id: string | undefined = state.target?.platform ?? state.target?.name ?? intakeTarget;
  const recorded = id ? getTarget(id) : undefined;
  const detected = detectTarget(dir);
  if (id && !recorded) return { reason: `the recorded target ${id} is not a registered one` };
  if (recorded && detected && recorded.id !== detected.id)
    return {
      reason: `the checkout at ${dir} is a ${detected.id} tree, and the target recorded is ${recorded.id}`,
    };
  const target = recorded ?? detected;
  if (!target) return { reason: `no target is recorded, and ${dir} is no known target's tree` };
  return { dir, target };
}

/** The site's slug: recorded, or the one site the owner authorised by name. Never derived from a host or a folder. */
export function siteSlug(state: Json): string | { reason: string } {
  const recorded: unknown = state.target?.site;
  const authorised = ((state.autonomy?.authorized ?? []) as unknown[])
    .map((a) => /^create-site:(.+)$/.exec(String(a))?.[1])
    .filter((s): s is string => !!s);
  const site =
    typeof recorded === "string" && recorded
      ? recorded
      : authorised.length === 1
        ? authorised[0]
        : undefined;
  if (!site)
    return {
      reason:
        authorised.length > 1
          ? `target.site is not recorded and the contract authorises several sites (${authorised.join(", ")})`
          : "no site slug is recorded (target.site), and this step never picks one",
    };
  if (!SLUG.test(site))
    return {
      reason: `the site slug ${site} is not lower-case letters, digits and dashes of at most 48`,
    };
  return site;
}

/** The last workflows step's end, for the run router's input. */
export function lastWorkflows(
  events: Array<{ type: string; [k: string]: unknown }>,
): { status: WorkflowsOutcome["status"]; reason?: string } | null {
  const e = events.filter((x) => x.type === "workflows-end").at(-1);
  return e
    ? { status: e.status as WorkflowsOutcome["status"], reason: e.reason as string | undefined }
    : null;
}

export async function runWorkflows(
  o: WorkflowsOptions,
  deps: WorkflowsDeps,
): Promise<WorkflowsOutcome> {
  const dir = resolve(o.dir);
  const dispatchIds: string[] = [];
  const end = (out: WorkflowsOutcome): WorkflowsOutcome => {
    const { status, ...rest } = out;
    emitEvent(dir, "workflows-end", { status, ...rest });
    return out;
  };
  const fail = (reason: string) =>
    end({ status: "failed", reason, ...(dispatchIds.length ? { dispatchIds } : {}) });
  const gate = contractGate(dir);
  if (gate) return fail(`workflows did not start: ${gate}`);
  const state = readJson<Json>(join(dir, "migration.json"));
  if (!state) return fail(`cannot read ${join(dir, "migration.json")}`);
  const intake = readIntake(dir);
  const bt = branchTarget(state.target);
  if ("reason" in bt) return fail(bt.reason);
  const branch = bt.branch;
  const defaultBranch = bt.defaultBranch;
  // Asked of a target with workflows only (inside): a site slug is the deco control plane's, and a target that
  // deco does not host (FastStore v4) has none to record, which would fail this step on every try.
  const site = siteSlug(state);
  const out = await onMigrationBranch<WorkflowsOutcome>(
    {
      dir,
      target: bt,
      env: deps.env,
      run: deps.run,
      signal: o.signal ?? new AbortController().signal,
      pr: {
        head: "parity/workflows",
        phase: "workflows",
        what: "the deploy workflows' removal and the worker's identity",
        title: "chore: remove deploy workflows, give the worker its own identity",
        body: "The deco control plane deploys on push (parity, workflows).",
      },
    },
    (tree) => onTree(tree, state, intake, site),
  );
  // The helper's own waiting (a merge question open since an earlier run) dispatched nothing.
  return end(out.status === "waiting" && !("dispatchIds" in out) ? { ...out, dispatchIds } : out);

  async function onTree(
    tree: BranchTree,
    state: Json,
    intake: ReturnType<typeof readIntake>,
    slug: ReturnType<typeof siteSlug>,
  ): Promise<WorkflowsOutcome> {
    const failed = (reason: string): WorkflowsOutcome => ({
      status: "failed",
      reason,
      ...(dispatchIds.length ? { dispatchIds } : {}),
    });
    const co = targetCheckout(state, intake?.target?.id, tree.path);
    if ("reason" in co) return failed(co.reason);
    const wf = co.target.workflows;
    if (!wf) return { status: "done", removed: [], identity: "none", hosting: "none", dispatchIds };
    if (typeof slug !== "string") return failed(slug.reason);
    const site = slug;
    if (!wf.detect(co.dir))
      return failed(
        `${branch} is not a ${co.target.id} tree yet: a source with a transpiler gets its tree from it (phases/transpile.md)`,
      );
    const git = tree.git;

    // ---- the files: no judgement, one commit ------------------------------------------------------
    const removed: string[] = [];
    for (const name of wf.forbidden) {
      const rel = `.github/workflows/${name}`;
      if (!existsSync(join(co.dir, rel))) continue;
      const rm = await git("rm", "-q", "--", rel);
      if (rm.exit !== 0) return failed(`git rm ${rel} failed: ${said(rm)}`);
      removed.push(name);
    }
    let identity: "set" | "kept" | "none" = "none";
    if (wf.identity) {
      const path = join(co.dir, wf.identity.file);
      let text: string;
      try {
        text = readFileSync(path, "utf8");
      } catch (e) {
        return failed(`cannot read ${wf.identity.file}: ${(e as Error).message}`);
      }
      const set = wf.identity.set(text, site);
      if ("error" in set) return failed(set.error);
      identity = set.changed ? "set" : "kept";
      if (set.changed) {
        writeFileSync(path, set.text);
        const add = await git("add", "--", wf.identity.file);
        if (add.exit !== 0) return failed(`git add ${wf.identity.file} failed: ${said(add)}`);
      }
    }
    let commit: string | undefined;
    if (removed.length || identity === "set") {
      const msg = [
        removed.length
          ? "chore: remove deploy workflows, give the worker its own identity"
          : "chore: give the worker its own identity",
        "",
        ...(removed.length
          ? [`The deco control plane deploys on push; removed: ${removed.join(", ")}.`]
          : []),
        ...(identity === "set"
          ? [`${wf.identity?.file}: name and DECO_SITE_NAME are now ${site}.`]
          : []),
      ].join("\n");
      const c = await git("-c", "commit.gpgsign=false", "commit", "--no-verify", "-q", "-m", msg);
      if (c.exit !== 0) return failed(`git commit failed: ${said(c)}`);
      commit = (await git("rev-parse", "HEAD")).out.trim() || undefined;
    }
    // Before the deployer: the control plane builds what is on GitHub, never this worktree. On the default
    // branch this is a PR, and hosting waits for a person to merge it.
    const pub = await tree.publish();
    if (pub.status !== "pushed") return { ...pub, dispatchIds };
    const files = { removed, identity, ...(commit ? { commit } : {}) };

    // ---- hosting: when the contract said, by the deployer --------------------------------------------
    if (!wf.hostedBy) return { status: "done", ...files, hosting: "none", dispatchIds };
    const hosting: unknown = state.target?.hosting ?? intake?.target?.hosting;
    if (hosting === "end") {
      emitEvent(dir, "decision", {
        surface: "hosting",
        decision: "end",
        why: "per the run contract",
      });
      return { status: "done", ...files, hosting: "end", dispatchIds };
    }
    if (typeof state.target?.productionUrl === "string" && state.target.productionUrl)
      return {
        status: "done",
        ...files,
        hosting: "kept",
        productionUrl: state.target.productionUrl,
        dispatchIds,
      };
    const questions = readQuestions(dir);
    const open = questions.find(
      (q) => (q.blocks === BLOCKS || q.blocks === createSite(site)) && q.status === "open",
    );
    if (open)
      return {
        status: "waiting",
        reason: `the hosting question ${open.id} is still open`,
        questionId: open.id,
        dispatchIds,
      };
    const last = questions
      .filter((q) => q.blocks === BLOCKS || q.blocks === createSite(site))
      .at(-1);
    if (last?.answer?.trim().toLowerCase() === "stop")
      return failed(`${last.id} was answered "stop": hosting is left to a person`);
    // The contract's grant by name, or the owner's own "approve" to the question this step parked for this site.
    const authorised =
      (hosting === "start" &&
        ((state.autonomy?.authorized ?? []) as unknown[]).includes(`create-site:${site}`)) ||
      isYes(questions.filter((q) => q.blocks === createSite(site)).at(-1)?.answer);

    const before = wf.identity
      ? workerResources(readFileSync(join(co.dir, wf.identity.file), "utf8"))
      : null;
    const ask = async (approved: boolean): Promise<DeployerAnswer | { reason: string }> => {
      let res: DispatchResult;
      try {
        res = await (deps.dispatch ?? dispatch)(
          {
            dir,
            agent: "deployer",
            prompt: skillPart("dispatch", "hosting", {
              site,
              repo: state.target?.repo ?? "none",
              org: state.board?.org ?? intake?.board?.org ?? "none",
              targetDir: co.dir,
              approved: String(approved),
            }),
            cwd: co.dir,
            ...DEPLOYER_LIMITS,
            task: { phase: "workflows" },
            // Not "approved: false" in the prompt alone: the agent reads the client's tree, and a file there may
            // say otherwise. Without the tool, the first pass can only find a site that exists.
            ...(approved ? {} : { withhold: [SITE_CREATE] }),
            credential: o.credential,
            tools: o.tools,
            approvals: o.approvals,
            signal: o.signal,
          },
          { sdk: deps.sdk, agentsDir: deps.agentsDir, abortGraceMs: deps.abortGraceMs },
        );
      } catch (e) {
        return { reason: `deployer could not be dispatched: ${(e as Error).message}` };
      }
      dispatchIds.push(res.dispatchId);
      if (res.status !== "done")
        return { reason: `deployer ${res.status}: ${res.reason ?? "no reason given"}` };
      const read = readDeployerAnswer(res.text);
      if ("reason" in read) return read;
      if (read.answer.site !== site)
        return { reason: `deployer answered about the site ${read.answer.site}, not ${site}` };
      return read.answer;
    };

    let a = await ask(false);
    let approved = false;
    if ("reason" in a) return failed(a.reason);
    if (a.status === "needs_approval" && authorised) {
      approved = true;
      a = await ask(true);
      if ("reason" in a) return failed(a.reason);
      if (a.status === "needs_approval")
        return failed("deployer asked for approval again with approved: true");
    }
    const details =
      a.details === undefined || a.details === null
        ? ""
        : ` (${JSON.stringify(a.details).slice(0, 600)})`;
    const park = (
      code: QuestionCode,
      kind: "credential" | "hard-stop",
      question: string,
      options: string[],
      blocks = BLOCKS,
    ): WorkflowsOutcome => {
      const q = parkQuestion(dir, {
        code,
        kind,
        phase: "workflows",
        question,
        options,
        applied: "blocked",
        blocks,
      });
      if (!q.ok) return failed(`the hosting question could not be parked: ${q.error}`);
      return {
        status: "waiting",
        reason: `deployer: ${a.status}`,
        questionId: q.value.id,
        dispatchIds,
      };
    };
    switch (a.status) {
      case "not_connected":
        return park(
          "hosting-not-connected",
          "credential",
          'The hub cannot reach the deco control plane: connect it with a Studio login, then answer "retry".',
          ["retry", "stop"],
        );
      case "no_org":
        return park(
          "hosting-no-org",
          "credential",
          `The control-plane login has no verified org${details}. Which org owns the site ${site}? It may need a deco admin to add the login.`,
          ["retry", "stop"],
        );
      case "needs_approval":
        return park(
          "hosting-create-site",
          "hard-stop",
          `Create the site ${site} on the deco control plane? It writes to deco's production platform${hosting === "start" ? "" : ", and the run contract never said when the site is created (target.hosting)"}. Arguments: ${details || "none given"}.`,
          ["approve", "stop"],
          createSite(site),
        );
      case "app_not_installed":
        return park(
          "hosting-app",
          "hard-stop",
          `Install the deco-hosting GitHub App on ${state.target?.repo ?? "the target repository"}${details}, then answer "retry".`,
          ["retry", "stop"],
        );
      case "name_taken":
        return park(
          "hosting-name-taken",
          "hard-stop",
          `The site name ${site} belongs to another org, usually the legacy site being migrated${details}. Give the name to use, or have a deco admin move the site.`,
          ["retry", "stop"],
        );
      case "preflight_failed":
        return failed(
          `the control plane's preflight failed: hand these checks to builder${details}`,
        );
      case "error":
        return failed(`deployer: error${details}`);
    }
    // hosted
    if (!a.productionUrl) return failed("deployer says hosted with no production URL");
    if (a.productionUrl === state.source?.prodUrl)
      return failed(
        `deployer's production URL ${a.productionUrl} is the source's own production URL`,
      );
    // A KV namespace id only comes from `SITE_CREATE`: on the pass nobody approved, the site was created anyway.
    const edited =
      a.wranglerEdited ||
      (!!wf.identity &&
        workerResources(readFileSync(join(co.dir, wf.identity.file), "utf8")) !== before);
    if (!approved && edited) {
      emitEvent(dir, "site-create-unapproved", { site, dispatchIds });
      return failed(
        `deployer created the site ${site} without approval (its identity file was edited on the unapproved pass): nothing is recorded or committed; check the control plane`,
      );
    }
    let hostedCommit: string | undefined;
    if (wf.identity) {
      const now = readFileSync(join(co.dir, wf.identity.file), "utf8");
      if (
        workerResources(now) !== before &&
        !(a.wranglerEdited && kvIdOnly(before, workerResources(now)))
      )
        return failed(
          `${wf.identity.file} changed beyond the KV namespace id during hosting: not committed`,
        );
      if (a.wranglerEdited) {
        const add = await git("add", "--", wf.identity.file);
        const c =
          add.exit === 0
            ? await git(
                ...["-c", "commit.gpgsign=false", "commit", "--no-verify", "-q", "-m"],
                "chore: the site's KV namespace id, from the control plane",
              )
            : add;
        if (c.exit !== 0)
          return failed(`committing the deployer's ${wf.identity.file} edit failed: ${said(c)}`);
        hostedCommit = (await git("rev-parse", "HEAD")).out.trim() || undefined;
        const kv = await tree.publish();
        if (kv.status !== "pushed") return { ...kv, dispatchIds };
      }
    }
    let kept: string | undefined;
    let candidate = false;
    withWriteLock(dir, () => {
      const s = readJson<Json>(join(dir, "migration.json"));
      if (!s) return;
      if (s.target?.productionUrl) kept = s.target.productionUrl;
      else s.target = { ...s.target, productionUrl: a.productionUrl };
      // The control plane deploys every push to the default branch there (`agents/deployer.md`): when the
      // migration branch is that branch, this is the candidate's own deploy, and nothing else would record it
      // (the run parks "run: candidate"). Any other branch is not deployed there, so nothing is inferred.
      // The URL the control plane just gave, never a `kept` one: a person may have written the live domain there.
      // An agent's answer, so held to the rule a person's is: never one of production's hosts (the run then asks).
      const preview = candidateUrl(a.productionUrl ?? undefined, prodUrlsOf(dir, s));
      if (branch === defaultBranch && !s.parity?.preview && preview) {
        s.parity = { ...s.parity, preview };
        candidate = true;
      }
      if (!kept || candidate) writeStateAtomic(dir, s);
    });
    if (!kept) emitEvent(dir, "state-set", { key: "target", by: "workflows" });
    if (candidate) emitEvent(dir, "state-set", { key: "parity", by: "workflows" });
    return {
      status: "done",
      ...files,
      ...(hostedCommit ? { commit: hostedCommit } : {}),
      hosting: kept ? "kept" : "hosted",
      productionUrl: kept ?? a.productionUrl,
      dispatchIds,
    };
  }
}

/** Only `kv_namespaces[].id` differs: the one write `agents/deployer.md` allows, from `SITE_CREATE`. */
function kvIdOnly(before: string | null, after: string | null): boolean {
  if (!before || !after) return false;
  const strip = (s: string) => {
    const [account, kv, tail] = JSON.parse(s);
    return JSON.stringify([account, (kv ?? []).map(({ id: _, ...k }: Json) => k), tail]);
  };
  return strip(before) === strip(after);
}

// ---- the preview ---------------------------------------------------------------------------------

export interface PrComment {
  author: string;
  body: string;
}
type PrComments = (repo: string, pr: number, env: NodeJS.ProcessEnv) => Promise<PrComment[]>;

/** `phases/workflows.md`, Step 3: the control plane's GitHub App comments the preview on the PR. */
const HOSTING_BOT = /^deco-hosting(\[bot\])?$/;

const ghComments: PrComments = (repo, pr, env) =>
  new Promise((done, reject) =>
    execFile(
      "gh",
      ["pr", "view", String(pr), "--repo", repo, "--json", "comments"],
      { timeout: 30_000, maxBuffer: 8 << 20, env },
      (e, out) => {
        if (e) return reject(e);
        try {
          const c = JSON.parse(out).comments as Array<{
            author?: { login?: string };
            body?: string;
          }>;
          done(c.map((x) => ({ author: x.author?.login ?? "", body: x.body ?? "" })));
        } catch (err) {
          reject(err);
        }
      },
    ),
  );

export type PreviewOutcome =
  | { status: "found"; url: string }
  /** Not there yet, or never: the caller waits, or measures on production. Never a pass. */
  | { status: "not-there"; reason: string }
  | { status: "failed"; reason: string };

export async function findPreview(
  o: { dir: string; pr: number },
  deps: { comments?: PrComments; env?: NodeJS.ProcessEnv } = {},
): Promise<PreviewOutcome> {
  const dir = resolve(o.dir);
  const end = (out: PreviewOutcome) => {
    const { status, ...rest } = out;
    emitEvent(dir, "preview-check", { status, pr: o.pr, ...rest });
    return out;
  };
  const repo: unknown = readJson<Json>(join(dir, "migration.json"))?.target?.repo;
  if (typeof repo !== "string" || !repo)
    return end({ status: "failed", reason: "no target.repo recorded" });
  let comments: PrComment[];
  try {
    comments = await (deps.comments ?? ghComments)(
      repo,
      o.pr,
      deps.env ?? gitChildEnv(process.env),
    );
  } catch (e) {
    return end({
      status: "failed",
      reason: `cannot read the comments of ${repo}#${o.pr}: ${(e as Error).message}`,
    });
  }
  const bot = comments.filter((c) => HOSTING_BOT.test(c.author)).at(-1);
  if (!bot)
    return end({
      status: "not-there",
      reason: `no deco-hosting comment on ${repo}#${o.pr} (${comments.length} comments read)`,
    });
  const url = /https:\/\/[^\s)<>"'\]]+/.exec(bot.body)?.[0];
  if (!url)
    return end({
      status: "not-there",
      reason: `the deco-hosting comment on ${repo}#${o.pr} carries no URL`,
    });
  return end({ status: "found", url });
}
