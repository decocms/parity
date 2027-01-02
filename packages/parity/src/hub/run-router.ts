/**
 * The next step of a whole migration (#965), as a function of what is recorded. It replaces the phase
 * router of `skills/migration-orchestrator/SKILL.md` ("Phase machine") and the page order of
 * `phases/pages.md`, which an LLM followed in a chat session.
 *
 * Same contract as `router.ts`, one level up: pure (no I/O, no clock but `state.now`, no model), one call
 * returns ONE decision, and the caller carries it out, writes it down and asks again. One page is closed at a
 * time, by the page loop and its own router; this one only says which page, and what comes around the pages.
 *
 * A phase the hub has no code for yet is asked of a person, who does it and answers with the phase the run
 * goes to next. It is never skipped and never read as passed: the run waits on that answer. A phase gets code
 * by getting a line in `BY_CODE` (or `BY_STEPS`, for a phase made of steps), and losing its row in `BY_HAND`.
 */
import { normPath } from "../migrate/coverage.ts";
import {
  type GroupGap,
  type GroupScores,
  belowTarget,
  gapsText,
  measuredBelow,
} from "../migrate/milestones.ts";
import { type MigrationPlan, type PageStatus, type PlanPage, isExpired } from "../migrate/plan.ts";
import { transpilerFor } from "../migrate/targets/index.ts";
import type { ParkInput, Question } from "../questions.ts";
import { type RoutesResolution, inScope } from "../scope/routes.ts";
import { candidateUrl } from "./candidate-url.ts";
import { SUPERVISED } from "./contract.ts";
import { devServer, heldBlocks } from "./go-live-sources.ts";
import type { nextAfterGoLiveSources } from "./go-live-sources.ts";
import type { OptimizeBudget, OptimizeStop } from "./optimize.ts";
import type { QuestionCause, QuestionCode } from "./question-words.ts";
import type { nextAfterVerification } from "./round-verify.ts";
import { sorted } from "./router.ts";
import { CEILING_BLOCKS, ceilingPark } from "./run-ceiling.ts";
import { awaitsSlice } from "./slices.ts";

/** One page loop, from its `page-loop-start` / `page-loop-end` events. No `end`: it never wrote one. */
export interface PageLoopRun {
  id: string;
  page: string;
  startMs: number;
  stopMs?: number;
  end?: "stop" | "waiting" | "paused" | "stuck" | "failed";
  why?: string;
  reason?: string;
  /**
   * Ended on the usage limit: when it lifts, as the refusal or the halt said it (the pool's earliest account
   * included). A time at or before the loop's end is an old limit's, and says nothing about this one.
   */
  resetMs?: number;
  /** The questions it waits for, those asked before it began too. */
  questions?: string[];
}

/**
 * The steps of the run that are code, each with the event that ends it and the statuses of that event that
 * mean it went through. Pure data, read by `run-router-input.ts` to turn each end into a `StepRun`.
 */
export const STEP_ENDS = {
  /** `runDiscovery` (`discovery.ts`): scout maps the source, and code records what holds of its answer. */
  discovery: { event: "discovery-end", done: ["discovered"] },
  /** `runPlan` (`plan-step.ts`): capture of the routes in scope, merged into the plan. */
  plan: { event: "plan-end", done: ["planned"] },
  /** `runGolden` (`golden-step.ts`): production recorded once, before anything is ported; a recording there is kept. */
  golden: { event: "golden-end", done: ["recorded", "kept"] },
  /** `runTargetRepo` (`target-repo.ts`): adopt or create the repository, its branch, Actions off. */
  "target-repo": { event: "target-repo-end", done: ["ready"] },
  /** `runTemplateBootstrap` (`template-bootstrap.ts`): the template and the starter theme, or why none. */
  template: { event: "template-end", done: ["bootstrapped", "adopted", "skipped"] },
  /** `runConventions` (`conventions.ts`): scout's `find-conventions`, `conventions.rules` and `gates`. */
  conventions: { event: "conventions-end", done: ["recorded", "skipped"] },
  /** `runNavStrategy` (`nav-strategy.ts`): SPA or full reload per route, and the cards of what must change. */
  "nav-strategy": { event: "nav-strategy-end", done: ["decided", "skipped"] },
  /** `runWorkflows` (`workflows.ts`): deploy workflows out, the worker's identity, hosting through deployer. */
  workflows: { event: "workflows-end", done: ["done"] },
  /** `runTranspile` (`transpile.ts`): the pair's transpiler on the migration branch, or that it has none. */
  transpile: { event: "transpile-end", done: ["transpiled", "none"] },
  /** `runScaffold` (`scaffold.ts`): what the transpiler's scaffold misses, each item a `decision`. */
  scaffold: { event: "scaffold-end", done: ["done"] },
  /**
   * `runContent` (`content.ts`): the pages' content into the target's CMS, or why there is none to write. `unsourced`
   * goes on with the pages left `code`, said in its reason: it is not `written`.
   */
  content: { event: "content-end", done: ["written", "skipped", "unsourced"] },
  /** `runFrameworkUpgrade` (`framework-upgrade.ts`): blocks 7 to 8 by its script, the report's work as cards. */
  "framework-upgrade": { event: "framework-upgrade-end", done: ["upgraded", "skipped"] },
  /**
   * `runClientNotes` (`client-notes.ts`): the client's comments on the Studio cards, each a judgement question for
   * the owner. `read` with no note is said in its reason, with the count of cards it read.
   */
  "client-notes": { event: "client-notes-end", done: ["read", "skipped"] },
  /**
   * `runCatalog` (`catalog.ts`): the products into the target's commerce backend, planned, approved, loaded and
   * verified; or why no catalog moves. Accepted differences are `loaded`, said with their count in its reason.
   */
  catalog: { event: "catalog-end", done: ["loaded", "skipped"] },
  /**
   * `runInventory` (`inventory-step.ts`): every route and section of production. `partial` (a bound stopped it) goes
   * on and says what it left; `skipped` is a design with no production site.
   */
  inventory: { event: "inventory-end", done: ["complete", "partial", "skipped"] },
  /**
   * `runBaseline` (`optimize.ts`): an optimize run's measurement before anything changes, one page per template on
   * phone and desktop. A baseline that measured no page is `failed`, never a baseline of nothing.
   */
  baseline: { event: "baseline-end", done: ["measured"] },
  /** `runFinalMeasure` (`optimize.ts`): production against what the optimization kept; `unchanged` = it kept nothing. */
  "final-measure": { event: "final-measure-end", done: ["measured", "unchanged"] },
} as const satisfies Record<string, { event: string; done: readonly string[] }>;
export type StepId = keyof typeof STEP_ENDS;
/**
 * What a `run` decision may run: a step of `STEP_ENDS`, or porting (`runPortingIn`, for the phases `porting` and
 * `build-green`). Porting is not a line of `STEP_ENDS`: its end can be the usage limit with a reset time, and it
 * leaves several questions of its own (one per component, the budget, the batch's PR) where a step parks one.
 * Its record is the page loop's shape instead, read by the same rules (`limitOf`, two failures, an answer).
 */
export type RunStep =
  | StepId
  | "porting"
  | "verification"
  | "go-live-sources"
  /** `runDriftNow` (`drift-now.ts`): the source's changes an admin asked for in the hub, read at a round boundary. */
  | "drift-now"
  /** `runGoldenAgain` (`golden-again.ts`): production recorded again, as an admin asked in the hub, at a round boundary. */
  | "golden-again"
  /** `runOwnerTasks` (`owner-tasks.ts`): the owner's tasks nobody took, filed as cards at a round boundary. */
  | "owner-tasks"
  | "perf-optimization"
  | "go-live";

/**
 * The events a step ends a try with. The verification and the go-live write their own shapes (their `-start` is no
 * end); `runRoute` reads a wait for those from the open question itself (`github`).
 */
export const ENDS: Record<Exclude<RunStep, "porting">, readonly string[]> = {
  ...(Object.fromEntries(Object.entries(STEP_ENDS).map(([k, v]) => [k, [v.event]])) as Record<
    StepId,
    string[]
  >),
  verification: ["verify-round-end"],
  "go-live-sources": ["golive-sources-end", "golive-sources-error"],
  "drift-now": ["drift-now-end"],
  "golden-again": ["golden-again-end"],
  "owner-tasks": ["owner-tasks-end"],
  "perf-optimization": ["perf-opt-end"],
  "go-live": ["golive-end"],
};

/** One step's end, from its event. `done`: one of the statuses that event calls a success. */
export interface StepRun {
  atMs: number;
  /** `limited`: the account's usage limit ended it, which is no failure of the step. */
  status: "done" | "waiting" | "failed" | "limited";
  /** The end's own word for it (`upgraded`, `skipped`…): `done` covers several, and a phase may tell them apart. */
  said?: string;
  reason?: string;
  /** `waiting`: the question it parked for a person. */
  question?: string;
  /** `limited`: when the limit resets, as the refusal or the halt said it. */
  resetMs?: number;
}

/** What the migration has recorded. */
export interface RunState {
  /** Epoch ms: the only clock the router sees. */
  now: number;
  /** `state.phase`; null = none recorded. */
  phase: string | null;
  /** When `phase` last changed; an answer given before it was about an earlier visit. */
  phaseAtMs: number | null;
  /** `autonomy.confirmedAt` on an autonomous contract. */
  confirmed: boolean;
  /** `autonomy.confirmedAt` on a supervised contract: confirmed already, so the hub cannot confirm it. */
  supervised?: boolean;
  plan: MigrationPlan | null;
  /** The candidate's URL, where the page loop measures; null = none recorded. */
  candidate: string | null;
  /** Every address production is known by (`prodUrlsOf`); absent = the plan's alone. */
  prodUrls?: string[];
  /** In the owner's order, each with its plan pages in its own order. */
  milestones: Array<{ id: string; resolved: string[] }>;
  activeMilestone: string | null;
  routes: RoutesResolution;
  questions: Question[];
  loops: PageLoopRun[];
  /** Each step's ends, oldest first. A step killed before its end left none. */
  steps: Partial<Record<StepId, StepRun[]>>;
  /** The pages of each slice porting was entered for (`slicesOf`); none = the run does not port by slices. */
  slices?: string[][];
  /**
   * Steps this run loop started in the background and whose end it has not seen (`BACKGROUND` in `run-loop.ts`).
   * Only the live loop knows: a loop that was killed left none running, and the router starts them again.
   */
  running?: RunStep[];
  /** The pages whose loop this run started and has not seen end (`run-loop.ts`), as `running`. */
  inHand?: string[];
  /** Agents the run could still start, read only while a page is in hand; absent = not read, which is never room. */
  seats?: number;
  /** Each step's last start by the run loop (`run-step-start`): a start that left no end is still on record here. */
  stepStarts?: Partial<Record<RunStep, number>>;
  /**
   * When a try of each step ended because the run stopped (`run-step-paused`, written by the run loop just after the
   * step's own end): such a try is no failure, and does not count toward two in a row. Absent from an older log.
   */
  paused?: Partial<Record<RunStep, number[]>>;
  /**
   * Whether this machine has room for a heavy step beside production's recording (`machineCapacity`), read only while
   * the recording runs; absent = not read, which is never room. `why`: what the reading said. `joined`: how many more
   * porters the joined computers can take now (`joinBoard.free`): room for porting, not for the setup's install and
   * build, which run on the hub itself.
   */
  room?: { ok: boolean; why: string; joined?: number };
  /**
   * Each porting, from its `porting-start` / `porting-end`, oldest first; no `end` = it was killed. `questions`:
   * the ones open when it ended, which it may be waiting on although another part of the run parked them.
   */
  porting: Array<Omit<PageLoopRun, "page">>;
  /** `state.kind`: the migration's kind (`framework-upgrade` forks after repo-setup). */
  kind: string | null;
  /** `state.round`: the verification and the hunt are found by it, so it only moves forward. */
  round: number;
  /** `budget.stackPrs`: nothing is merged, so the fix loop ends in `stack-review`, not `go-live`. */
  stackPrs: boolean;
  /**
   * The verification of `round` over the active milestone (the whole plan with none), from its record; null =
   * never started. `tries`: each start that did not finish it (`inconclusive`: it measured nothing it can stand
   * on; `killed`: no end, or an error). `next` (`nextAfterVerification`): set only once its hunt and its round
   * summary are on record too, so a verification killed halfway never reads as done.
   */
  verification: {
    tries: Array<{ atMs: number; end: "inconclusive" | "killed"; reason: string }>;
    next: ReturnType<typeof nextAfterVerification> | null;
    /** The closing run, the pages below target in it, and the round's cards (the hunt's too). */
    runId?: string;
    fell: Array<{ page: string; score: number; target: number }>;
    cards: string[];
  } | null;
  /**
   * The source drift an admin asked for in the hub (`driftNowOf`): the ask no reading ended yet (`tries`: its
   * killed starts), and the cards readings filed that no round was opened for yet. Absent = neither.
   */
  driftNow?: {
    asked: string | null;
    tries: number;
    filed: { ids: string[]; cards: string[]; pages: string[] } | null;
  };
  /**
   * Production recorded again as an admin asked (`goldenAgainOf`): the ask no recording ended yet (`tries`: its killed
   * starts), and the asks whose recording replaced the old one that no round was opened for yet. Absent = neither.
   */
  goldenAgain?: { asked: string | null; tries: number; recorded: string[] };
  /**
   * The owner's tasks (`ownerTasksOf`): those nobody took, each end of the step that files them, and the tasks filed
   * as cards (a card has its task's id) that no round was opened for yet. Absent = none.
   */
  ownerTasks?: {
    open: string[];
    ends: Array<{ atMs: number; failed: boolean; reason?: string }>;
    filed: { ids: string[]; pages: string[] } | null;
  };
  /** When the owner last raised the fix-round budget: a page that stopped on it before then goes on. */
  budgetRaisedAtMs?: number;
  /** The last round the run opened (`round-start`): a loop of one of its pages from before it was the last round's. */
  roundStart: { round: number; atMs: number; pages: string[] } | null;
  /** `source.kind` and the target's id (`target.platform`): whether the pair has a transpiler orders the setup. */
  pair: {
    source: string | null;
    target: string | null;
    /**
     * The target's `frameworkMajor` in the registry; absent = none, or the target has no framework major. Read only
     * as "a deco TanStack target": the major the run is on is the built branch's, which `framework-upgrade` reads.
     */
    frameworkMajor?: number | null;
  };
  /**
   * By normalized path: the page's newest measurement (the ruler its loop stops on; `score: null` = no
   * usable verdict) and its target (its milestone's, else the contract's; null = none recorded).
   */
  measured: Record<
    string,
    {
      target: number | null;
      reading: { score: number | null; groups: GroupScores; runId: string; atMs: number } | null;
    }
  >;
  /** Another live run loop on this migration, by name; null = none. */
  leaseHeldBy: string | null;
  /**
   * The run's dollar ceiling (`budget.maxUsd`, `run-ceiling.ts`), when one is set and what is spent reaches it, with
   * the question that says so. Absent = no ceiling, or under it.
   */
  ceiling?: { question: string; why: string };
  /**
   * Open questions parked before the first run loop started: the plugin's, in its own words, whose answers no
   * step of this run reads.
   */
  inherited?: string[];
  /** The go-live (`phases/parity.md`, "Go-live"), from the records of its three steps. */
  goLive: {
    /**
     * The go-live sources of `round` (`g<round>`). `next` (`nextAfterGoLiveSources`): from their last end that
     * judged (`passed` / `failed`), at `atMs`; null = none since the last try. `tries`: each try after it that
     * ended nothing (`inconclusive`, or killed: no end, or an error).
     */
    sources: {
      next: ReturnType<typeof nextAfterGoLiveSources> | null;
      atMs: number | null;
      cards: string[];
      tries: Array<{ atMs: number; end: "inconclusive" | "killed"; reason: string }>;
    };
    /**
     * Each `perf-opt-end`, oldest first: one optimization per run, so not only this round's. An optimize run's carry
     * their `round`: it optimizes once per round.
     */
    perf: Array<{ atMs: number; status: string; reason: string; round?: number }>;
    /** Each `golive-end`, oldest first. */
    ends: Array<{
      atMs: number;
      status: string;
      reason: string;
      questions: Array<{ item: string; id: string; answer?: string }>;
    }>;
    /** The last `round-start` comes after the last phase change in the log: a round opened in this phase. */
    roundSincePhase: boolean;
  };
  /** An optimize run's rounds (#1069, `optimizeOf` in `run-router-input.ts`); absent in every other run. */
  optimize?: {
    budget: OptimizeBudget;
    /** The baseline's pages: what each round is opened on. */
    pages: string[];
    /** Each round that ended (not `inconclusive`), oldest first. `gain`: the mean score change it measured. */
    rounds: Array<{
      round: number;
      atMs: number;
      status: string;
      kept: boolean;
      cause: string | null;
      pr: number | null;
      gain: number | null;
    }>;
    /** What the rounds' agents cost, the unpriced ones at the agent's ceiling; `unpriced` counts those. */
    spentUsd: number;
    unpriced: number;
    /** The lowest Lighthouse performance now over the page-viewports measured, and where it was read; null = none. */
    lowest: {
      score: number;
      at: string;
      measured: number;
      notMeasured: number;
      /** `<page> (<viewport>)` of the pages the baseline measured on no viewport: every round leaves them out. */
      neverMeasured?: string[];
      from: string;
    } | null;
  };
}

interface Deferred {
  page: string;
  reason: string;
}

export type RunDecision = {
  reason: string;
  /** The recorded facts that caused it, for the step ledger, and to tell one decision from the same one again. */
  facts: Record<string, unknown>;
  /** The pages this decision leaves for later, with why. */
  deferred: Deferred[];
} /**
 * `slice`: the pages `porting` is entered for (`slices.ts`). `notNeeded`: the phases this run goes past, each with
 * why, written on the phase change so none of them is skipped in silence (an optimize run, `NOT_NEEDED`).
 */ & (
  | {
      do: "step";
      step: "phase";
      to: string;
      slice?: string[];
      notNeeded?: Array<{ phase: string; reason: string }>;
      /** An optimize run's rounds ended: why, with the numbers (`OptimizeStop`). */
      stop?: OptimizeStop;
    }
  | {
      do: "step";
      step: "close";
      page: string;
      /** What goes on the row as `closed`, but for who wrote it and when. */
      closed: { score: number; target: number; run: string; measuredAt: string; loop: string };
      /** The page the run goes to next, for `currentPage`; null = none open. */
      next: string | null;
    }
  | {
      do: "step";
      step: "reopen";
      page: string;
      /** The later measurement below the target. */
      reading?: { run: string; score: number; target: number; below?: GroupGap[] };
      /** Or: the round's verification filed cards for it, at a score that may well be at target. */
      cards?: string[];
      to: PageStatus;
    }
  /**
   * The round's verification sent `pages` back: the next round starts on them (`state.round`). `drift`: the asks of
   * the source drift whose cards it was opened for, so none opens another. `tasks`: the owner's tasks, alike.
   */
  | {
      do: "step";
      step: "round";
      round: number;
      pages: string[];
      drift?: string[];
      tasks?: string[];
      golden?: string[];
    }
  /** A person answered "run: candidate" with the candidate's URL: the run loop records it as `parity.preview`. */
  | { do: "step"; step: "candidate"; url: string }
  /**
   * The active milestone is verified: the run moves to the next one with a page open, in a round of its own;
   * `to: null` = none, and the rest of the plan is worked and verified as the site.
   */
  | { do: "step"; step: "advance"; from: string; to: string | null; round: number }
  | { do: "page"; page: string; attempt: number }
  /** One step of `STEP_ENDS`, or porting; its end event is its record. */
  | { do: "run"; step: RunStep; attempt: number }
  | { do: "park"; question: ParkInput }
  | {
      do: "wait";
      /** `contract`: the owner confirms the run contract in the hub; nothing in the run can do it. */
      for: "answer" | "page" | "lease" | "limit" | "contract" | "step";
      on: string[];
      /** `limit`: epoch ms when the limit is tried again; the record it comes from is in `facts`. */
      until?: number;
    }
  | { do: "stop"; why: "done" | "owner" }
);
type Step = RunDecision extends infer D
  ? D extends RunDecision
    ? Omit<D, "deferred">
    : never
  : never;

const PHASES_DIR = "skills/migration-orchestrator/phases";
const CANDIDATE = "run: candidate";
/**
 * What every step for want of the organization's GitHub waits on (run-steps.ts parks it): one question for the
 * whole run, open until a person answers it.
 */
export const GITHUB_BLOCKS = "run: github credential";

/** Same bound as the page router: try again once, then a person. */
const MAX_FAILED = 2;
/**
 * With no reset time on record, when the limit is tried again: the page loop's next dispatch is the probe,
 * and a refusal ends it at once with a new record. A 5-hour window is a handful of probes.
 */
export const LIMIT_PROBE_MS = 30 * 60_000;
/**
 * Page loops ended on the limit in a row before a person is asked: with no reset time, a dozen probes is six
 * hours, past the 5-hour window; a weekly limit, or an account that never comes back, is a person's call.
 */
export const MAX_LIMIT_TRIES = 12;
/**
 * Pages worked side by side. PROVISIONAL: nothing measured it. Each has a few cards at once, so three fill a usual
 * ceiling of agents; the pages also share one candidate, its measurements and its merges, which go one at a time.
 */
export const MAX_PAGES = 3;
/** `phases/pages.md`, "Order": after the milestones, the rest of the site by kind. */
const KIND_ORDER = ["home", "plp", "pdp"];
/** The same for a run that ports by slices (`slices.ts`), inside a milestone too: the product page first. */
const SLICE_ORDER = ["home", "pdp", "plp", "search"];

/**
 * What a person does for each phase the hub cannot run yet, and where the run may go after it (the phase
 * machine of SKILL.md; a fork lists both sides, and the person names the one that applies).
 */
const BY_HAND: Record<string, { file: string; todo: string; next: string[]; issue?: string }> = {
  "stack-review": {
    file: "triage-fix.md",
    todo: "review the stacked PRs and land the stack (the hub merges nothing)",
    next: ["done"],
  },
};

/**
 * The phases of the fix loop, which this router runs page by page. The verification sources an older plugin
 * saved as phases fold into it (SKILL.md, "Resuming a run saved in an old phase").
 */
export const LOOP_PHASES = [
  "triage",
  "fix",
  "parity",
  "performance",
  "benchmark",
  "qa-sweep",
  "source-drift",
];

/**
 * The phases that are steps in code: their steps in order, each run until it goes through, then where the run
 * goes (the phase machine of SKILL.md). Two failures in a row of one step ask a person; a step that parked a
 * question waits on it by id. Every step spends the budget the contract states, so none runs before the owner
 * confirmed it.
 */
const BY_STEPS: Record<
  string,
  {
    steps: StepId[] | ((s: RunState) => StepId[]);
    next: (s: RunState) => string;
    /** Why a visit that runs no step goes straight on. */
    none?: (s: RunState) => string;
    /** The phases the run goes past on its way to `next`, each with why. */
    notNeeded?: (s: RunState) => Array<{ phase: string; reason: string }>;
  }
> = {
  discovery: { steps: ["discovery"], next: () => "reconcile" },
  // The plan is cut from the inventory (`steps` waits for it there). While that is still read, the target repository,
  // which needs only the contract, is set up. Production is recorded once the plan names its pages, beside the rest
  // of the setup (`golden`, below).
  reconcile: {
    steps: (s) =>
      s.steps.inventory?.at(-1)?.status === "done" ? ["plan"] : ["target-repo", "plan"],
    next: () => "repo-setup",
  },
  // The notes are read and handed to the owner as questions; turning one into a plan change stays theirs.
  "client-notes": { steps: ["client-notes"], next: () => "repo-setup" },
  "repo-setup": {
    // Unless `reconcile` did it while the inventory ran.
    steps: (s) => (setUpInReconcile(s) ? [] : ["target-repo"]),
    none: () => "the target repository is set up",
    // `framework-upgrade.md`: an upgrade in place has a scaffold already, and goes there instead. An optimize run
    // builds no store: it measures the site as it is, and every phase that builds one is said not needed.
    next: (s) =>
      s.kind === "optimize"
        ? "baseline"
        : s.kind === "framework-upgrade"
          ? "framework-upgrade"
          : "template-bootstrap",
    notNeeded: (s) => (s.kind === "optimize" ? NOT_NEEDED : []),
  },
  // An optimize run: the repository's own rules (perf-optimizer works under them), then production measured before
  // anything changes. The optimization and the final measurement follow (`optimization`, below).
  baseline: { steps: ["conventions", "baseline"], next: () => "optimization" },
  "final-measure": { steps: ["final-measure"], next: () => "done" },
  "template-bootstrap": { steps: ["template", "conventions"], next: () => "workflows" },
  "nav-strategy": { steps: ["nav-strategy"], next: () => "triage" },
  content: { steps: ["content"], next: () => "catalog" },
  // After the green build, so verify can request PDPs on the candidate, and before the page loop measures any PLP or
  // PDP. In sequence: the run waits for the load. ponytail: running it beside porting is a later optimisation.
  catalog: { steps: ["catalog"], next: () => "nav-strategy" },
  // An upgrade builds green on 8 next, in place or in a new migration: the green build before it was on 7, and
  // `build-green` goes on to content once it is done (`BY_PORTING`). A skip changed nothing that was built.
  "framework-upgrade": {
    steps: ["framework-upgrade"],
    next: (s) =>
      s.kind !== "framework-upgrade" &&
      (s.steps["framework-upgrade"] ?? []).filter((d) => d.status === "done").at(-1)?.said ===
        "skipped"
        ? "content"
        : "build-green",
  },
  // A pair with a transpiler has no target tree before it ran: `wrangler.jsonc`, whose identity `workflows`
  // sets, is the transpiler's output. Its `workflows` and `conventions` run in `migrate-script`, after it
  // (`phases/transpile.md`, "Order").
  workflows: {
    steps: (s) => (transpiler(s) ? [] : ["workflows"]),
    next: () => "transpile",
    none: (s) => `${pairOf(s)} has a transpiler: workflows runs after it, in migrate-script`,
  },
  // The pick. A pair with none records it (`none`, or a failure for a pair nobody recorded): "no mechanical
  // path" is an answer, "we did not look" is not.
  transpile: {
    steps: (s) => (transpiler(s) ? [] : ["transpile"]),
    next: (s) => (transpiler(s) ? "migrate-script" : "porting"),
    none: (s) => `${pairOf(s)} has the transpiler ${transpiler(s)}: it runs in migrate-script`,
  },
  "migrate-script": {
    steps: ["transpile", "scaffold", "conventions", "workflows"],
    next: () => "build-green",
  },
};
/**
 * What an optimize run (#1069) does not do, and why: it changes the site's own code in its own repository, so
 * nothing of a new store is built, and production is what every page has to stay like.
 */
const NOT_NEEDED: Array<{ phase: string; reason: string }> = [
  ...[
    "template-bootstrap",
    "workflows",
    "transpile",
    "migrate-script",
    "porting",
    "build-green",
    "framework-upgrade",
    "content",
    "catalog",
  ].map((phase) => ({
    phase,
    reason: "nothing is migrated: the site's own repository is the source and the target",
  })),
  { phase: "nav-strategy", reason: "every route keeps the navigation production has" },
  {
    phase: "triage",
    reason:
      "production is the code itself: the optimization's own measurement checks each page against it",
  },
  { phase: "go-live", reason: "the site is live already; the work is a branch and pull requests" },
];
/** The target is ready and no step that builds on it ran since: then somebody sent the run back to do it again. */
const setUpInReconcile = (s: RunState) => {
  const repo = s.steps["target-repo"]?.at(-1);
  const later = [...(s.steps.template ?? []), ...(s.steps["framework-upgrade"] ?? [])];
  return repo?.status === "done" && !later.some((d) => d.atMs > repo.atMs);
};
const rank = (p: PlanPage, kinds: string[]) =>
  kinds.includes(p.kind) ? kinds.indexOf(p.kind) : kinds.length;
const pairOf = (s: RunState) => `${s.pair.source ?? "unknown"} → ${s.pair.target ?? "unknown"}`;
/** The pair's transpiler by name; null = none, or a pair not recorded. */
function transpiler(s: RunState): string | null {
  const t = transpilerFor(s.pair.source ?? undefined, s.pair.target ?? undefined);
  return "transpiler" in t ? t.transpiler.name : null;
}
/**
 * The phases porting runs, each with where the run goes once it says `ported`: nothing in scope is pending, the
 * target builds, and the batch is merged. After the green build comes `content`, or `framework-upgrade` first for a
 * deco TanStack target that no upgrade went through yet (`phases/framework-upgrade.md`). Not the registry's major:
 * `tanstack-deco` says 8, and its deco-fresh transpiler emits 7. The step reads the major the built branch declares,
 * skips on 8, and parks the question when it cannot read one. Once it went through, the next green build (the one
 * on 8) goes to content: the upgrade never runs twice.
 */
const BY_PORTING: Record<string, (s: RunState) => string> = {
  porting: () => "build-green",
  "build-green": (s) =>
    s.pair.frameworkMajor != null &&
    !(s.steps["framework-upgrade"] ?? []).some((d) => d.status === "done")
      ? "framework-upgrade"
      : "content",
};
/** The phases that read the inventory: they do not start before it went through. The `plan` step reads it too. */
const NEEDS_INVENTORY: ReadonlySet<string> = new Set([
  "baseline",
  "porting",
  "migrate-script",
  "build-green",
  ...LOOP_PHASES,
]);
/**
 * The phases production's recording runs beside (#908): none of their steps judges against it. Porting and the green
 * build are among them: a porter builds from the plan's capture, which exists before the recording starts, and its
 * batch is merged on the reviewer, the build and the target's gates, none of which reads it. What does read it (the
 * porter's self check, QA, the page loop's measurement, the heatmap, the card packs, the verification) says "not yet"
 * inside porting (`selfCheckBrief`'s `recording`) and lives past it, in phases that wait. Leaving these phases for any
 * other waits for it to end, so no page's gate runs on live production while the rest measures from the recording.
 */
const BESIDE_GOLDEN: ReadonlySet<string> = new Set([
  "reconcile",
  "client-notes",
  "repo-setup",
  "template-bootstrap",
  "workflows",
  "transpile",
  "migrate-script",
  "porting",
  "build-green",
]);
/**
 * The install and the build of the setup: the transpiler's (its commands install the scaffold's dependencies) and the
 * scaffold's builder. Beside the recording's browsers they can run a small machine out of memory, so each asks the
 * machine's capacity first. A pair with no transpiler only records that it has none.
 */
const heavy = (step: StepId, s: RunState) =>
  step === "scaffold" || (step === "transpile" && transpiler(s) !== null);
/** Where a step's own question waits when its end names none (a discovery from before it recorded the id). */
const PARKS: Partial<Record<StepId, string>> = { discovery: "discovery: source" };

/** Every phase id this router answers for. A test holds it to the orchestrator's list. */
export const RUN_PHASES: readonly string[] = [
  ...Object.keys(BY_STEPS),
  ...Object.keys(BY_PORTING),
  ...Object.keys(BY_HAND),
  ...LOOP_PHASES,
  "go-live",
  "optimization",
  "done",
];

/**
 * The plan's pages in the order the run works them: the active milestone's, the others', then the rest by kind. Out
 * of `runRoute` so the hub's board lists the pages in the order the router takes them (`plan-board.ts`).
 */
export function pageOrderOf(
  state: Pick<RunState, "plan" | "slices" | "milestones" | "activeMilestone">,
): PlanPage[] {
  const sliced = !!state.slices?.length;
  const byPath = new Map((state.plan?.pages ?? []).map((p) => [normPath(p.path), p]));
  const order = new Set<PlanPage>();
  const byKind = (pages: PlanPage[]) =>
    sorted(
      pages,
      (p) => rank(p, sliced ? SLICE_ORDER : KIND_ORDER),
      (p) => normPath(p.path),
    );
  const active = state.milestones.filter((m) => m.id === state.activeMilestone);
  for (const m of [...active, ...state.milestones.filter((m) => !active.includes(m))]) {
    const own = m.resolved.flatMap((path) => byPath.get(normPath(path)) ?? []);
    for (const p of sliced ? [...own.slice(0, 1), ...byKind(own.slice(1))] : own) order.add(p);
  }
  for (const p of byKind([...byPath.values()])) order.add(p);
  return [...order];
}

/**
 * The phases before the pages, each with the steps it runs, walked from `discovery` through the same tables
 * `runRoute` reads (`BY_STEPS`, `BY_PORTING`), so a list of what the run will do cannot drift from what it does. A
 * phase's steps and its `next` are asked of `state` as the router would ask them now: a fork not taken yet (the
 * framework upgrade) is walked the way the record says today. The inventory and production's recording are not
 * phases: they run beside them (`inventory()` before the plan, `golden()` once the plan names its pages), and are
 * placed there. The walk ends where the pages start (`LOOP_PHASES`), at a phase a person does, or at `optimization`.
 */
export function runOutline(state: RunState): Array<{ phase: string; steps: RunStep[] }> {
  const out: Array<{ phase: string; steps: RunStep[] }> = [];
  const seen = new Set<string>();
  let phase = "discovery";
  while (!seen.has(phase)) {
    seen.add(phase);
    const spec = BY_STEPS[phase];
    const then = BY_PORTING[phase];
    if (spec) {
      const steps: RunStep[] =
        typeof spec.steps === "function" ? spec.steps(state) : [...spec.steps];
      if (phase === "reconcile") steps.splice(steps.indexOf("plan"), 0, "inventory");
      if (steps.includes("plan")) steps.splice(steps.indexOf("plan") + 1, 0, "golden");
      out.push({ phase, steps });
      phase = spec.next(state);
    } else if (then) {
      out.push({ phase, steps: ["porting"] });
      phase = then(state);
    } else break;
  }
  return out;
}

/**
 * What the run does next. While pages are in hand that is another page, or closing one that ended: a phase, a
 * verification, a question or a stop would be decided, and carried out, under work that still moves.
 */
export function runRoute(state: RunState): RunDecision {
  const d = decide(state);
  const on = state.inHand ?? [];
  if (!on.length || d.do === "page" || (d.do === "step" && d.step === "close")) return d;
  return {
    ...{ do: "wait", for: "page", on, facts: d.facts, deferred: d.deferred },
    reason: `${on.join(", ")} in hand, and nothing else goes beside: ${d.reason}`,
  };
}

function decide(state: RunState): RunDecision {
  const { now } = state;
  const deferred: Deferred[] = [];
  const phase = state.phase ?? "discovery";
  const facts = { phase, phaseAtMs: state.phaseAtMs };
  const say = (d: Step): RunDecision =>
    ({
      ...d,
      facts: { ...facts, ...d.facts },
      deferred: sorted(deferred, (x) => x.page),
    }) as RunDecision;

  // ---- questions ---------------------------------------------------------------------------
  const questions = sorted(
    state.questions,
    (q) => String(q.ts ?? ""),
    (q) => q.id,
  );
  const at = (q: Question) => Date.parse(String(q.ts ?? "")) || 0;
  /** The last question about `blocks`, asked or answered at `since` or after. */
  const asked = (blocks: string, since = state.phaseAtMs ?? 0) =>
    questions.filter((q) => q.blocks === blocks && at(q) >= since).at(-1);
  const answer = (q: Question) => q.answer?.trim().toLowerCase() ?? "";
  const park = (
    code: QuestionCode,
    blocks: string,
    question: string,
    why: string,
    options: string[],
    extra: Record<string, unknown> = {},
    on = "run",
    cause?: QuestionCause,
  ): RunDecision =>
    say({
      do: "park",
      reason: why,
      facts: { ...extra, blocks },
      question: {
        ...{ code, kind: "hard-stop", phase: on, question, options, applied: "blocked", blocks },
        ...(cause ? { cause } : {}),
      },
    });
  const waitFor = (ids: string[], why: string, extra: Record<string, unknown> = {}) =>
    say({ do: "wait", for: "answer", on: ids, reason: why, facts: extra });
  /**
   * The verification and the go-live record their ends in shapes of their own, which say nothing of a wait: while
   * the GitHub credential question is open, the router waits on it before running one, instead of running it into
   * the same missing credential again. Null = none open.
   */
  const github = (extra: Record<string, unknown>): RunDecision | null => {
    const q = questions.find((x) => x.status === "open" && x.blocks === GITHUB_BLOCKS);
    return q ? waitFor([q.id], "the organization's GitHub credential cannot be used", extra) : null;
  };
  /** When the GitHub credential question was last answered: what failed before it is what it asked about. */
  const githubAnswered = () =>
    Math.max(
      0,
      ...questions.filter((x) => x.status === "answered" && x.blocks === GITHUB_BLOCKS).map(at),
    );
  /** Something the run cannot go on without: ask, wait, and go on only after a "retry". */
  const need = (
    code: QuestionCode,
    blocks: string,
    question: string,
    why: string,
    cause?: QuestionCause,
  ): RunDecision => {
    const q = asked(blocks);
    if (q?.status === "open") return waitFor([q.id], why);
    if (q && answer(q) !== "retry")
      return say({
        do: "stop",
        why: "owner",
        reason: `${q.id} was answered "${q.answer}"`,
        facts: { question: q.id },
      });
    return park(
      code,
      blocks,
      `${question} Answer "retry" once it is done.`,
      why,
      ["retry", "stop"],
      { ...(q ? { retried: q.id } : {}) },
      "run",
      cause,
    );
  };
  /**
   * No candidate URL is recorded. The hub records one only where it knows it (`workflows`: the deploy of a
   * migration branch that is the default one); otherwise only a person can say where the candidate is deployed,
   * and their answer is the URL itself, which the run loop records. Never derived from a host or a port.
   */
  const candidate = (question: string, why: string): RunDecision => {
    const q = asked(CANDIDATE);
    const url =
      q?.status === "answered" ? candidateUrl(q.answer, state.prodUrls ?? state.plan?.url) : null;
    if (q && url)
      return say({
        do: "step",
        step: "candidate",
        url,
        reason: `${q.id} named the candidate: ${url}`,
        facts: { question: q.id },
      });
    const ask = `${question} Answer with its URL (http or https) and the run records it as parity.preview, or record it yourself and answer "retry".`;
    // An answer that was meant as the address and is not one is asked again: `need` would read it as "stop".
    if (q?.status === "answered" && !/^(retry|stop)$/.test(answer(q)))
      return park(
        "run-candidate",
        CANDIDATE,
        `"${q.answer}" is not the candidate's address: it takes an absolute http(s) URL that is not production's. ${ask}`,
        why,
        ["retry", "stop"],
        { retried: q.id },
      );
    return need("run-candidate", CANDIDATE, ask, why);
  };
  /** A phase that is done by hand: the person's answer is where the run goes next. */
  const byHand = (blocks: string, question: string, why: string, next: string[]): RunDecision => {
    const q = asked(blocks);
    if (q?.status === "open") return waitFor([q.id], why);
    const said = q && answer(q);
    if (q && said && next.includes(said))
      return say({
        do: "step",
        step: "phase",
        to: said,
        reason: `${q.id} was answered "${said}"`,
        facts: { question: q.id },
      });
    if (said === "stop")
      return say({
        do: "stop",
        why: "owner",
        reason: `${q?.id} was answered "stop"; setting the phase again starts it over`,
        facts: { question: q?.id },
      });
    const choose =
      next.length === 1
        ? `"${next[0]}"`
        : `the one that applies: ${next.map((n) => `"${n}"`).join(" or ")}`;
    return park(
      "run-phase-by-hand",
      blocks,
      `${question} Answer ${choose} once it is done, or "stop".`,
      q ? `${why}; ${q.id} was answered "${q.answer}", which names no next phase` : why,
      [...next, "stop"],
      { next, ...(q ? { unclear: q.id } : {}) },
      phase,
      { step: phase },
    );
  };

  // ---- may this loop run at all -------------------------------------------------------------
  if (state.leaseHeldBy)
    return say({
      do: "wait",
      for: "lease",
      on: [state.leaseHeldBy],
      reason: `${state.leaseHeldBy} runs this migration`,
      facts: {},
    });

  // ---- the run's dollar ceiling ------------------------------------------------------------------
  // Before any step: at the ceiling nothing new starts. One question, whatever asked first (a dispatch refused at its
  // door parks the same one). A number answered is the new ceiling, which the input already applied: still reached
  // here, it was not enough, and is asked again. The contract's delegation does not decide it.
  if (state.ceiling) {
    const q = asked(CEILING_BLOCKS, 0);
    if (q?.status === "open") return waitFor([q.id], state.ceiling.why, { blocks: CEILING_BLOCKS });
    if (q && answer(q) === "stop")
      return say({
        do: "stop",
        why: "owner",
        reason: `${q.id} was answered "stop": the run stays at its spending ceiling until budget.maxUsd is raised`,
        facts: { question: q.id },
      });
    return say({
      do: "park",
      reason: state.ceiling.why,
      facts: { blocks: CEILING_BLOCKS, ...(q ? { retried: q.id } : {}) },
      question: ceilingPark({ question: state.ceiling.question }),
    });
  }

  // ---- what the plugin left open --------------------------------------------------------------
  // Said once, and the run goes on as the plugin did after it parked them: each step asks what it needs itself.
  const INHERITED = "run: questions before the hub";
  if (state.inherited?.length && !asked(INHERITED, 0))
    return say({
      do: "park",
      reason: `${state.inherited.length} questions were open when the hub took the run over`,
      facts: { inherited: state.inherited, blocks: INHERITED },
      question: {
        ...{
          code: "run-inherited",
          kind: "judgement",
          phase: "run",
          options: ["seen"],
          blocks: INHERITED,
        },
        applied: "the run goes on; no step of it reads their answers",
        question: `${state.inherited.join(", ")} were parked before the hub's run loop started (by the plugin, or by hand), and no step of the hub reads their answers. For each one, do or record by hand what it asks (\`parity plan set-status\`, \`parity state\`), then answer it so it leaves the list; answer this one "seen".`,
      },
    });

  // ---- the phase ---------------------------------------------------------------------------
  /** Phases with code. Adding one is a line here; its row leaves `BY_HAND`. */
  const BY_CODE: Record<string, () => RunDecision> = {
    done: () => say({ do: "stop", why: "done", reason: "the migration is done", facts: {} }),
    ...Object.fromEntries(Object.keys(BY_STEPS).map((p) => [p, () => steps(p)])),
    ...Object.fromEntries(
      Object.entries(BY_PORTING).map(([p, then]) => [p, () => porting(then(state))]),
    ),
    ...Object.fromEntries(LOOP_PHASES.map((p) => [p, () => pages()])),
    "go-live": () => goLive(),
    optimization: () => optimization(),
  };
  // No phase reads as "start at discovery", which is right only for a run that never left it. On a record that
  // went past it (a plan, a round, a phase change on the log) the phase was lost (a hand edit, a model's rewrite
  // of the file): discovery again would pay the scout again and move the run back to its first phase (#907).
  const past = [
    ...(state.plan ? ["a migration plan"] : []),
    ...(state.round > 0 ? [`round ${state.round}`] : []),
    ...(state.phaseAtMs !== null ? ["a phase change on the log"] : []),
  ];
  if (!state.phase && past.length)
    return need(
      "run-phase-missing",
      "run: phase",
      `migration.json records no phase, but the run went past discovery (${past.join(", ")}). Set it to where the run stands: \`parity state set phase --json '"<phase>"'\`.`,
      "no phase is recorded on a run that went past discovery",
    );
  const inv = inventory();
  if (inv) return inv;
  const gold = golden();
  if (gold) return gold;
  const coded = BY_CODE[phase];
  if (coded) return coded();
  const hand = BY_HAND[phase];
  if (hand) {
    const where = `${PHASES_DIR}/${hand.file}`;
    const why = `${state.phase ? "phase" : "no phase is recorded, so the run starts at"} ${phase}, which the hub has no code for yet${hand.issue ? ` (${hand.issue})` : ""}`;
    return byHand(
      `run: phase ${phase}`,
      `The hub cannot run the phase ${phase} yet: ${hand.todo}, as ${where} says.`,
      why,
      hand.next,
    );
  }
  return need(
    "run-phase-unknown",
    `run: phase ${phase}`,
    `The recorded phase "${phase}" is none the run knows (${RUN_PHASES.join(", ")}). Set state.phase to the right one.`,
    `the phase "${phase}" is unknown`,
    { step: phase },
  );

  // ---- a phase of steps ---------------------------------------------------------------------
  function steps(id: string): RunDecision {
    const spec = BY_STEPS[id] as (typeof BY_STEPS)[string];
    if (!state.confirmed) return contract();
    // Only this visit's: an end from before the phase was set back here is not this one's answer. But a
    // transpiler that went through went through for the migration: run again over the code after it, it refuses.
    // So did its scaffold's fixes, which a second run would decide again over what came after, and the upgrade.
    const endsOf = (step: StepId) =>
      (state.steps[step] ?? []).filter(
        (d) =>
          d.atMs >= (state.phaseAtMs ?? 0) ||
          ((step === "transpile" || step === "scaffold" || step === "framework-upgrade") &&
            d.status === "done"),
      );
    const list = typeof spec.steps === "function" ? spec.steps(state) : spec.steps;
    const step = list.find((s) => endsOf(s).at(-1)?.status !== "done");
    if (!step) {
      // The last phase production's recording runs beside: what comes after may read it.
      const gold =
        BESIDE_GOLDEN.has(id) && !BESIDE_GOLDEN.has(spec.next(state))
          ? golden(true, spec.next(state))
          : null;
      if (gold) return gold;
      const notNeeded = spec.notNeeded?.(state) ?? [];
      const went = list.length
        ? `${list.join(", ")} went through`
        : (spec.none?.(state) ?? "no step to run");
      return say({
        do: "step",
        step: "phase",
        to: spec.next(state),
        ...(spec.next(state) === "porting"
          ? sliceFrom(pageOrder().find((p) => unclosed(p, null)))
          : {}),
        ...(notNeeded.length ? { notNeeded } : {}),
        reason: notNeeded.length
          ? `${went}; not needed in this run: ${notNeeded.map((n) => n.phase).join(", ")}`
          : went,
        facts: Object.fromEntries(list.map((s) => [s, endsOf(s).at(-1)?.atMs])),
      });
    }
    // Here and not by phase: a run whose plan went through already (cut before this order) waits for nothing new.
    const inv = step === "plan" ? inventory(true) : null;
    if (inv) return inv;
    const ends = endsOf(step);
    const last = ends.at(-1);
    const about = { [step]: last ? { at: last.atMs, status: last.status } : null };
    let why = !last
      ? `${step} did not run in this phase yet`
      : pausedTry(step, ends, ends.length - 1)
        ? `the last ${step} was paused: it runs again`
        : `the last ${step} failed: ${last.reason ?? ""}`;
    if (last?.status === "waiting") {
      const parks = PARKS[step];
      const q = last.question
        ? questions.find((x) => x.id === last.question)
        : questions.filter((x) => x.blocks === parks && at(x) <= last.atMs).at(-1);
      if (!q || q.status === "open")
        return waitFor(q ? [q.id] : [], `${step} waits for a person: ${last.reason ?? ""}`, about);
      why = `${q.id} was answered "${q.answer}" after the last ${step} parked it`;
    }
    // The usage limit, as porting reads it: tried again when it resets (or probed), a person past a dozen.
    if (last?.status === "limited") {
      const runs = ends.map((d) => ({
        startMs: d.atMs,
        end: d.status === "limited" ? "paused" : d.status,
        why: d.status === "limited" ? "usage-limit" : undefined,
      }));
      const streak = limitStreak(runs);
      if (streak >= MAX_LIMIT_TRIES)
        return need(
          "run-limit",
          "run: limit",
          `${streak} runs of ${step} in a row ended on the account's usage limit, the last with: ${last.reason ?? ""}. Free an account or wait for the reset, then answer "retry".`,
          `${streak} runs of ${step} in a row hit the usage limit`,
          { step, count: streak, reason: last.reason },
        );
      const limit = limitOf({ startMs: last.atMs, resetMs: last.resetMs });
      if (now < limit.until)
        return say({
          do: "wait",
          for: "limit",
          on: [step],
          until: limit.until,
          reason: `${step} hit the usage limit: ${last.reason ?? ""}; ${limit.how} at ${new Date(limit.until).toISOString()}`,
          facts: { ...about, how: limit.how },
        });
      why = `${step} hit the usage limit, and ${limit.how} now`;
    }
    // In sequence when the machine has no room for both: the recording ends, then the install or the build runs.
    if (heavy(step, state) && state.running?.includes("golden") && !state.room?.ok)
      return say({
        do: "wait",
        for: "step",
        on: ["golden"],
        reason: `${step} waits for production's recording to end: no room on this machine for both (${state.room?.why ?? "capacity not read"})`,
        facts: { ...about, room: state.room?.why ?? null },
      });
    const ended = ends.map((d) => ({ ...d, failed: d.status === "failed" }));
    return (
      failedTwice(step, ended, about) ??
      say({ do: "run", step, attempt: ends.length + 1, reason: why, facts: about })
    );
  }

  // ---- the inventory ---------------------------------------------------------------------------
  /**
   * The inventory (#1066) is the run's first step once the contract is confirmed, and it runs beside the setup
   * phases: the run loop starts it and does not wait (`BACKGROUND`), so repo-setup and the template go on meanwhile.
   * The plan, triage and porting need it: there the router waits for it, and two failures in a row park the question
   * there, with the last reason. Elsewhere a failure does not hold the setup up. Null = go on.
   */
  function inventory(needs = NEEDS_INVENTORY.has(phase)): RunDecision | null {
    if (!state.confirmed || phase === "done") return null;
    const ends = state.steps.inventory ?? [];
    const last = ends.at(-1);
    if (last?.status === "done") return null;
    const about = { inventory: last ? { at: last.atMs, status: last.status } : null };
    if (state.running?.includes("inventory"))
      return needs
        ? say({
            do: "wait",
            for: "step",
            on: ["inventory"],
            reason: `${phase} needs the inventory, which is running`,
            facts: about,
          })
        : null;
    const twice = failedTwice(
      "inventory",
      ends.map((d) => ({ ...d, failed: true })),
      about,
    );
    if (twice) return needs ? twice : null;
    return say({
      do: "run",
      step: "inventory",
      attempt: ends.length + 1,
      reason: last
        ? pausedTry("inventory", ends, ends.length - 1)
          ? "the last inventory was paused: it runs again"
          : `the last inventory failed: ${last.reason ?? ""}`
        : "the inventory did not run yet: it is the run's first step",
      facts: about,
    });
  }

  // ---- production's recording ------------------------------------------------------------------
  /**
   * Production is recorded once the plan names its pages (#1078), in the background (`BACKGROUND` in `run-loop.ts`):
   * the template, the conventions, the workflows, the transpiler and the scaffold go on beside it, and nothing after
   * them starts before it ended (`BESIDE_GOLDEN`). Its failures are counted as before, from the plan on: tried again,
   * then after two in a row the question is parked at once; the setup goes on beside it, and leaving the setup waits
   * on its answer. Null = go on.
   *
   * It is owed only to a run that started it: in reconcile, or with a start or an end on record since the plan. A run
   * that left reconcile before there was a recording (cut before #1078) goes on without one, as it did.
   */
  function golden(needs = !BESIDE_GOLDEN.has(phase), then = phase): RunDecision | null {
    if (!state.confirmed || phase === "done") return null;
    const planned = (state.steps.plan ?? []).filter((d) => d.status === "done").at(-1)?.atMs;
    // Sent back to reconcile: the plan is cut again first, and the recording follows the new one.
    if (planned === undefined || (phase === "reconcile" && planned < (state.phaseAtMs ?? 0)))
      return null;
    const ends = (state.steps.golden ?? []).filter((d) => d.atMs >= planned);
    const last = ends.at(-1);
    if (last?.status === "done") return null;
    const about = { golden: last ? { at: last.atMs, status: last.status } : null };
    if (state.running?.includes("golden"))
      return needs
        ? say({
            do: "wait",
            for: "step",
            on: ["golden"],
            reason: `${then} waits for production's recording, which is running: the pages are judged against it`,
            facts: about,
          })
        : null;
    const started = (state.stepStarts?.golden ?? Number.NEGATIVE_INFINITY) >= planned;
    if (phase !== "reconcile" && !ends.length && !started) return null;
    const twice = failedTwice(
      "golden",
      ends.map((d) => ({ ...d, failed: true })),
      about,
      planned,
    );
    // Its question is parked as soon as it is due; only waiting on it is left to where the recording is read.
    if (twice) return needs || twice.do !== "wait" ? twice : null;
    return say({
      do: "run",
      step: "golden",
      attempt: ends.length + 1,
      reason: last
        ? pausedTry("golden", ends, ends.length - 1)
          ? "the last recording of production was paused: it runs again"
          : `the last recording of production failed: ${last.reason ?? ""}`
        : started
          ? "production's recording was started and left no end: it is started again"
          : "the plan names its pages: production is recorded beside the rest of the setup",
      facts: about,
    });
  }

  // ---- shared by the phases that run code --------------------------------------------------------
  /**
   * A step dispatches or writes on the budget the contract states, and only the owner confirms it: a question
   * here would be answered by anyone with "retry" and change nothing.
   */
  function contract(): RunDecision {
    if (state.supervised)
      return need(
        "run-contract-supervised",
        "run: contract",
        `The run contract was confirmed as supervised (autonomy.mode): ${SUPERVISED}.`,
        "the run contract is supervised",
      );
    return say({
      do: "wait",
      for: "contract",
      on: ["autonomy.confirmedAt"],
      reason:
        'the run contract is not confirmed as autonomous: the owner confirms it in the hub, under "Contrato da execução" on the migration\'s overview',
      facts: {},
    });
  }
  /** Bounded as a page is: twice in a row, then a person, whose "retry" counts from its answer. Null = go on. */
  /** Was the `i`th try ended by a pause: a marker of its step at or after it, and before the next try. */
  function pausedTry(step: RunStep, ends: ReadonlyArray<{ atMs: number }>, i: number): boolean {
    const from = ends[i]?.atMs ?? Number.POSITIVE_INFINITY;
    const to = ends[i + 1]?.atMs ?? Number.POSITIVE_INFINITY;
    return (state.paused?.[step] ?? []).some((t) => t >= from && t < to);
  }
  function failedTwice(
    step: RunStep,
    ends: Array<{ atMs: number; failed: boolean; reason?: string }>,
    about: Record<string, unknown>,
    /** Where its questions are read from; absent = this visit of the phase. */
    from?: number,
  ): RunDecision | null {
    const blocks = `run: ${step}`;
    const q = asked(blocks, from);
    // A try that ended before the GitHub credential was answered for is what that question was about, not a failure.
    const since = Math.max(
      q?.status === "answered" && answer(q) === "retry" ? at(q) : 0,
      githubAnswered(),
    );
    let failed = 0;
    for (let i = ends.length - 1; i >= 0; i--) {
      const d = ends[i] as (typeof ends)[number];
      // A paused try is not a failure, and the count starts again after it, as after a try that went through.
      if (!d.failed || d.atMs < since || pausedTry(step, ends, i)) break;
      failed++;
    }
    if (failed < MAX_FAILED) return null;
    if (q?.status === "open")
      return waitFor([q.id], `${step} failed ${failed} times in a row`, about);
    if (q && answer(q) !== "retry")
      return say({
        do: "stop",
        why: "owner",
        reason: `${q.id} was answered "${q.answer}"`,
        facts: { question: q.id },
      });
    return park(
      "run-step-failed",
      blocks,
      `${step} failed ${failed} times in a row, the last with: ${ends.at(-1)?.reason ?? ""}. Fix what stops it, then answer "retry", or "stop".`,
      `${step} failed ${failed} times in a row`,
      ["retry", "stop"],
      about,
      "run",
      { step, count: failed, ...(ends.at(-1)?.reason ? { reason: ends.at(-1)?.reason } : {}) },
    );
  }
  /** Ends on the usage limit in a row, since the owner's last "retry" of `run: limit`: past a dozen, a person. */
  function limitStreak(
    runs: Array<{ startMs: number; stopMs?: number; end?: string; why?: string }>,
  ): number {
    const lq = asked("run: limit", 0);
    const since = lq?.status === "answered" && answer(lq) === "retry" ? at(lq) : 0;
    let streak = 0;
    // Loops that ran side by side met one limit: together they are one try of it.
    let from = Number.POSITIVE_INFINITY;
    for (const l of runs.filter((l) => l.startMs >= since).reverse()) {
      if (l.end !== "paused" || l.why !== "usage-limit") break;
      if ((l.stopMs ?? l.startMs) > from) continue;
      streak++;
      from = l.startMs;
    }
    return streak;
  }

  // ---- porting and the green build ----------------------------------------------------------------
  /**
   * `runPortingIn` until it says `ported`, by its record (`porting-end`): a wait for a person, the usage limit
   * and failures are read as a page loop's are. `then`: the phase after it; null = a person names it.
   */
  function porting(then: string): RunDecision {
    if (!state.confirmed) return contract();
    // Only this visit's: `ported` before `build-green` was entered says nothing of the build after a merge.
    const runs = sorted(
      state.porting.filter((r) => r.startMs >= (state.phaseAtMs ?? 0)),
      (r) => r.startMs,
      (r) => r.id,
    );
    const last = runs.at(-1);
    const about = {
      porting: last ? { id: last.id, end: last.end ?? null, why: last.why ?? null } : null,
    };
    const again = (reason: string, extra: Record<string, unknown> = {}): RunDecision => {
      // Beside production's recording only where a computer has room: the hub's own, or a joined one (`room.joined`).
      // The porters' previews build, and the recording's browsers already take memory; without room, it waits.
      const room = state.room;
      if (state.running?.includes("golden") && !room?.ok && !(room?.joined ?? 0))
        return say({
          do: "wait",
          for: "step",
          on: ["golden"],
          reason: `porting waits for production's recording to end: no computer has room for both (${room?.why ?? "capacity not read"})`,
          facts: { ...about, room: room?.why ?? null },
        });
      return say({
        do: "run",
        step: "porting",
        attempt: runs.length + 1,
        reason,
        facts: { ...about, ...extra },
      });
    };
    if (!last) return again("porting did not run in this phase yet");
    const ended = last.stopMs ?? last.startMs;
    if (last.end === "stop" && last.why === "ported") {
      // Ported beside the recording: every page's gate comes after it, so the run waits for it here.
      const gold = BESIDE_GOLDEN.has(phase) && !BESIDE_GOLDEN.has(then) ? golden(true, then) : null;
      if (gold) return gold;
      return say({
        do: "step",
        step: "phase",
        to: then,
        reason: `${last.id}: ${last.reason ?? ""}`,
        facts: about,
      });
    }
    // A wait for a person, or the owner's "no" to it: what moves it is an answer given after it ended, to a
    // question that was open then or that porting asked (its own are `porting: ...`).
    if (last.end === "waiting" || (last.end === "stop" && last.why === "owner")) {
      const its = questions.filter(
        (q) => last.questions?.includes(q.id) || q.blocks?.startsWith("porting:"),
      );
      const answered = its.find((q) => q.status === "answered" && at(q) > ended);
      if (answered)
        return again(`${answered.id} was answered after ${last.id} ended "${last.end}"`, {
          question: answered.id,
        });
      if (last.end === "stop")
        return say({
          do: "stop",
          why: "owner",
          reason: `porting stopped: ${last.reason ?? ""}`,
          facts: about,
        });
      const open = its.filter((q) => q.status === "open").map((q) => q.id);
      if (open.length)
        return waitFor(open, `porting waits for a person: ${last.reason ?? ""}`, about);
      return need(
        "run-porting-waiting",
        "run: porting",
        `Porting ended waiting (${last.reason ?? ""}) and no question of it is open. Look at ${last.id} in the step ledger.`,
        `${last.id} ended waiting with nothing to wait for`,
      );
    }
    // The account is out: the same rule as a page loop's, on porting's own record.
    if (last.end === "paused" && last.why === "usage-limit") {
      const streak = limitStreak(runs);
      if (streak >= MAX_LIMIT_TRIES)
        return need(
          "run-limit",
          "run: limit",
          `${streak} portings in a row ended on the account's usage limit, the last with: ${last.reason ?? ""}. Free an account or wait for the reset, then answer "retry".`,
          `${streak} portings in a row hit the usage limit`,
          { step: "porting", count: streak, reason: last.reason },
        );
      const limit = limitOf(last);
      const until = new Date(limit.until).toISOString();
      if (now < limit.until)
        return say({
          do: "wait",
          for: "limit",
          on: [last.id],
          until: limit.until,
          reason: `porting hit the usage limit: ${last.reason ?? ""}; ${limit.how} at ${until}`,
          facts: { ...about, until, how: limit.how },
        });
      return again(`porting hit the usage limit, and ${limit.how} now`, { until });
    }
    // A shutdown (`stopped`) or a kill (no end) goes on from the record; anything else ended without porting.
    const failed = (r: (typeof runs)[number]) =>
      r.end === "failed" ||
      r.end === "stuck" ||
      (r.end === "paused" && r.why !== "usage-limit" && r.why !== "stopped");
    const ends = runs.map((r) => ({
      atMs: r.stopMs ?? r.startMs,
      failed: failed(r),
      reason: r.reason,
    }));
    return (
      failedTwice("porting", ends, about) ??
      again(
        last.end === undefined
          ? `${last.id} ended without a record`
          : `${last.id} ended "${last.end}"${last.why ? ` (${last.why})` : ""}: ${last.reason ?? ""}`,
      )
    );
  }

  // ---- the pages ---------------------------------------------------------------------------
  /** The plan's pages in the order they are worked: the active milestone's, the others', then the rest by kind. */
  function pageOrder(): PlanPage[] {
    return pageOrderOf(state);
  }
  function unclosed(p: PlanPage, but: unknown): boolean {
    const scope = state.routes.state === "valid" ? state.routes.scope : null;
    return (
      p !== but &&
      p.status !== "done" &&
      p.status !== "skipped" &&
      (!scope || inScope(normPath(p.path), scope))
    );
  }
  /** The slice `first` opens: that page alone when it is the run's first, else every open page of its kind. */
  function sliceFrom(first: PlanPage | undefined): { slice?: string[] } {
    if (!first) return {};
    const before = new Set((state.slices ?? []).flat());
    const milestone = (p: PlanPage) =>
      state.milestones.find((m) => m.resolved.some((x) => normPath(x) === normPath(p.path)))?.id;
    const goesWith = (p: PlanPage) =>
      unclosed(p, null) &&
      !before.has(normPath(p.path)) &&
      rank(p, SLICE_ORDER) === rank(first, SLICE_ORDER) &&
      milestone(p) === milestone(first);
    return {
      slice: (before.size ? pageOrder().filter(goesWith) : [first]).map((p) => normPath(p.path)),
    };
  }

  function pages(): RunDecision {
    if (!state.confirmed && state.supervised) return contract();
    if (!state.confirmed)
      return need(
        "run-contract-unconfirmed",
        "run: contract",
        "The run contract is not confirmed (autonomy.mode autonomous with autonomy.confirmedAt), and the page loops do not start without it.",
        "the run contract is not confirmed",
      );
    const plan = state.plan;
    if (!plan)
      return need(
        "run-plan-missing",
        "run: plan",
        "There is no migration-plan.json, so there are no pages to close. Build it as the reconcile phase says.",
        "there is no migration plan",
      );
    if (!state.candidate)
      return candidate(
        "No candidate URL is recorded (parity.preview), so no page can be measured.",
        "no candidate URL is recorded",
      );
    if (state.routes.state === "invalid")
      return need(
        "run-routes-invalid",
        "run: routes",
        `routes.json is invalid: ${state.routes.reason}.`,
        "routes.json is invalid",
        { reason: state.routes.reason },
      );

    const scope = state.routes.state === "valid" ? state.routes.scope : null;
    const order = pageOrder();
    /**
     * Where the run goes once `row` is closed: the next open page. The milestone stays: it moves only once its
     * verification passed (`advance`), never on its last page closing.
     */
    const movesOn = (row: MigrationPlan["pages"][number]) => {
      const next = order.find((p) => unclosed(p, row));
      return { next: next ? normPath(next.path) : null };
    };
    // Cards the source drift or the owner's tasks filed: their round opens before any page, or a page closed meanwhile is never worked.
    const filed = filedRound(true);
    if (filed) return filed;
    // A verification that ended is acted on before any page: it may send closed pages back, or move on.
    if (state.verification?.next)
      return afterVerification(state.verification.next, (p) => unclosed(p, null));
    const act = state.milestones.find((m) => m.id === state.activeMilestone);
    const ofAct = new Set(act?.resolved.map(normPath) ?? []);
    /** A page of the last round opened runs its loop again: its loops from before it are that round's. */
    const opened = new Set(state.roundStart?.pages.map(normPath) ?? []);
    const openedAt = (page: string) => (opened.has(page) ? (state.roundStart?.atMs ?? 0) : 0);
    const loops = sorted(
      state.loops,
      (l) => l.startMs,
      (l) => l.id,
    );
    const open = questions.filter((q) => q.status === "open");
    let considered = 0;
    let atTarget = 0;
    const waitOn = new Set<string>();
    for (const row of order) {
      const page = normPath(row.path);
      // Past the active milestone's pages, with every one of them closed: its verification comes first.
      if (
        act &&
        !ofAct.has(page) &&
        !plan.pages.some((p) => ofAct.has(normPath(p.path)) && unclosed(p, null))
      )
        return (
          ownerAsk() ??
          driftAsk() ??
          goldenAsk() ??
          verify(`every page of the milestone ${act.id} is closed`)
        );
      if (scope && !inScope(page, scope)) {
        deferred.push({ page, reason: "outside the migration's routes" });
        continue;
      }
      considered++;
      if (row.status === "skipped") {
        deferred.push({ page, reason: "skipped in the plan" });
        continue;
      }
      const { target, reading } = state.measured[page] ?? { target: null, reading: null };
      /** A measurement newer than `since` that puts the page below its target. */
      const fellAfter = (since: number) =>
        reading && reading.score !== null && target !== null && reading.atMs > since
          ? fellIn(reading.runId, reading.score, target, measuredBelow(reading, target))
          : null;
      if (row.status === "done") {
        const c = row.closed;
        // The run loop's own `done` is a measurement, and a newer one overrules it. A person's `done` is a
        // decision (an accepted delta, content not yet live): it stays, and is said with the number.
        const fell = fellAfter(c ? Date.parse(c.measuredAt) : Number.NEGATIVE_INFINITY);
        if (fell && c && fell.run !== c.run)
          return say({
            do: "step",
            step: "reopen",
            page,
            reading: fell,
            to: c.from === "done" ? "code" : c.from,
            reason: `${page} was closed at ${c.score} in ${c.run}, and ${fell.run}, measured later, has it below its target: ${shortOf(fell)}`,
            facts: { page, closedIn: c.run, reading: fell },
          });
        if (fell && !c)
          deferred.push({
            page,
            reason: `done in the plan by hand, but ${fell.run} measures it below its target: ${shortOf(fell)}`,
          });
        else atTarget++;
        continue;
      }
      if (state.inHand?.includes(page)) {
        deferred.push({ page, reason: "its loop runs now" });
        continue;
      }
      // Someone else's page loop is on it, maybe started by hand: the run does not go past it.
      if (row.claim && !isExpired(row.claim, now))
        return say({
          do: "wait",
          for: "page",
          on: [row.claim.by],
          reason: `${row.claim.by} holds ${page}`,
          facts: { page, heartbeatAt: row.claim.heartbeatAt },
        });
      // Its slice was not ported yet: every page before it in the order is closed, or waits for a person.
      if (awaitsSlice(plan, state.slices ?? [], row))
        return say({
          do: "step",
          step: "phase",
          to: "porting",
          ...sliceFrom(row),
          reason: `${page} is the next page, and its components are not ported yet`,
          facts: { page },
        });
      const mine = loops.filter((l) => normPath(l.page) === page && l.startMs >= openedAt(page));
      const last = mine.at(-1);
      const about = {
        page,
        loop: last?.id ?? null,
        end: last?.end ?? null,
        why: last?.why ?? null,
        // Its first loop of a new round would otherwise read as its first loop of the last one, decided again.
        ...(openedAt(page) ? { round: state.roundStart?.round } : {}),
      };
      // The page loop's own verdict, written into the plan with the measurement behind it. A measurement
      // after it (another page's merge moved a shared component) that is below target runs the loop again.
      const fell = last?.end === "stop" && last.why === "target" && fellAfter(last.stopMs ?? 0);
      if (last?.end === "stop" && last.why === "target" && !fell) {
        if (
          !reading ||
          reading.score === null ||
          target === null ||
          belowTarget(reading, target).length
        )
          return need(
            "run-page-unproven",
            `run: page ${page}`,
            `The loop of ${page} stopped at its target (${last.reason ?? ""}), but its newest measurement (${reading ? `${reading.runId}: ${target === null ? reading.score : gapsText(belowTarget(reading, target))}` : "none"}) against the target ${target ?? "(none recorded)"} does not show it, so it is not written done. Measure it again, then answer "retry".`,
            `the loop of ${page} stopped at target, and no measurement on record shows it`,
          );
        return say({
          do: "step",
          step: "close",
          page,
          closed: {
            ...{ score: reading.score, target, run: reading.runId },
            ...{ measuredAt: new Date(reading.atMs).toISOString(), loop: last.id },
          },
          ...movesOn(row),
          reason: `the loop of ${page} stopped at its target: ${reading.runId} measured visual ${reading.groups.visual} of ${target}, behaviour and seo 100`,
          facts: { ...about, reading },
        });
      }
      // The account is out for every page, not only this one. Its end is a fact (the reset time on record) or
      // the clock (a probe), never "a later start": that record never changes, and a run started again by hand
      // after the limit lifted would wait on it for ever.
      const limit = last?.end === "paused" && last.why === "usage-limit" ? limitOf(last) : null;
      if (limit) {
        const streak = limitStreak(loops);
        if (streak >= MAX_LIMIT_TRIES)
          return need(
            "run-limit",
            "run: limit",
            `${streak} page loops in a row ended on the account's usage limit, the last with: ${last?.reason ?? ""}. Free an account or wait for the reset, then answer "retry".`,
            `${streak} page loops in a row hit the usage limit`,
            { count: streak, reason: last?.reason },
          );
      }
      if (limit && now < limit.until)
        return say({
          do: "wait",
          for: "limit",
          on: [last?.id as string],
          until: limit.until,
          reason: `the last page loop hit the usage limit: ${last?.reason ?? ""}; ${limit.how} at ${new Date(limit.until).toISOString()}`,
          facts: { ...about, until: new Date(limit.until).toISOString(), how: limit.how },
        });
      // A loop that ended on a question goes on once a question is answered after it. A stop can have left
      // one too ("measured nothing: retry?"): it is the page's to wait for, not a settled page.
      if (last?.end === "waiting" || last?.end === "stuck" || (last?.end === "stop" && !fell)) {
        // ponytail: any answer counts, not only this page's; a page whose own question is still open ends
        // its next loop at once, waiting again, and is then held here.
        // So does a budget raised after it stopped on the budget: a delegated run parks no question for that.
        const endedAt = last.stopMs ?? last.startMs;
        const answered =
          questions.some((q) => q.status === "answered" && at(q) > endedAt) ||
          (last.why === "budget" && (state.budgetRaisedAtMs ?? 0) > endedAt);
        if (!answered) {
          // What was parked while its loop ran is its loop's, but for what a page worked beside it parked; so is an
          // older one it waits for.
          const others = (q: Question) =>
            /^\//.test(q.page ?? q.blocks ?? "")
              ? normPath(q.page ?? q.blocks ?? "") !== page
              : loops.some((l) => normPath(l.page) !== page && l.questions?.includes(q.id));
          const left = open
            .filter((q) => last.questions?.includes(q.id) || (at(q) >= last.startMs && !others(q)))
            .map((q) => q.id);
          if (left.length) {
            for (const id of left) waitOn.add(id);
            deferred.push({ page, reason: `waits for ${left.join(", ")}` });
            continue;
          }
          if (last.end === "stop") {
            deferred.push({ page, reason: `its loop stopped (${last.why}): ${last.reason ?? ""}` });
            continue;
          }
          return need(
            "run-page-ended",
            `run: page ${page}`,
            `The loop of ${page} ended "${last.end}" (${last.reason ?? ""}) and no question of it is open. Look at ${last.id} in the step ledger.`,
            `the loop of ${page} ended "${last.end}" with nothing to wait for`,
          );
        }
      }
      const blocks = `run: page ${page}`;
      const q = asked(blocks, 0);
      const since = q?.status === "answered" && answer(q) === "retry" ? at(q) : 0;
      // A loop that lost its page's lease (`paused` with no `why`) counts as failed: run again at once it would
      // spin. One stopped by a shutdown (`why: stopped`) ends this process too, so it is only run again by a start.
      const failed = mine.filter(
        (l) => (l.end === "failed" || (l.end === "paused" && !l.why)) && l.startMs >= since,
      );
      if (failed.length >= MAX_FAILED) {
        if (q?.status === "open" && at(q) >= (last?.startMs ?? 0)) {
          waitOn.add(q.id);
          deferred.push({ page, reason: `waits for ${q.id}` });
          continue;
        }
        if (q?.status === "answered" && at(q) >= (last?.startMs ?? 0)) {
          deferred.push({ page, reason: `${q.id} was answered "${q.answer}"` });
          continue;
        }
        return park(
          "run-page-failed",
          blocks,
          `${failed.length} loops of ${page} failed or lost the page, the last with: ${last?.reason ?? ""}. Fix what stops it, then answer "retry", or "stop" to leave the page.`,
          `${failed.length} loops of ${page} failed in a row`,
          ["retry", "stop"],
          { ...about, failed: failed.map((l) => l.id) },
          "run",
          { count: failed.length, reason: last?.reason },
        );
      }
      // Beside another page only with an agent free for it, and never into a usage limit one of them just met.
      if (state.inHand?.length) {
        const out = loops.find(
          (l) => l.end === "paused" && l.why === "usage-limit" && limitOf(l).until > now,
        );
        if (out || state.inHand.length >= MAX_PAGES || !((state.seats ?? 0) > 0))
          return say({
            ...{ do: "wait", for: "page", on: state.inHand },
            reason: out
              ? `${page} is next, and the loop of ${out.page} met the usage limit`
              : `${page} is next, and the run has no agent free for one more page`,
            facts: { page },
          });
      }
      return say({
        do: "page",
        page,
        attempt: mine.length + 1,
        reason: !last
          ? `${page} is the next open page, and its loop never ran`
          : fell
            ? `${fell.run}, measured after the last loop of ${page} stopped at target, has it below its target: ${shortOf(fell)}`
            : limit
              ? `the last loop of ${page} hit the usage limit, and it is ${limit.how === "it resets" ? "past its reset time" : "time to try the limit again"}`
              : last.end === undefined
                ? `the last loop of ${page} ended without a record`
                : last.end === "waiting" || last.end === "stuck"
                  ? `a question was answered after the last loop of ${page} ended "${last.end}"`
                  : `the last loop of ${page} ended "${last.end}": ${last.reason ?? ""}`,
        facts: limit
          ? { ...about, until: new Date(limit.until).toISOString() }
          : fell
            ? { ...about, reading: fell }
            : about,
      });
    }
    if (waitOn.size)
      return waitFor([...waitOn].sort(), "every open page waits for a person", {
        atTarget,
        considered,
      });
    // An empty plan has every page at target: that is a run that compared nothing, not a finished one.
    if (!considered)
      return need(
        "run-no-pages",
        "run: pages",
        `The plan has no page${scope ? " inside the migration's routes" : ""}, so there is nothing to close.`,
        "no page to close",
      );
    const below = deferred.filter((d) => !/^outside/.test(d.reason)).map((d) => d.page);
    const short = below.length ? `; below target or left: ${below.join(", ")}` : "";
    return (
      ownerAsk() ??
      driftAsk() ??
      goldenAsk() ??
      verify(`every page of the plan is closed (${atTarget} of ${considered} at target${short})`)
    );
  }

  // ---- go-live --------------------------------------------------------------------------------------
  /**
   * `phases/parity.md`, "Go-live", in order: the go-live sources of this round (`runGoLiveSources`), the run's one
   * perf optimization (`runPerfOptimization`), then the gate and the hand-over (`runGoLive`). Each is read from its
   * own end; a try that ended nothing (killed, or it could not judge) is never a pass, and two in a row ask a
   * person. Cards send the run back to the fix loop in a new round, as a verification's do.
   */
  function goLive(): RunDecision {
    if (!state.confirmed) return contract();
    const g = state.goLive;
    const r = state.round;
    const blocked = github({ round: r });
    if (blocked) return blocked;
    // A round opened here, for the sources' cards: the fix loop works its pages, and verifies it before go-live.
    if (g.roundSincePhase && state.roundStart?.round === r)
      return say({
        do: "step",
        step: "phase",
        to: "fix",
        reason: `round ${r} was opened for the go-live sources' cards: the fix loop takes ${state.roundStart.pages.join(", ")}`,
        facts: { round: r },
      });
    // Between the go-live's steps is a round boundary too: an ask is read here, and its cards open a round.
    const between = filedRound(false) ?? ownerAsk() ?? driftAsk() ?? goldenAsk();
    if (between) return between;
    if (!state.candidate)
      return candidate(
        "No candidate URL is recorded (parity.preview), so nothing can be timed or swept before go-live.",
        "no candidate URL is recorded",
      );
    // The benchmark and the perf optimization time nothing on a server of this machine, and only a person can put
    // the candidate somewhere they can.
    if (devServer(state.candidate))
      return need(
        "run-golive-devserver",
        "run: go-live candidate",
        `The candidate ${state.candidate} is a dev server: the benchmark and the perf optimization cannot time it, so the go-live cannot be judged. Deploy the migration branch and record its URL as parity.preview in migration.json.`,
        `the candidate ${state.candidate} is a dev server`,
      );

    // ---- 1. the go-live sources of this round ----
    const src = g.sources;
    const about = { round: r, sources: src.atMs, tries: src.tries.length };
    const held = asked(heldBlocks(r), 0);
    const said = held?.status === "answered" ? answer(held) : null;
    if (said === "stop")
      return say({
        do: "stop",
        why: "owner",
        reason: `${held?.id} was answered "stop"`,
        facts: about,
      });
    if (said !== "advance") {
      if (held?.status === "open")
        return waitFor([held.id], `the go-live sources of round ${r} hold`, about);
      // A person's "retry" counts from its answer: what ended before it is what they were asked about.
      const since = said === "retry" && held ? at(held) : 0;
      // Counted from the GitHub credential's answer too; a judgement from before it still stands.
      const tries = src.tries.filter((t) => t.atMs >= Math.max(since, githubAnswered()));
      const next = src.next && (src.atMs ?? 0) >= since ? src.next : null;
      const holds = (why: string) =>
        park(
          "run-golive-held",
          heldBlocks(r),
          `${why}. Fix what holds it and answer "retry" to read the go-live sources again; answer "advance" to accept round ${r} as it is and go on to the perf optimization and \`parity readiness --cutover\`, which still judges every item; or "stop".`,
          why,
          ["retry", "advance", "stop"],
          { ...about, ...(held ? { unclear: held.id } : {}) },
        );
      const again = (why: string) =>
        say({
          do: "run",
          step: "go-live-sources",
          attempt: tries.length + 1,
          reason: why,
          facts: about,
        });
      if (!next) {
        const last = tries.at(-1);
        if (tries.length >= MAX_FAILED)
          return holds(
            `the go-live sources of round ${r} ended nothing ${tries.length} times in a row, the last ${last?.end}: ${last?.reason}`,
          );
        return again(
          last
            ? `the last go-live sources of round ${r} ended ${last.end}: ${last.reason}`
            : `the go-live sources of round ${r} did not run yet`,
        );
      }
      if (next.do === "round")
        return opensRound(next, `round ${r}'s go-live sources`, src.cards, about);
      if (next.do === "ask") {
        // A source's own question first: its answer is what moves that source, read again in the round.
        const own = questions.filter((q) => next.questions.includes(q.id));
        const answered = own.find((q) => q.status === "answered" && at(q) > (src.atMs ?? 0));
        if (answered) return again(`${answered.id} was answered "${answered.answer}"`);
        const open = own.filter((q) => q.status === "open").map((q) => q.id);
        if (open.length) return waitFor(open, next.reason, about);
        return holds(next.reason);
      }
    }

    // ---- 2. the one perf optimization of the run ----
    const perf = g.perf.at(-1);
    if (!perf || perf.status === "inconclusive")
      return perfOptimization("the go-live sources passed, and the run's one perf optimization");

    // ---- 3. the gate and the hand-over ----
    const ends = g.ends.filter((e) => e.atMs >= (state.phaseAtMs ?? 0));
    const last = ends.at(-1);
    const ga = { round: r, perf: perf.status, golive: last?.atMs ?? null };
    const gate = (why: string) =>
      say({ do: "run", step: "go-live", attempt: ends.length + 1, reason: why, facts: ga });
    if (!last) return gate(`the perf optimization ended ${perf.status}: the go-live gate is next`);
    if (last.status === "done")
      return say({ do: "step", step: "phase", to: "done", reason: last.reason, facts: ga });
    const no = last.questions.find((q) => q.answer && q.answer !== "done");
    if (no)
      return say({
        do: "stop",
        why: "owner",
        reason: `${no.id} (${no.item}) was answered "${no.answer}"`,
        facts: ga,
      });
    if (last.status === "waiting") {
      const cutover = "run: go-live cutover";
      const own = questions.filter(
        (q) => last.questions.some((x) => x.id === q.id) || q.blocks === cutover,
      );
      const answered = own.find((q) => q.status === "answered" && at(q) > last.atMs);
      if (answered?.blocks === cutover && answer(answered) === "stop")
        return say({
          do: "stop",
          why: "owner",
          reason: `${answered.id} was answered "stop"`,
          facts: ga,
        });
      if (answered) return gate(`${answered.id} was answered "${answered.answer}"`);
      const open = own.filter((q) => q.status === "open").map((q) => q.id);
      if (open.length) return waitFor(open, `go-live waits for a person: ${last.reason}`, ga);
      // Every hand-over answered, the cutover items not passing: they are recorded as the site switches over.
      return park(
        "run-cutover",
        cutover,
        `The go-live hand-over is answered, but \`parity readiness --cutover\` does not pass yet (${last.reason}). Record each cutover item with \`parity qa checklist record\` as the site switches over, until \`parity readiness --cutover\` exits 0 for this migration, then answer "retry"; or "stop".`,
        `go-live is ready, and only the cutover items hold it: ${last.reason}`,
        ["retry", "stop"],
        ga,
      );
    }
    // Not ready, not judged or failed: a try that did not go through.
    return (
      failedTwice(
        "go-live",
        ends.map((e) => ({ atMs: e.atMs, failed: e.status !== "waiting", reason: e.reason })),
        ga,
      ) ?? gate(`the last go-live ended ${last.status}: ${last.reason}`)
    );
  }

  /**
   * The run's one perf optimization, until it ends: a try that ended nothing twice in a row asks a person. `perfs`:
   * the ends it counts, an optimize run's round's alone.
   */
  function perfOptimization(first: string, perfs = state.goLive.perf): RunDecision {
    const perf = perfs.at(-1);
    const tries: Array<{ atMs: number; failed: boolean; reason?: string }> = [];
    for (const p of [...perfs].reverse()) {
      if (p.status !== "inconclusive") break;
      tries.unshift({ atMs: p.atMs, failed: true, reason: p.reason });
    }
    const pa = { round: state.round, perf: perf?.atMs ?? null };
    return (
      failedTwice("perf-optimization", tries, pa) ??
      say({
        do: "run",
        step: "perf-optimization",
        attempt: tries.length + 1,
        reason: perf
          ? `the perf optimization did not end: ${perf.reason}`
          : `${first} did not run yet`,
        facts: pa,
      })
    );
  }

  // ---- an optimize run's work ------------------------------------------------------------------------
  /**
   * The optimization of an optimize run (#1069): rounds of the go-live's perf optimization (`go-live-perf.ts`), one
   * cause each, in the rounds the run already has (`step: round`, `state.round`). It needs no candidate (production is
   * the page before) and no go-live source. After each round, in this order:
   *   - a round that measured nothing (`unmeasured`) stops the rounds as inconclusive: no number to go on;
   *   - the stops that are facts, each written with its numbers (`optimizeStop`);
   *   - else a kept round waits until its PR is merged into the run's branch, which the next round is cut from: a
   *     person merges it (the hub's own merge stands on a review and a QA this step does not run, `auto-merge.ts`);
   *   - then the next round.
   * Whatever stopped it, the final measurement says what is left of the kept rounds.
   */
  function optimization(): RunDecision {
    if (!state.confirmed) return contract();
    if (state.kind !== "optimize")
      return need(
        "run-phase-optimization",
        "run: phase optimization",
        `The phase optimization belongs to a run of kind optimize, and this one is ${state.kind ?? "of no recorded kind"}. Set state.phase to the right one.`,
        "the phase optimization in a run that is not an optimize run",
      );
    const blocked = github({ round: state.round });
    if (blocked) return blocked;
    const r = state.round;
    const o = state.optimize;
    const mine = state.goLive.perf.filter((p) => (p.round ?? 0) === r);
    const last = mine.at(-1);
    const toFinal = (stop: OptimizeStop): RunDecision =>
      say({
        ...{ do: "step", step: "phase", to: "final-measure", stop },
        reason: `the rounds ended: ${stop.reason}`,
        facts: { round: r, stop: stop.kind },
      });
    if (!last || last.status === "inconclusive") {
      // Before a round starts: a baseline at the target, or a budget spent, is not worked on.
      const stop = o && !last ? optimizeStop(o, null) : null;
      if (stop) return toFinal(stop);
      return perfOptimization("the baseline is measured, and this round's optimization", mine);
    }
    // The stops first: a kept PR waits for its merge only when another round is to be cut on top of it.
    const stop = o ? optimizeStop(o, last) : null;
    if (stop) return toFinal(stop);
    const ended = o?.rounds.filter((x) => x.round === r).at(-1);
    if (ended?.kept && ended.pr) {
      const blocks = `run: optimize merge r${r}`;
      const q = asked(blocks, last.atMs);
      const about = { round: r, pr: ended.pr };
      if (q?.status === "open") return waitFor([q.id], `PR ${ended.pr} is not merged yet`, about);
      const said = q && answer(q);
      if (said === "stop")
        return toFinal({
          kind: "owner",
          reason: `${q?.id} was answered "stop" with PR ${ended.pr} kept and not merged`,
          numbers: { round: r, pr: ended.pr },
        });
      if (said !== "merged")
        return park(
          "run-optimize-merge",
          blocks,
          `Round ${r} made the site faster without changing it on screen (${last.reason}). Merge PR ${ended.pr} into the run's branch and answer "merged": the next round is cut from that branch, so it builds on this one. Answer "stop" to end the rounds here; the final measurement still times this PR.`,
          `round ${r}'s PR ${ended.pr} is kept and waits for its merge`,
          ["merged", "stop"],
          { ...about, ...(q ? { unclear: q.id } : {}) },
        );
    }
    return say({
      ...{ do: "step", step: "round", round: r + 1, pages: o?.pages ?? [] },
      reason: `round ${r} ended ${last.status}: ${last.reason}; round ${r + 1} takes the costliest cause left`,
      facts: { round: r, perf: last.atMs },
    });
  }

  /**
   * Why the rounds end now, if they do, with the numbers it is decided on; null = one more round. `last`: the round
   * that just ended, null before one starts. A round that measured nothing is `inconclusive`, never one of the facts.
   */
  function optimizeStop(
    o: NonNullable<RunState["optimize"]>,
    last: { status: string; reason: string } | null,
  ): OptimizeStop | null {
    const b = o.budget;
    const ended = o.rounds;
    const now = ended.at(-1);
    if (last?.status === "unmeasured")
      return {
        kind: "inconclusive",
        reason: `round ${now?.round ?? state.round} measured nothing: ${last.reason}`,
        numbers: { round: now?.round ?? state.round },
      };
    const low = o.lowest;
    // With a page nobody measured, the target is not known to be reached: the rounds go on, and the other stops hold.
    if (low && low.score >= b.target && !low.notMeasured)
      return {
        kind: "target",
        reason: `every page reaches ${b.target}: the lowest is ${low.at} at ${low.score} (${low.from})`,
        numbers: { target: b.target, lowest: low.score, at: low.at, notMeasured: low.notMeasured },
      };
    // All that is missing is what no round measures: more rounds would spend on pages already at the target.
    const never = low?.neverMeasured ?? [];
    if (low && low.score >= b.target && low.notMeasured === never.length)
      return {
        kind: "inconclusive",
        reason: `every page measured reaches ${b.target} (the lowest is ${low.at} at ${low.score}, ${low.from}), and the baseline could not measure ${never.join(", ")}: no round will`,
        numbers: { target: b.target, lowest: low.score, at: low.at, notMeasured: low.notMeasured },
      };
    // `nothing` with no cause: the step found none left to try (`go-live-perf.ts`).
    if (now && now.status === "nothing" && !now.cause)
      return {
        kind: "exhausted",
        reason: `no cause is left that this mode may touch: ${last?.reason ?? ""}`,
        numbers: { rounds: ended.length, tried: ended.filter((x) => x.cause).length },
      };
    const two = ended.slice(-2);
    // An agent that failed changed nothing anyone could measure: that is no word on whether the site can gain more.
    const broke = two.filter((x) => x.status === "failed");
    if (two.length === 2 && two.every((x) => !x.kept) && broke.length)
      return {
        kind: "inconclusive",
        reason: `two rounds in a row kept nothing, and round ${broke.map((x) => x.round).join(" and ")} failed before anything was measured: ${last?.reason ?? ""}`,
        numbers: { rounds: two.map((x) => x.round).join(","), failed: broke.length },
      };
    if (two.length === 2 && two.every((x) => !x.kept))
      return {
        kind: "no-gain",
        reason: `rounds ${two.map((x) => `${x.round} (${x.status}${x.gain === null ? "" : `, ${x.gain.toFixed(1)}`})`).join(" and ")} kept nothing: no gain beyond the noise, or one that changed the page`,
        numbers: {
          rounds: two.map((x) => x.round).join(","),
          gains: two.map((x) => (x.gain === null ? "-" : x.gain.toFixed(1))).join(","),
        },
      };
    if (ended.length >= b.rounds)
      return {
        kind: "rounds",
        reason: `${ended.length} of the contract's ${b.rounds} rounds ran`,
        numbers: { rounds: ended.length, limit: b.rounds },
      };
    const minutes = Math.floor((state.now - (state.phaseAtMs ?? state.now)) / 60_000);
    if (minutes >= b.minutes)
      return {
        kind: "time",
        reason: `${minutes} of the contract's ${b.minutes} minutes went by`,
        numbers: { minutes, limit: b.minutes },
      };
    if (o.spentUsd >= b.usd)
      return {
        kind: "money",
        reason: `the rounds cost $${o.spentUsd.toFixed(2)} of the contract's $${b.usd}${o.unpriced ? ` (${o.unpriced} unpriced, counted at the agent's ceiling)` : ""}`,
        numbers: { usd: Number(o.spentUsd.toFixed(2)), limit: b.usd, unpriced: o.unpriced },
      };
    return null;
  }

  // ---- the round's verification ---------------------------------------------------------------------
  /**
   * `verifyRound` (`round-hunt.ts`) over the active milestone, or the whole plan with none. A try that did not
   * finish it (killed, or measured nothing) is never a pass: it runs again, and two in a row ask a person.
   */
  function verify(why: string): RunDecision {
    const tries = state.verification?.tries ?? [];
    const about = { round: state.round, milestone: state.activeMilestone, tries: tries.length };
    const last = tries.at(-1);
    return (
      github(about) ??
      failedTwice(
        "verification",
        tries.map((t) => ({ ...t, failed: true })),
        about,
      ) ??
      say({
        do: "run",
        step: "verification",
        attempt: tries.length + 1,
        reason: last ? `${why}; its last try ended ${last.end}: ${last.reason}` : why,
        facts: about,
      })
    );
  }
  // ---- the source drift an admin asked for in the hub ---------------------------------------------
  /**
   * The ask, read at a round boundary (every page of the round closed, or between the go-live's steps): while the
   * run goes it is the one writer of cards and state, so the reading is one of its steps. Null = none waiting.
   */
  function driftAsk(): RunDecision | null {
    const d = state.driftNow;
    if (!d?.asked) return null;
    const about = { round: state.round, ask: d.asked, tries: d.tries };
    return (
      github(about) ??
      say({
        do: "run",
        step: "drift-now",
        attempt: d.tries + 1,
        reason: `${d.asked} asked in the hub for the source's changes: read at the end of round ${state.round}`,
        facts: about,
      })
    );
  }
  /**
   * Production recorded again, as an admin asked, at the same boundary: no page's agent is at work there, so none
   * reads the recording while it is swapped. Null = none waiting.
   */
  function goldenAsk(): RunDecision | null {
    const g = state.goldenAgain;
    if (!g?.asked) return null;
    const about = { round: state.round, ask: g.asked, tries: g.tries };
    return (
      github(about) ??
      say({
        do: "run",
        step: "golden-again",
        attempt: g.tries + 1,
        reason: `${g.asked} asked in the hub for production to be recorded again: recorded at the end of round ${state.round}`,
        facts: about,
      })
    );
  }
  /** The owner's tasks nobody took, filed as cards at the same boundary. Null = none waiting. */
  function ownerAsk(): RunDecision | null {
    const t = state.ownerTasks;
    if (!t?.open.length) return null;
    const about = { round: state.round, tasks: t.open, tries: t.ends.length };
    return (
      github(about) ??
      failedTwice("owner-tasks", t.ends, about) ??
      say({
        do: "run",
        step: "owner-tasks",
        attempt: t.ends.length + 1,
        reason: `${t.open.length} task(s) of the owner nobody took: filed at the end of round ${state.round}`,
        facts: about,
      })
    );
  }
  /**
   * A round on the pages the source drift or the owner's tasks filed cards on, through the same path as the go-live sources' cards. A
   * verification that sent pages back too shares the round (two rounds in a row would leave the first one's pages
   * with no round of their own); one that moves on or waits on a person goes first, and this round follows.
   */
  function filedRound(afterVerification: boolean): RunDecision | null {
    const drift = state.driftNow?.filed;
    const tasks = state.ownerTasks?.filed;
    // A new recording of production: a round with no page of its own, whose verification measures every page again.
    const golden = state.goldenAgain?.recorded.length ? state.goldenAgain.recorded : null;
    if (!drift && !tasks && !golden) return null;
    const v = afterVerification ? state.verification : null;
    if (v?.next && v.next.do !== "round") return null;
    const sent = v?.next?.do === "round" ? v.next.pages : [];
    const pages = [...new Set([...(drift?.pages ?? []), ...(tasks?.pages ?? []), ...sent])].sort();
    const said = [
      ...(drift
        ? [
            `the source drift asked in the hub filed ${drift.cards.length} card(s) on ${drift.pages.join(", ")}`,
          ]
        : []),
      ...(tasks ? [`the owner sent ${tasks.ids.length} task(s) on ${tasks.pages.join(", ")}`] : []),
      ...(sent.length
        ? [`round ${state.round}'s verification sent back ${sent.join(", ")}`]
        : []),
      ...(golden
        ? [
            "production was recorded again: the round's verification measures every page against the new recording",
          ]
        : []),
    ];
    return opensRound(
      {
        ...{ round: state.round + 1, pages },
        ...(drift ? { drift: drift.ids } : {}),
        ...(tasks ? { tasks: tasks.ids } : {}),
        ...(golden ? { golden } : {}),
        reason: said.join(", and "),
      },
      drift
        ? "the source drift asked in the hub"
        : tasks
          ? "the owner's tasks"
          : "production's new recording",
      [...(drift?.cards ?? []), ...(tasks?.ids ?? []), ...(sent.length ? (v?.cards ?? []) : [])],
      { round: state.round, drift: drift?.ids, tasks: tasks?.ids, golden: golden ?? undefined },
      sent.length ? v?.runId : undefined,
      sent.length ? v?.fell : [],
    );
  }

  /**
   * A new round on `next.pages`. Each page sent back that is `done` is reopened first, or its old loop's "target"
   * would close it again. `by`: who sent them back, for the reasons.
   */
  function opensRound(
    next: {
      round: number;
      pages: string[];
      reason: string;
      drift?: string[];
      tasks?: string[];
      golden?: string[];
    },
    by: string,
    cards: string[],
    about: Record<string, unknown>,
    runId?: string,
    sentBack: Array<{ page: string; score: number; target: number; below?: GroupGap[] }> = [],
  ): RunDecision {
    for (const path of next.pages) {
      const row = state.plan?.pages.find((p) => normPath(p.path) === normPath(path));
      if (row?.status !== "done") continue;
      const page = normPath(row.path);
      const c = row.closed;
      if (!c) {
        deferred.push({ page, reason: `done in the plan by hand; ${by} sent it back` });
        continue;
      }
      const fell = sentBack.find((f) => normPath(f.page) === page);
      const to = c.from === "done" ? "code" : c.from;
      return say({
        ...{ do: "step", step: "reopen", page, to },
        ...(fell && runId
          ? {
              reading: {
                ...{ run: runId, score: fell.score, target: fell.target },
                ...(fell.below ? { below: fell.below } : {}),
              },
            }
          : { cards }),
        reason:
          fell && runId
            ? `${by.replace(/verification$/, "closing run")} ${runId} has ${page} below its target: ${shortOf(fell)}`
            : `${by} filed cards on ${page} (${cards.join(", ")})`,
        facts: { ...about, page },
      });
    }
    return say({
      ...{ do: "step", step: "round", round: next.round, pages: next.pages },
      ...(next.drift ? { drift: next.drift } : {}),
      ...(next.tasks ? { tasks: next.tasks } : {}),
      ...(next.golden ? { golden: next.golden } : {}),
      reason: next.reason,
      facts: about,
    });
  }

  /** What the ended verification of this round says: a new round on its pages, a person, or move on. */
  function afterVerification(
    next: NonNullable<NonNullable<RunState["verification"]>["next"]>,
    open: (p: MigrationPlan["pages"][number]) => boolean,
  ): RunDecision {
    const v = state.verification as NonNullable<RunState["verification"]>;
    const r = state.round;
    const about = { round: r, milestone: state.activeMilestone, next: next.do };
    if (next.do === "round")
      return opensRound(next, `round ${r}'s verification`, v.cards, about, v.runId, v.fell);
    if (next.do === "ask") {
      // Round-numbered: a later round's question is another one.
      const blocks = `run: verification r${r}`;
      const q = asked(blocks, 0);
      if (q?.status === "open") return waitFor([q.id], next.reason, about);
      const said = q && answer(q);
      if (said === "stop")
        return say({
          do: "stop",
          why: "owner",
          reason: `${q?.id} was answered "stop"`,
          facts: about,
        });
      if (said !== "advance")
        return park(
          "run-verification-held",
          blocks,
          `${next.reason}. Answer "advance" to accept round ${r} as it is and move on (to the next milestone, or the end of the fix loop), or "stop".`,
          next.reason,
          ["advance", "stop"],
          { ...about, ...(q ? { unclear: q.id } : {}) },
        );
    }
    // The next milestone in the owner's order with a page open; then the rest of the plan, as the site.
    const ms = state.milestones;
    const i = ms.findIndex((m) => m.id === state.activeMilestone);
    const pages = state.plan?.pages ?? [];
    const left = (paths: string[]) =>
      pages.some((p) => open(p) && paths.some((x) => normPath(x) === normPath(p.path)));
    const to =
      i < 0 ? undefined : [...ms.slice(i + 1), ...ms.slice(0, i)].find((m) => left(m.resolved));
    const rest = i >= 0 && !to && pages.some(open);
    if (to || rest)
      return say({
        ...{ do: "step", step: "advance", from: ms[i]?.id as string, to: to?.id ?? null },
        round: r + 1,
        reason: `${next.reason}; ${to ? `the milestone ${to.id} has pages open` : "the rest of the plan has pages open"}`,
        facts: about,
      });
    return say({
      do: "step",
      step: "phase",
      to: state.stackPrs ? "stack-review" : "go-live",
      reason: next.reason,
      facts: about,
    });
  }
}

/** A page's measured gaps as the record of its fall; null = it did not fall. */
const fellIn = (run: string, score: number, target: number, below: GroupGap[]) =>
  below.length ? { run, score, target, below } : null;
/** A fall recorded before the groups has only its one number. */
const shortOf = (f: { score: number; target: number; below?: GroupGap[] }) =>
  f.below?.length ? gapsText(f.below) : `${f.score} of ${f.target}`;

/** When a loop that ended on the usage limit may be tried again, and from what. */
function limitOf(l: Pick<PageLoopRun, "startMs" | "stopMs" | "resetMs">): {
  until: number;
  how: "it resets" | "it is probed";
} {
  const stopped = l.stopMs ?? l.startMs;
  return l.resetMs !== undefined && l.resetMs > stopped
    ? { until: l.resetMs, how: "it resets" }
    : { until: stopped + LIMIT_PROBE_MS, how: "it is probed" };
}
