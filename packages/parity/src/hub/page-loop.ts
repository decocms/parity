/**
 * One page's loop, running (#905): triage → fix → gates → re-measure, until the router says stop.
 *
 * It decides nothing. It holds the page's lease, asks `route()`, carries the answer out, writes down what
 * happened, and asks again after EVERY start and every end: what may run beside a task is only known once
 * that task counts. Everything the next answer depends on is on disk, so a loop that was killed goes on
 * where its record stops.
 *
 * What the hub cannot do safely yet (a login, a checkout; a merge the contract or its checks do not allow,
 * `auto-merge.ts`) is asked of a person, who answers with the step's outcome. It is never skipped, and never read
 * as passed.
 *
 * Nothing starts this on its own: `parity loop page <path> --run` does.
 */
import { brief } from "../agent-runtime/redact.mjs";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { queueSync } from "../commands/queue.ts";
import { emitEvent } from "../events.ts";
import { NO_SHARED_LESSONS } from "../learned/shared-home.ts";
import { normPath } from "../migrate/coverage.ts";
import {
  CLAIM_RENEW_MS,
  CLAIM_TTL_MS,
  type MigrationPlan,
  claimRow,
  heartbeat,
  key,
  loadPlan,
  releaseRow,
  savePlan,
} from "../migrate/plan.ts";
import { type ParkInput, type Question, parkQuestion, readQuestions } from "../questions.ts";
import type { OrgCredential } from "../server/hub-accounts.ts";
import { PROGRESS_ENV, stepFile } from "../step-progress.ts";
import { openSteps } from "../steps/ledger.ts";
import { leadingWords } from "../timeline/registry.ts";
import { spanLine } from "../timeline/spans.ts";
import { agentToolsFor } from "./agent-tools.ts";
import { type Merger, type Verdict, hubMerge } from "./auto-merge.ts";
import {
  type Changed,
  type PackIo,
  cardPack,
  dropCardPacks,
  keepMeasurement,
} from "./card-pack.ts";
import { recordComponentShots, saidComponent } from "./component-shot.ts";
import { readEvents, readJson } from "./data.ts";
import { startOf, withWriteLock } from "./dir-lock.ts";
import { git } from "./dispatch-git.ts";
import { recordFeedbackSignals } from "./feedback-signals.ts";
import { gitChildEnv, inGitScope } from "./org-git.ts";
import { candidateCommit } from "./measure-now.ts";
import { componentsToMeasure, machineFull, measurePageComponents } from "./page-components.ts";
import {
  type Json,
  addCards,
  closeAgent,
  closeLost,
  closeNotThere,
  dropTriage,
  foundNothing,
  linkPr,
  resultOf,
  saveRoutes,
  sayLeftOut,
  setGates,
  setRound,
  startStep,
  stopStep,
} from "./page-loop-record.ts";
import {
  AGENT_LIMITS,
  DIGEST_TOLD,
  type StepContext,
  baseOnly,
  baselineArgs,
  branchFor,
  buyBrief,
  candidateOf,
  hasBaseline,
  heatmapBrief,
  issuesFile,
  measuredPages,
  planStep,
  prodOf,
  promptFor,
  rowOf,
  selfCheckOf,
  selfCheckOn,
  signalsOf,
  summaryArgs,
  verdictOfExit,
} from "./page-loop-steps.ts";
import { portingGit } from "./porting-git.ts";
import { ghCall } from "./pr-state.ts";
import {
  type PreviewAnswer,
  ensureBranchPreview,
  keyOfTask,
  localPreviewOff,
  previewWithRoom,
  reservePreview,
  stopPreview,
} from "./preview-run.ts";
import { queueOf } from "./queue-overlay.ts";
import { prNumbers } from "./queue.ts";
import { digestFor } from "./repo-digest.ts";
import { loadRouterInput } from "./router-input.ts";
import {
  type Decision,
  NOT_THERE,
  type RouterCard,
  type RouterRun,
  type RouterState,
  WRITERS,
  belongs,
  hasPr,
  idOf,
  route,
} from "./router.ts";
import { learnFromRecord, lendKnowing } from "./shared-findings.ts";
import { type Worker, type WorkerTask, lendTo, runProcess } from "./worker.ts";

/** What the loop asks GitHub. Every one throws when it cannot answer: "no PR" and "no reply" are not the same. */
export interface GitHub {
  /** Catch the queue up with what was merged or closed since. */
  sync(): Promise<unknown>;
  /** The open PR of a branch. */
  find(branch: string): Promise<number | null>;
  head(pr: number): Promise<{ branch: string; sha: string }>;
  /** Where that exact commit is deployed. An older deploy would judge other code. Null = nothing final yet. */
  preview(sha: string): Promise<{ url: string } | { failed: string; logUrl?: string } | null>;
  /** The files a PR changed from `base` to that exact commit (`card-pack.ts`). Absent: judges get no diff from the hub. */
  compare?(base: string, sha: string): Promise<Changed[]>;
}

export interface PageLoopDeps {
  worker: Worker;
  /** `parity <args>`, for the steps that read and write `.parity/`. */
  parity: (
    args: string[],
    signal: AbortSignal,
    o?: { timeoutMs?: number },
  ) => Promise<{ exit: number | null; out: string; err?: string }>;
  github: GitHub;
  /** The body a URL serves: the candidate's HTML a card's QA is pointed at. Absent: none is saved. */
  fetchPage?: (url: string) => Promise<string>;
  /** How the hub merges a PR the contract lets it merge (`auto-merge.ts`). Absent: a person is asked. */
  merger?: Merger;
  /** The picture of a fixer's component at its commit (`component-shot.ts`); injected by tests. */
  shots?: typeof recordComponentShots;
  /** The rest is injected by tests. */
  input?: typeof loadRouterInput;
  now?: () => number;
  pollMs?: number;
  renewMs?: number;
}

export interface PageLoopOutcome {
  /**
   * `stop`: the router's (`why`). `waiting`: a person has to answer. `paused`: a limit, a shutdown or a lost
   * lease; the next start goes on. `stuck`: it stopped making progress and asked. `failed`: it could not go on.
   */
  end: "stop" | "waiting" | "paused" | "stuck" | "failed";
  why?: string;
  reason: string;
  /** `paused` on the usage limit: when the account (or the pool's next account) is free again, when it was said. */
  resetAt?: string;
  /** The open questions it leaves. */
  questions: string[];
  /** What it carried out, in order. */
  decisions: string[];
  /** Worktrees that stayed, because their work is nowhere else. */
  kept: Array<{ path: string; why: string }>;
  /** Its decisions in the step ledger: `steps/<id>.jsonl`. */
  loopId: string;
  /** Feedback signals about parity it recorded at its end (`hub/feedback-signals.ts`). */
  feedback?: number;
}

/**
 * What the page loops of this process hold, by migration. Pages are worked side by side, and the log is late: it
 * learns of a dispatch once its worktree is made, and of a merge once it is over. Read from here, every loop counts
 * the others' agents and their merge from the tick they were decided in, and leaves the previews they read alone.
 */
interface Held {
  inFlight: Map<string, { run: RouterRun; ended: Promise<void> }>;
  /** The task previews the loop served or reserved: stopped at its end, whatever the end. */
  used: Set<string>;
  /** The preview each run in flight reads: no other run may take its place. */
  reads: Map<string, string>;
  /** Stops the measurement of its page's components that runs now, for an agent that waits for the room. */
  components?: AbortController;
}
const held = new Map<string, Set<Held>>();
/** The last gate baseline being taken, by migration: one file for every page, read and written back whole. */
const baselines = new Map<string, Promise<void>>();
/** The last page's components being measured, by migration: one browser for them at a time, over every loop. */
const audits = new Map<string, Promise<void>>();

/** A page takes far fewer. Past this, something repeats in a way the check below does not see. */
const MAX_DECISIONS = 400;
/** How long a deploy may take before a person is asked: 15 minutes at the default poll. */
export const PREVIEW_POLLS = 60;
/** The steps that read the migration branch's candidate (`candidateOf`): its preview is made fresh before them. */
const CAND_STEPS =
  /^(measure|file-findings|triager|card-reviewer|qa|deterministic|checkout-test)$/;
/** The steps that read the PR's own preview. */
const PREVIEW_STEPS = /^(gate|deterministic|qa|checkout-test)$/;
/** The writers that check their own work on a preview before handing it over (#1078 gap 6). */
const SELF_CHECKERS = new Set(["fixer"]);
/** The judges whose brief names the candidate's own page (`promptFor`). */
const OPENS_PAGE = new Set(["qa", "triager", "card-reviewer"]);
/** How often one read of GitHub is asked before its failure is the answer. */
const GH_TRIES = 3;
type Action = Extract<Decision, { do: "dispatch" | "run" }>;
type End = Pick<PageLoopOutcome, "end" | "why" | "reason" | "resetAt"> & {
  /** What it waits for: a question asked before this loop too, which the run cannot tell from its time. */
  questions?: string[];
};

const stepOf = (d: Action) => (d.do === "dispatch" ? d.agent : d.step);
export const nameOf = (d: Decision): string =>
  d.do === "dispatch" || d.do === "run"
    ? `${d.do} ${stepOf(d)} [${d.cards.join(",")}] r${d.round} #${d.attempt}`
    : d.do === "park"
      ? `park ${d.question.blocks}`
      : d.do === "wait"
        ? `wait ${d.for}`
        : `stop ${d.why}`;

/** On one line; undefined when it is not a summary, which an empty object is not either. */
function summaryIn(out: string): string | undefined {
  try {
    const s = JSON.parse(out);
    return typeof s.run === "string" ? JSON.stringify(s) : undefined;
  } catch {
    return undefined;
  }
}

export async function runPageLoop(
  o: { dir: string; page: string; signal?: AbortSignal },
  deps: PageLoopDeps,
): Promise<PageLoopOutcome> {
  const dir = resolve(o.dir);
  const now = deps.now ?? Date.now;
  const pollMs = deps.pollMs ?? 15_000;
  const loopId = `loop-${randomUUID()}`;
  // One name per loop, not per process: two loops of one hub must not take each other's lease for theirs.
  const worker = `${hostname()}/${loopId}`;
  const halt = new AbortController();
  const signal = o.signal ? AbortSignal.any([o.signal, halt.signal]) : halt.signal;
  const own: Held = { inFlight: new Map(), used: new Set(), reads: new Map() };
  const { inFlight, used, reads } = own;
  const loops = held.get(dir) ?? new Set<Held>();
  held.set(dir, loops);
  const readNow = () => [...loops].flatMap((l) => [...l.reads.values()]);
  const decisions: string[] = [];
  const repoDir = dirname(dir);
  let ending: End | null = null;
  const finish = (e: End) => {
    ending ??= e;
  };
  const nap = (ms: number) => delay(ms, undefined, { signal }).catch(() => {});

  // ---- the page's lease -----------------------------------------------------------------------------
  const onPlan = <T>(f: (plan: MigrationPlan) => T): T =>
    withWriteLock(dir, () => {
      const plan = loadPlan(dir);
      if (!plan) throw new Error(`no migration-plan.json in ${dir}`);
      const out = f(plan);
      savePlan(dir, plan);
      return out;
    });
  const holder = { host: hostname(), pid: process.pid, pst: startOf(process.pid) };
  async function claim(): Promise<string | null> {
    let said = "";
    for (;;) {
      if (signal.aborted) return null;
      const got = onPlan((p) => claimRow(p, o.page, worker, now(), holder));
      if (!got) throw new Error(`the plan has no page ${o.page}`);
      if (got !== "held") return got.token;
      // A wait nobody explains reads as a hung hub. Said once per holder: who, and when its lease runs out.
      const c = loadPlan(dir)?.pages.find((p) => normPath(p.path) === normPath(o.page))?.claim;
      const why = c
        ? c.host === hostname() && c.pid
          ? `${c.by} (pid ${c.pid}, alive on this machine) holds it`
          : `${c.by} holds it, free if it does not renew by ${new Date((Date.parse(c.heartbeatAt) || 0) + CLAIM_TTL_MS).toISOString()}`
        : "";
      if (why && why !== said) {
        said = why;
        console.error(`[page-loop] ${o.page}: waiting for the page's lease: ${why}`);
        emitEvent(dir, "claim-wait", { page: o.page, by: worker, holder: c?.by, reason: why });
      }
      await nap(pollMs);
    }
  }

  const token = await claim();
  if (!token)
    return {
      end: "paused",
      reason: "stopped while another worker held the page",
      questions: [],
      decisions,
      kept: [],
      loopId,
    };
  emitEvent(dir, "claim", { page: o.page, by: worker });
  /** Throws nothing: a plan that cannot be read now is read again at the next beat, well inside the lease. */
  const renew = () => {
    try {
      if (onPlan((p) => heartbeat(p, o.page, token, now())) === "ok") return;
      finish({ end: "paused", reason: "another worker took the page over" });
      halt.abort(new Error("the page's lease is lost"));
    } catch (e) {
      console.error(`[page-loop] ${o.page}: the lease was not renewed: ${(e as Error).message}`);
    }
  };
  const beat = setInterval(renew, deps.renewMs ?? CLAIM_RENEW_MS);
  const ledger = openSteps(dir, loopId);

  // ---- carrying a decision out ----------------------------------------------------------------------
  /** `ended`: a task of ours that is over, for its own last look at the record. */
  const load = (ended?: string) => {
    const input = (deps.input ?? loadRouterInput)(dir, o.page, {
      now: now(),
      worker,
      inFlight: [...loops]
        .flatMap((l) => [...l.inFlight.values()])
        .map((f) => f.run)
        .filter((r) => r.id !== ended),
    });
    if (deps.worker.elsewhere)
      input.results.elsewhere = (agent) => {
        const more = deps.worker.elsewhere?.(agent) ?? null;
        // A page the hub serves itself opens on the hub only (`joined-workers.ts`): its judges wait for the hub's room.
        return more &&
          OPENS_PAGE.has(agent) &&
          !localPreviewOff(readJson(join(dir, "migration.json")))
          ? { ...more, free: 0 }
          : more;
      };
    return input;
  };

  /** Ask a person to do the step. The answer comes back as the step's outcome. */
  const handOver = (d: Action, pr: number | undefined, why: string, sha?: string) => {
    const step = stepOf(d);
    const what = `${step}${pr ? ` of PR ${pr}` : ""}${d.cards.length ? ` (${d.cards.join(", ")})` : ""}`;
    ask({
      code: "page-hand-over",
      kind: "hard-stop",
      phase: "router",
      question: `Page ${d.page}, step ${what}: ${why}. Do it and answer "done", or "failed" if it did not pass.${step === "merge" ? " Merge only after its checks are green, and answer once the candidate serves the merged code." : ""}`,
      options: ["done", "failed"],
      applied: "blocked",
      blocks: `page ${d.page}: ${what}`,
      ...{ step, cards: d.cards, page: d.page, round: d.round, sha },
    });
  };
  const ask = (q: ParkInput) => {
    const r = parkQuestion(dir, q);
    if (!r.ok) throw new Error(`the question could not be written: ${r.error}`);
  };

  /** What a card's next agent is handed of what its earlier ones read and measured (`card-pack.ts`). */
  const packIo: PackIo = {
    compare: deps.github.compare?.bind(deps.github),
    fetchPage: deps.fetchPage,
    tracked: async () => {
      const r = await git(repoDir, ["ls-files", "-z"]);
      return r.ok ? r.out.split("\0").filter(Boolean) : [];
    },
  };
  const lend = (task: WorkerTask, signals: string[] = []) =>
    lendKnowing(dir, task, signals, (t) => lendTo(deps.worker, t, signal, deps.renewMs));
  /** Lessons are beside the page's work: what cannot be read or written now is looked at again by the next loop. */
  const learn = () => {
    try {
      const input = load();
      learnFromRecord(dir, input);
      dropCardPacks(dir, input.state.cards);
    } catch (e) {
      console.error(`[page-loop] ${o.page}: nothing was learned: ${(e as Error).message}`);
    }
  };

  /** The PR a writer opened, put on its cards. Without it the router would send the writer again. */
  async function link(state: RouterState): Promise<void> {
    const ran = state.runs.filter((r) => WRITERS.has(r.step) && r.outcome !== undefined);
    const seen = new Set<string>();
    for (const r of ran) {
      const cards = state.cards.filter(
        (c) => r.cards.includes(idOf(c)) && c.status !== "done" && !hasPr(c),
      );
      const branch = branchFor(cards);
      if (!cards.length || seen.has(branch)) continue;
      seen.add(branch);
      const pr = await deps.github.find(branch);
      if (pr) linkPr(dir, cards, pr);
    }
  }

  /**
   * The writer a refusal was sent to left the PR's head at the very commit that was refused: judging it again pays for
   * the same answer, so the router asks a person. The branch is read too: GitHub may name the old head for a moment
   * after a push. Unread, nothing is said, and the head is judged as before.
   */
  async function sayStood(
    d: Extract<Action, { do: "dispatch" }>,
    id: string,
    x: StepContext,
    said: Json,
  ): Promise<void> {
    const refusal = d.refs.find((r) => r.startsWith("dispatch:"))?.slice(9);
    const judged =
      x.events.find(
        (e) => (e.type === "step-start" || e.type === "judge-head") && e.id === refusal && e.sha,
      )?.sha ?? readQuestions(dir).find((q) => q.id === refusal)?.sha;
    if (!judged) return;
    try {
      if ((await deps.github.head(x.pr as number)).sha !== judged) return;
      const tip = x.branch && (await portingGit(repoDir).tip(x.branch).catch(() => null));
      if (tip && tip !== judged) return;
    } catch {
      return;
    }
    const why = [said.signal, said.blocked].find((w) => typeof w === "string" && w);
    emitEvent(dir, "no-change", {
      ...{ id, agent: d.agent, cards: d.cards, page: d.page, pr: x.pr, sha: judged },
      reason: why && brief(why, 300),
    });
  }

  async function agent(
    d: Extract<Action, { do: "dispatch" }>,
    id: string,
    x: StepContext,
  ): Promise<void> {
    const write = WRITERS.has(d.agent);
    const limits = AGENT_LIMITS[d.agent];
    const by = { id, agent: d.agent, cards: d.cards, page: d.page, round: d.round };
    if (!limits) return closeAgent(dir, by, "failed", `no limits are set for the agent ${d.agent}`);
    const issues = issuesFile(dir, d.page, d.round);
    if (d.agent === "triager") {
      setRound(dir, d.round);
      mkdirSync(dirname(issues), { recursive: true });
      if (d.facts.startsOver) dropTriage(issues);
    }
    let measured: string | undefined;
    if (d.agent === "triager" || d.agent === "card-reviewer") {
      const args = summaryArgs(dir, d.refs);
      const r = args && (await deps.parity(args, signal));
      if (signal.aborted) return;
      measured = r?.exit === 0 ? summaryIn(r.out) : undefined;
      // Without it an agent has only the screenshots, and what they do not show reads as "nothing to do".
      if (!measured) {
        const why = r
          ? `exit ${r.exit}: ${`${r.out}\n${r.err ?? ""}`.trim().slice(-300)}`
          : "no report";
        return closeAgent(dir, by, "failed", `the measurement could not be read (${why})`);
      }
    }
    // The commit its worktree starts from: the PR's head, else the base it branches from.
    const base: string | undefined = x.state.target?.branch;
    const at = DIGEST_TOLD.has(d.agent)
      ? (x.sha ??
        (base
          ? await portingGit(repoDir)
              .remote(base)
              .catch(() => null)
          : null))
      : undefined;
    const repo =
      at === undefined
        ? undefined
        : (await digestFor(dir, portingGit(repoDir), at, x.state.target?.platform)).line;
    const known = { ...x, measured, repo };
    // A help, never a condition: when it breaks, the agent starts as it did before it existed.
    const pack = await cardPack(d, known, packIo).catch((e) => {
      console.error(`[page-loop] ${d.page}: no card pack for ${id}: ${(e as Error).message}`);
      return "";
    });
    if (signal.aborted) return;
    // Where the fixer's branch was before it: a picture is taken only of a commit it made.
    const tip = (b: string) =>
      portingGit(repoDir)
        .tip(b)
        .catch(() => null);
    const shoots = write && SELF_CHECKERS.has(d.agent) && x.branch ? x.branch : null;
    const from = shoots ? await tip(shoots) : null;
    // The commit a judge was given: a merge stands only on verdicts about the head it merges (`auto-merge.ts`).
    if (!write && x.pr && x.sha)
      emitEvent(dir, "judge-head", { id, agent: d.agent, pr: x.pr, sha: x.sha });
    const component = x.cards.find((c) => c.component)?.component;
    const row = rowOf(x.plan, component);
    const turn = x.plan.pages.findIndex((p) => normPath(p.path) === normPath(d.page));
    const agentTools = SELF_CHECKERS.has(d.agent)
      ? agentToolsFor(dir, x.state, turn + (d.round ?? 0) + d.attempt, {
          // As the self check: without the task's own preview there is nothing of its own to measure.
          cand: x.previewKey && x.preview,
          prodUrl: prodOf(x),
          selector: row?.selector,
          pages: measuredPages(x, d.page, row).map((p) => p.path),
        })
      : undefined;
    const out = await lend(
      {
        id,
        isolation: d.isolation,
        branch: x.branch,
        write,
        job: {
          agent: d.agent,
          prompt: `${promptFor(d, known)}${pack}`,
          ...limits,
          task: {
            page: d.page,
            round: d.round,
            attempt: d.attempt,
            card: d.cards.join("+") || undefined,
            component,
          },
          ...(agentTools ? { agentTools } : {}),
        },
      },
      signalsOf(d, known),
    );
    if (d.agent === "triager" && out.status === "done") saveRoutes(issues, out.text);
    // Without it the router reads "ended with no PR", which is a failed attempt.
    if (write && !x.pr && out.status === "done" && foundNothing(resultOf(out.text)))
      emitEvent(dir, "no-change", { id, agent: d.agent, cards: d.cards, page: d.page });
    if (write && x.pr) await sayStood(d, id, x, resultOf(out.text));
    closeAgent(dir, by, out.status, out.reason);
    // Stored with the fix, beside its dispatch: what the author measured, never an approval (QA's is the only one).
    if (SELF_CHECKERS.has(d.agent))
      emitEvent(dir, "self-check", {
        ...{ id, agent: d.agent, cards: d.cards, page: d.page, round: d.round },
        component,
        ...selfCheckOf(resultOf(out.text), selfCheckOn(x.state)),
      });
    // Its picture, on its own preview, which stays up until the loop ends (`used`): a person sees what it made.
    if (shoots && !signal.aborted) {
      const at = await tip(shoots);
      used.add(keyOfTask(shoots));
      reads.set(id, keyOfTask(shoots));
      await (deps.shots ?? recordComponentShots)(
        dir,
        {
          ...{ id, agent: d.agent, component: component || d.page, attempt: d.attempt },
          ...{ branch: shoots, sha: at && at !== from ? at : null },
          said: saidComponent(resultOf(out.text)),
          prodSelector: row ? row.selector : null,
          pages: [d.page],
        },
        // A run whose previews are deployed elsewhere serves none here: the picture is of the commit's deploy.
        {
          repoDir,
          signal,
          ...(localPreviewOff(x.state) ? { ensure: (_, o) => deployed(o.sha, o.signal) } : {}),
        },
      );
    }
    // A person may have merged or closed its PR while it worked; read once at the start, the loop would judge
    // that PR's frozen head and ask for a merge that happened. Unread, the record stays as it was.
    if (write && x.pr)
      await deps.github.sync().catch((e) => {
        console.error(
          `[page-loop] ${d.page}: PR ${x.pr} was not read again: ${(e as Error).message}`,
        );
      });
    if (write) await link(load(id).state);
    // The router reads the tokens from the last `budget-usage`, and this is what writes it.
    if (x.state.budget?.tokens) await deps.parity(["budget", "--dir", dir, "--json"], signal);
    if (out.status === "parked")
      finish({
        ...{ end: "waiting", reason: out.reason ?? `${d.agent} waits for the owner` },
        // By name: a page worked beside this one parks its own meanwhile.
        questions: readQuestions(dir)
          .filter((q) => q.status === "open" && q.approval?.dispatchId === id)
          .map((q) => q.id),
      });
    else if (out.limit === "usage")
      finish({
        end: "paused",
        why: "usage-limit",
        reason: `${out.reason}${out.resetAt ? ` (until ${out.resetAt})` : ""}`,
        ...(out.resetAt ? { resetAt: out.resetAt } : {}),
      });
  }

  async function command(
    d: Extract<Action, { do: "run" }>,
    id: string,
    x: StepContext,
    state: RouterState,
  ): Promise<void> {
    const step = { id, step: d.step, page: d.page };
    if (d.step === "merge" && x.pr) return merge(d, id, x, state);
    if (d.step === NOT_THERE) {
      startStep(dir, { ...step, cards: d.cards, round: d.round });
      closeNotThere(dir, x.cards);
      return stopStep(dir, { ...step, outcome: "ok" });
    }
    const plan = planStep(d, x);
    const commit = d.step === "measure" ? candidateCommit(dir, candidateOf(x.state)) : undefined;
    if ("person" in plan) return handOver(d, x.pr, plan.person, x.sha);
    // The real clock, as in the report it is compared with.
    const since = Date.now();
    const ran = "parity" in plan ? "parity" : "argv" in plan ? "target" : undefined;
    startStep(dir, {
      ...{ ...step, cards: d.cards, round: d.round, sha: x.sha, command: ran },
      // By name, for `parity tools`: the step's own name (`deterministic`, `measure`) is not the command it runs.
      ...("parity" in plan ? { commands: plan.parity.map((a) => leadingWords(a).join(" ")) } : {}),
    });
    try {
      if ("inconclusive" in plan)
        return stopStep(dir, { ...step, outcome: "inconclusive", reason: plan.inconclusive });
      if (d.step === "route-check" && x.pr)
        setGates(dir, x.pr, (d.facts.steps as string[]) ?? [], state.runs, x.cards);
      let said: ReturnType<typeof verdictOfExit> = { outcome: "failed", reason: "nothing ran" };
      if ("argv" in plan) {
        const r = await lend({
          id,
          isolation: d.isolation,
          branch: x.branch,
          write: false,
          job: plan,
          sha: x.sha,
        });
        said =
          r.status === "done"
            ? r.exit === 0
              ? { outcome: "ok" }
              : { outcome: "changes", reason: r.output?.slice(-500) }
            : { outcome: r.status === "lost" ? "lost" : "failed", reason: r.reason };
      } else {
        let left: string | undefined;
        for (const [n, args] of plan.parity.entries()) {
          const r = await deps.parity(args, signal);
          said = verdictOfExit(r, plan.json);
          // What this head measured, for the card's QA and its next fixer: named to them, never measured again.
          if (x.sha && /^(gate|deterministic|checkout-test)$/.test(d.step) && r.out.trim())
            try {
              keepMeasurement(dir, d.cards, x.sha, { step: d.step, id, exit: r.exit, n }, r.out);
            } catch (e) {
              console.error(`[page-loop] ${d.page}: ${id} was not kept: ${(e as Error).message}`);
            }
          // The fixer this sends back starts from these findings, not from a new search.
          const on = args.includes("--selector") ? args[args.indexOf("--selector") + 1] : undefined;
          if (d.step === "deterministic" && said.outcome === "changes")
            said.reason = heatmapBrief(r.out, on) ?? said.reason;
          // Kept until the other components are read: a regression in one of them is still a refusal.
          if (plan.heldToProd && said.outcome === "ok") left ??= baseOnly(r.out, on);
          if (d.step === "checkout-test") said.reason = buyBrief(r.out) ?? said.reason;
          if (said.outcome !== "ok") break;
        }
        if (left && said.outcome === "ok") said = { outcome: "inconclusive", reason: left };
      }
      if (d.step === "measure") {
        // A page below its target also exits 1. What counts is whether there is a new reading of it.
        const reading = load().results.reading;
        if (!reading || reading.atMs < since) said = { ...said, outcome: "failed" };
        else said = { outcome: reading.score === null ? "inconclusive" : "ok" };
        if (said.outcome === "ok") {
          await baseline(x.state, true);
          measureComponents(x, commit);
        }
      }
      // Its event is what the router counts as filed; cards without one would skip the filing.
      const filed = readEvents(dir).some(
        (e) =>
          e.type === "findings-filed" &&
          Date.parse(e.ts) >= since &&
          (!e.file || e.file === issuesFile(dir, d.page, d.round)),
      );
      if (d.step === "file-findings" && said.outcome === "ok" && filed) {
        addCards(dir, issuesFile(dir, d.page, d.round), d.page, d.round);
        sayLeftOut(dir, issuesFile(dir, d.page, d.round), d.page, d.round);
      }
      stopStep(dir, {
        ...step,
        ...said,
        ...(signal.aborted ? { outcome: "aborted" as const } : {}),
      });
      // It could not tell, and trying again would see the same page: the person who did this step by hand does.
      if (d.step === "checkout-test" && !signal.aborted && !/^(ok|changes)$/.test(said.outcome))
        handOver(d, x.pr, `the hub could not judge it: ${said.reason || "no result"}`, x.sha);
    } catch (e) {
      stopStep(dir, {
        ...step,
        outcome: signal.aborted ? "aborted" : "failed",
        reason: (e as Error).message,
      });
    }
  }

  /**
   * The hub's own merge, where the contract allows it; a person otherwise, with the reason. The verdicts are this
   * PR's cards' last runs, each with the commit it judged: a step's start names it, a judge's `judge-head`.
   */
  async function merge(
    d: Extract<Action, { do: "run" }>,
    id: string,
    x: StepContext,
    state: RouterState,
  ): Promise<void> {
    const pr = x.pr as number;
    const events = readEvents(dir);
    // A step a person did by hand has no events: its question names the commit they were asked about.
    const asked = readQuestions(dir);
    const shaOf = (run: string) =>
      (events.find(
        (e) => (e.type === "step-start" || e.type === "judge-head") && e.id === run && e.sha,
      )?.sha as string | undefined) ?? asked.find((q) => q.id === run)?.sha;
    const verdicts: Verdict[] = state.runs
      .filter((r) => r.outcome !== undefined && r.cards.some((c) => d.cards.includes(c)))
      .sort((a, b) => a.startMs - b.startMs)
      .map((r) => ({ step: r.step, outcome: r.outcome as string, sha: shaOf(r.id), id: r.id }));
    const r = await hubMerge(
      {
        dir,
        state: x.state,
        pr,
        // `x.pr` is a PR of `target.repo` (`prNumbers`): that has to be the contract's repository.
        prRepo: x.state.target?.repo,
        verdicts,
        extra: [
          ...((d.facts.steps as string[] | undefined) ?? []).filter(
            (s) => s !== "qa" && s !== "deterministic",
          ),
          "route-check",
        ],
        what: `page ${d.page}: ${d.cards.join(", ")}`,
        signal,
      },
      deps.merger,
    );
    if (r.status === "stopped") return;
    if (r.status === "refused" && r.conflict) {
      const reason = `${r.reason}, which moved meanwhile. Merge origin/${x.state.target?.branch ?? "<the base branch>"} into the PR's branch, keep both sides' work, and push`;
      startStep(dir, {
        ...{ id, step: "merge", cards: d.cards, page: d.page, round: d.round, sha: x.sha },
      });
      return stopStep(dir, { id, step: "merge", page: d.page, outcome: "changes", reason });
    }
    if (r.status !== "merged") return handOver(d, pr, r.reason);
    startStep(dir, { id, step: "merge", cards: d.cards, page: d.page, round: d.round, sha: r.sha });
    stopStep(dir, { id, step: "merge", page: d.page, outcome: "ok" });
    // The queue learns of the merge from GitHub, as it would of a person's.
    await deps.github.sync().catch((e) => {
      console.error(`[page-loop] ${d.page}: PR ${pr} was not read again: ${(e as Error).message}`);
    });
  }

  /** The deploy of `sha`, as the gates wait for it: a commit pushed a moment ago is still being deployed. */
  async function deployed(sha: string, within = signal): Promise<PreviewAnswer> {
    for (let i = 0; i < PREVIEW_POLLS && !within.aborted; i++) {
      if (i) await delay(pollMs, undefined, { signal: within }).catch(() => {});
      const p = await deps.github.preview(sha).catch(() => null);
      if (p && "url" in p) return { url: p.url, sha, log: "", reused: true };
      if (p && "failed" in p) return { failed: p.failed, log: p.logUrl ?? "" };
    }
    return { refused: `no deploy of ${sha.slice(0, 8)} is known` };
  }

  /**
   * What the gate compares with, recorded by the hub: no person runs `--update-baseline` here. Taken once before the
   * page's first change, and again with each measurement, which is the page after what merged. One at a time, over
   * every loop of the migration.
   */
  let taking: Promise<void> | undefined;
  function baseline(raw: Json, again = false): Promise<void> {
    const cand = candidateOf(raw);
    if (!cand || (!again && hasBaseline(dir, normPath(o.page)))) return Promise.resolve();
    taking ??= (baselines.get(dir) ?? Promise.resolve())
      .then(async () => {
        if (signal.aborted) return;
        if (!localPreviewOff(raw)) await ensureBranchPreview(dir, { repoDir, signal });
        const r = await deps.parity(baselineArgs(dir, normPath(o.page), cand), signal);
        if (r.exit !== 0 && !signal.aborted)
          console.error(
            `[page-loop] ${o.page}: no gate baseline (exit ${r.exit}): ${r.out.trim().slice(-300)}`,
          );
      })
      // A help: without it the gate says it has nothing to compare with, and no step fails for that here.
      .catch((e) => console.error(`[page-loop] ${o.page}: no gate baseline: ${e.message}`))
      .finally(() => {
        taking = undefined;
      });
    baselines.set(dir, taking);
    return taking;
  }

  /**
   * The components of the page just measured, beside whatever comes next: nothing waits for them but the loop's own end.
   * What is owed is read when its turn comes, so two pages that share a header measure it once.
   */
  const closing = new AbortController();
  let components: Promise<void> = Promise.resolve();
  function measureComponents(x: StepContext, commit: string | undefined): void {
    const [prod, cand] = [prodOf(x), candidateOf(x.state)];
    if (!prod || !cand) return;
    components = (audits.get(dir) ?? Promise.resolve())
      .then(async () => {
        const stop = new AbortController();
        own.components = stop;
        const { state, results } = load();
        await measurePageComponents(
          dir,
          {
            ...{ page: o.page, prod, cand, commit, capacity: results.capacity },
            asked: componentsToMeasure(state, o.page),
            signal: AbortSignal.any([signal, closing.signal, stop.signal]),
          },
          deps.parity,
        );
      })
      .catch((e) => console.error(`[page-loop] ${o.page}: components not measured: ${e.message}`))
      .finally(() => {
        own.components = undefined;
      });
    audits.set(dir, components);
  }

  async function carry(d: Action, id: string, state: RouterState): Promise<void> {
    const raw = readJson<Json>(join(dir, "migration.json")) ?? {};
    const cards = state.cards.filter((c) => d.cards.includes(idOf(c)));
    const lead = cards[0];
    const pr = lead && hasPr(lead) ? prNumbers(lead.pr, raw.target?.repo).at(-1) : undefined;
    const step = stepOf(d);
    let head: { branch: string; sha: string } | undefined;
    let preview: Awaited<ReturnType<GitHub["preview"]>> = null;
    // Null = the hub serves this run's previews itself (`preview-run.ts`): nothing deploys the target.
    const hosted = localPreviewOff(raw);
    let previewWhy: string | undefined;
    let previewKey: string | undefined;
    try {
      if (pr) head = await deps.github.head(pr);
      // The candidate pages are measured on, at the migration branch's head: refreshed after a merge, else kept.
      if (!hosted && CAND_STEPS.test(step)) {
        const b = await ensureBranchPreview(dir, { repoDir, signal });
        if (!("url" in b) && !("refused" in b && b.refused === "a preview URL is recorded"))
          console.error(
            `[page-loop] ${d.page}: no preview of the migration branch: ${"failed" in b ? b.failed : b.refused}`,
          );
      }
      if (WRITERS.has(step) || step === "gate") await baseline(raw);
      if (head && PREVIEW_STEPS.test(step) && !hosted) {
        // The task's own preview at the PR's head: the one its author measured on, when the head did not move.
        previewKey = keyOfTask(head.branch);
        used.add(previewKey);
        reads.set(id, previewKey);
        const o = { key: previewKey, kind: "task", branch: head.branch, sha: head.sha } as const;
        const got = await previewWithRoom(
          dir,
          { ...o, repoDir, signal },
          {
            // Any loop's: a preview another page does not read now would hold the room until that page ends.
            idle: () => {
              const busy = readNow();
              return [...loops].flatMap((l) => [...l.used]).filter((k) => !busy.includes(k));
            },
            wait: () => nap(pollMs),
            // The room is shared by the pages worked now, so the wait for it is as much longer.
            tries: PREVIEW_POLLS * loops.size,
          },
        );
        if ("url" in got) preview = { url: got.url };
        else if ("failed" in got) preview = { failed: got.failed, logUrl: got.log };
        else previewWhy = `the hub serves no preview of ${head.sha.slice(0, 8)}: ${got.refused}`;
      } else if (head && PREVIEW_STEPS.test(step)) {
        // The deploy of a commit pushed a moment ago is still being made.
        const t0 = performance.now();
        for (let i = 0; !preview && i < PREVIEW_POLLS && !signal.aborted; i++) {
          if (i) await nap(pollMs);
          preview = await deps.github.preview(head.sha);
        }
        const waited = performance.now() - t0;
        // Only a wait that polled again is one: the first answer is the read, not waiting for a deploy.
        if (waited >= pollMs)
          spanLine(dir, "wait:deploy", waited, {
            page: d.page,
            card: d.cards.join("+") || undefined,
            name: step,
            sha: head.sha,
            result: preview ? "ok" : "none",
          });
      }
      // A writer measures what it changed on the preview of its own branch: reserved here, built by its own
      // `parity preview up` after each commit, and the same URL the gates of that commit read afterwards.
      const branch = head?.branch ?? (WRITERS.has(step) ? branchFor(cards) : null);
      if (
        !hosted &&
        d.do === "dispatch" &&
        SELF_CHECKERS.has(d.agent) &&
        branch &&
        selfCheckOn(raw)
      ) {
        previewKey = keyOfTask(branch);
        used.add(previewKey);
        reads.set(id, previewKey);
        const r = await reservePreview(dir, { key: previewKey, kind: "task", branch });
        if (!preview) preview = { url: r.url };
      }
      // Stopped while waiting: nobody has said there is no deploy, so there is nothing to ask.
      if (signal.aborted) return;
    } catch (e) {
      // GitHub did not say what there is to judge: an attempt that failed, and the router bounds those.
      const reason = `PR ${pr} could not be read: ${(e as Error).message}`;
      if (d.do === "dispatch")
        return closeAgent(
          dir,
          { id, agent: d.agent, cards: d.cards, page: d.page, round: d.round },
          "failed",
          reason,
        );
      startStep(dir, { id, step, cards: d.cards, page: d.page, round: d.round });
      return stopStep(dir, { id, step, page: d.page, outcome: "failed", reason });
    }
    if (preview && "failed" in preview) {
      // A PR that does not deploy did not pass, whichever step was waiting for it: its writer gets the log.
      startStep(dir, { id, step, cards: d.cards, page: d.page, round: d.round });
      const { failed: reason, logUrl } = preview;
      return stopStep(dir, { id, step, page: d.page, outcome: "changes", reason, logUrl });
    }
    const x: StepContext = {
      dir,
      state: raw,
      plan: state.plan,
      page: d.page,
      cards,
      rows: (queueOf(dir, raw) as Json[]).filter((r) =>
        d.cards.includes(String(r?.id ?? r?.title)),
      ),
      events: readEvents(dir),
      branch: head?.branch ?? (WRITERS.has(step) ? branchFor(cards) : null),
      pr,
      sha: head?.sha,
      preview: preview?.url ?? null,
      previewKey,
      previewWhy,
    };
    // With no PR, QA judges the candidate itself.
    if (step === "qa" && !preview && (pr || !candidateOf(raw)))
      return handOver(
        d,
        pr,
        previewWhy ??
          (pr
            ? `no deploy of the current head of PR ${pr} is known`
            : "no address of the candidate is known"),
        head?.sha,
      );
    if (step === "cms-writer" && !raw.cms?.branchId)
      return handOver(
        d,
        pr,
        "no CMS branch is recorded, and the hub does not write to the live one",
      );
    return d.do === "dispatch" ? agent(d, id, x) : command(d, id, x, state);
  }

  function start(d: Action, state: RouterState): void {
    const id = `${d.do === "dispatch" ? "d" : "c"}-${randomUUID()}`;
    const run: RouterRun = {
      id,
      step: stepOf(d),
      cards: d.cards,
      page: d.page,
      round: d.round,
      startMs: now(),
    };
    const ended = carry(d, id, state)
      .catch((e) => finish({ end: "failed", reason: `${stepOf(d)}: ${(e as Error).message}` }))
      .finally(() => {
        inFlight.delete(id);
        reads.delete(id);
      });
    inFlight.set(id, { run, ended });
  }

  // ---- the loop -------------------------------------------------------------------------------------
  /**
   * The same decision on the same record would be carried out for ever: its last ending was written in a way
   * the router does not read. Its own runs are left out, because they are what did not count, and so is the
   * work on other pages: the hub's log moves all the time, and would make every repetition look new.
   */
  const asked = new Set<string>();
  const repeats = (d: Action, s: ReturnType<typeof load>): boolean => {
    const own = (r: RouterRun) => r.step === stepOf(d) && r.cards.join() === d.cards.join();
    const path = normPath(o.page);
    const row = s.state.plan.pages.find((p) => normPath(p.path) === path);
    // The decision's cards too: a PR can carry another page's.
    const cards = s.state.cards.filter(
      (c) => (row && belongs(c, row)) || d.cards.includes(idOf(c)),
    );
    const ids = new Set(cards.map(idOf));
    const here = (x: { page?: string; cards?: string[] }) =>
      (x.page !== undefined && normPath(x.page) === path) || !!x.cards?.some((c) => ids.has(c));
    /** `card C-1`, `page /: measurement`: what a question with no fields of its own is about. */
    const names = (q: Question) =>
      (q.blocks ?? "").split(/[\s,;]+/).some((w) => ids.has(w) || w.replace(/:$/, "") === path);
    const k = JSON.stringify([
      nameOf(d),
      d.refs,
      // A merge on another page is news to one decision, the measurement, and this is where that one says so.
      d.facts.changedAt,
      cards.map((c) => [idOf(c), c.status, c.pr, c.mergedAtMs, c.recorded]),
      s.state.questions.filter((q) => here(q) || names(q)).map((q) => [q.id, q.status]),
      s.state.runs.filter((r) => here(r) && !own(r)).map((r) => [r.id, r.outcome]),
      s.results.reading,
    ]);
    if (asked.has(k)) return true;
    asked.add(k);
    return false;
  };
  const stuckOn = `page ${o.page}: loop`;

  try {
    loops.add(own);
    emitEvent(dir, "page-loop-start", { page: o.page, id: loopId, by: worker });
    closeLost(dir, o.page);
    const old = readQuestions(dir)
      .filter((q) => q.blocks === stuckOn)
      .at(-1);
    if (old?.status === "open")
      finish({ end: "waiting", reason: `${old.id} is open: ${old.question}` });
    // As in the router: only a "retry" goes on. An answer cannot be changed, so the way back is a new question.
    else if (old && old.answer?.trim().toLowerCase() !== "retry") {
      const reason = `${old.id} was answered "${old.answer}"`;
      ask({
        ...{
          code: "page-loop-restarted",
          kind: "hard-stop",
          phase: "router",
          options: ["retry", "stop"],
        },
        ...{ applied: "blocked", blocks: stuckOn, page: o.page },
        question: `The loop of page ${o.page} was started again, and it stays stopped because ${reason}. Go on with it?`,
      });
      finish({ end: "stop", why: "owner", reason });
    } else {
      await deps.github.sync();
      await link(load().state);
      // Before anything is given: a merge or a reversal since the last loop changes what still stands.
      learn();
    }
    let last = "";
    while (!ending && !signal.aborted) {
      // Before every start and not only on the timer: after the machine slept, the page may be another's.
      renew();
      if (signal.aborted) break;
      const input = load();
      const d = route(input.state, input.results);
      const line = JSON.stringify([nameOf(d), d.reason]);
      // A wait is asked again at every poll; the ledger needs it once.
      if (d.do !== "wait" || line !== last)
        ledger.record({ type: "router-decision", decision: d, reason: d.reason, state: d.facts });
      last = line;
      if (d.do === "stop") finish({ end: "stop", why: d.why, reason: d.reason });
      else if (d.do === "wait") {
        if (d.for === "capacity" && machineFull(input.results.capacity))
          for (const l of loops) l.components?.abort(new Error("an agent needs the room"));
        const ours = [...inFlight.values()].map((f) => f.ended);
        if (!ours.length && d.for === "answer")
          finish({ end: "waiting", why: d.for, reason: d.reason, questions: d.on });
        // Someone else's work, or the machine, frees up without telling us: look again after a while.
        else await Promise.race([...ours, nap(pollMs)]);
      } else {
        decisions.push(nameOf(d));
        const stuck = (d.do !== "park" && repeats(d, input)) || decisions.length > MAX_DECISIONS;
        if (stuck) {
          const why = `"${nameOf(d)}" was decided again although nothing it depends on changed`;
          ask({
            ...{
              code: "page-loop-stuck",
              kind: "hard-stop",
              phase: "router",
              options: ["retry", "stop"],
              applied: "blocked",
            },
            ...{ blocks: stuckOn, page: o.page },
            question: `The loop of page ${o.page} makes no progress: ${why}. Look at ${loopId} in the step ledger, then start it again?`,
          });
          finish({ end: "stuck", reason: why });
        } else if (d.do === "park") ask(d.question);
        else start(d, input.state);
      }
    }
  } catch (e) {
    finish({ end: "failed", reason: (e as Error).message });
  }
  const aborted = () => String((signal.reason as Error)?.message ?? signal.reason);
  let end: End = { end: "failed", reason: "" };
  let kept: PageLoopOutcome["kept"] = [];
  let feedback = 0;
  try {
    // Nothing new starts; what runs ends by itself, or by the signal, and is written down either way.
    while (inFlight.size) await Promise.all([...inFlight.values()].map((f) => f.ended));
    // A page that ended by itself gives its components their time; one paused or broken stops them too.
    if (ending && !/^(stop|waiting)$/.test((ending as End).end))
      closing.abort(new Error((ending as End).reason));
    await components;
    kept = await deps.worker
      .close()
      .catch((e) => [{ path: "worktrees", why: (e as Error).message }]);
  } finally {
    end = ending ?? { end: "paused", why: "stopped", reason: aborted() };
    clearInterval(beat);
    // The task ended or parked: its preview goes. The branch's stays for the next page.
    // One that another page's run reads now (a card both carry) is left to that loop, which has it in its own.
    loops.delete(own);
    for (const key of used)
      if (!readNow().includes(key)) await stopPreview(dir, key).catch(() => false);
    learn();
    feedback = recordFeedbackSignals(dir);
    emitEvent(dir, "page-loop-end", {
      page: o.page,
      id: loopId,
      ...end,
      kept: kept.length ? kept : undefined,
      feedback: feedback || undefined,
    });
    try {
      if (onPlan((p) => releaseRow(p, o.page, token)) === "ok")
        emitEvent(dir, "claim-released", { page: o.page });
    } catch (e) {
      console.error(`[page-loop] ${o.page}: the lease runs out by itself: ${(e as Error).message}`);
    }
    await ledger.close();
  }
  const questions = readQuestions(dir)
    .filter((q) => q.status === "open")
    .map((q) => q.id);
  return { ...end, questions, decisions, kept, loopId, feedback };
}

// ---- the real ones ----------------------------------------------------------------------------------

export function github(dir: string, repoDir: string, repo?: string, retryMs = 2_000): GitHub {
  const at = repo ? ["--repo", repo] : [];
  // biome-ignore lint/suspicious/noExplicitAny: what gh prints, by command
  type Reply = any;
  /** Only reads go through here, so asking again is safe. The last failure is thrown: it is never "none". */
  const json = async (args: string[], tries = GH_TRIES): Promise<Reply> => {
    try {
      return JSON.parse(await ghCall(args, repoDir, 30_000));
    } catch (e) {
      if (tries <= 1) throw e;
      await delay(retryMs);
      return json(args, tries - 1);
    }
  };
  const api = `repos/${repo ?? "{owner}/{repo}"}/deployments`;
  return {
    sync: () => queueSync(dir),
    find: async (branch) =>
      (
        await json(["pr", "list", ...at, "--head", branch, "--state", "open", "--json", "number"])
      )[0]?.number ?? null,
    head: async (pr) => {
      const r = await json(["pr", "view", String(pr), ...at, "--json", "headRefName,headRefOid"]);
      if (!r.headRefName || !r.headRefOid) throw new Error(`gh did not name the head of PR ${pr}`);
      return { branch: r.headRefName, sha: r.headRefOid };
    },
    compare: async (base, sha) =>
      // Three dots: from where the PR left `base`, so what `base` gained since is not read as the PR's.
      (await json([
        "api",
        `repos/${repo ?? "{owner}/{repo}"}/compare/${base}...${sha}`,
        "--jq",
        ".files",
      ])) ?? [],
    preview: async (sha) => {
      let failed: { failed: string; logUrl?: string } | null = null;
      let pending = false;
      for (const d of (await json(["api", `${api}?sha=${sha}`])).slice(0, 5)) {
        const s = (await json(["api", `${api}/${d.id}/statuses`]))[0];
        if (s?.state === "success" && /^https?:\/\//.test(s.environment_url ?? ""))
          return { url: s.environment_url };
        if (/^(failure|error)$/.test(s?.state))
          failed ??= {
            failed: `the deploy of ${sha.slice(0, 8)} ended in ${s.state}${s.description ? `: ${s.description}` : ""}`,
            logUrl: s.log_url || s.target_url || undefined,
          };
        else if (!/^(success|inactive)$/.test(s?.state)) pending = true;
      }
      // One commit can have several deploys: while one is still being made, a failed one is not the answer.
      return pending ? null : failed;
    },
  };
}

/** This same CLI, as its own process: a step that crashes or hangs must not take the loop with it. */
/** Minutes a `parity run` of so many pages may take: a page took about 1.5 on a real store of 42 templates. */
export const runMinutes = (pages: number) => 30 + 3 * pages;
/**
 * A `parity run` follows the pages it is asked for, on both clocks that can stop it: its own (`--timeout`, 30 minutes
 * by default) and this process's (`runProcess`, 30 as well). With only the first one raised, a recording of 42 pages
 * was killed at 30 minutes on each try, with everything captured. Ours is the longer one: `run` then ends by itself
 * and says so.
 */
export function runLimits(args: string[]): { args: string[]; timeoutMs?: number } {
  if (args[0] !== "run") return { args };
  const after = (flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
  const pages = after("--pages")?.split(",").length ?? 0;
  const own = Number(after("--timeout"));
  const minutes = own > 0 ? own : runMinutes(pages);
  return {
    args: own > 0 ? args : [...args, "--timeout", String(minutes)],
    timeoutMs: (minutes + 5) * 60_000,
  };
}

export const parityProcess =
  (dir: string, credential?: () => OrgCredential): PageLoopDeps["parity"] =>
  async (asked, signal, o) => {
    const { args, timeoutMs = o?.timeoutMs } = runLimits(asked);
    const own = credential?.();
    if (own && "error" in own) return { exit: null, out: "", err: own.error };
    let env: NodeJS.ProcessEnv;
    try {
      // Its `gh` and `git` too: a signed-in organization's, never the machine's logins (org-git.ts).
      env = gitChildEnv({
        ...process.env,
        ...own?.env,
        ...(inGitScope() ? { [NO_SHARED_LESSONS]: "1" } : {}),
        [PROGRESS_ENV]: stepFile(),
      });
    } catch (e) {
      return { exit: null, out: "", err: (e as Error).message };
    }
    // From the target's root, where `parity run` leaves its reports and the hub looks for them.
    return runProcess(
      [process.execPath, ...process.execArgv, resolve(process.argv[1] ?? ""), ...args],
      {
        cwd: dirname(resolve(dir)),
        // Parity's own code, not the target's: it reads the hub's login, the test accounts and the browsers.
        // Its model calls are on the organization's credential too, when there is one.
        env,
        signal,
        ...(timeoutMs ? { timeoutMs } : {}),
      },
    );
  };
