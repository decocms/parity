/**
 * The next step of ONE page's loop (triage → fix → review → re-measure), as a function of what is
 * recorded and what was measured (#905). It replaces the routing half of
 * `skills/migration-orchestrator/phases/triage-fix.md` and `parity.md`, which an LLM followed most of
 * the time.
 *
 * Pure: no I/O, no clock (`state.now`), no randomness, no model. One call returns ONE decision; the
 * caller carries it out, records it, and asks again with the new state. Asking again after every
 * start is what makes admission right: a capacity reading taken once per round is stale by the second
 * agent. `router-input.ts` builds the input from a `.parity/` directory.
 *
 * The input arrays may come in any order (the log has many writers), so everything is sorted first.
 * The one order that means something is a card's `route`.
 */
import { budgetVerdict } from "../commands/budget.ts";
import { type CapacityReport, capacityExitCode } from "../commands/capacity.ts";
import type { Stagnation } from "../commands/loop.ts";
import { planBatches } from "../commands/route-batch.ts";
import { normPath } from "../migrate/coverage.ts";
import { type GroupScores, type PageGroup, belowTarget, gapsText } from "../migrate/milestones.ts";
import { type MigrationPlan, isExpired, key, pagePlan } from "../migrate/plan.ts";
import type { ParkInput, Question } from "../questions.ts";
import {
  CAPABILITIES,
  type CapabilitiesResolution,
  type Capability,
} from "../scope/capabilities.ts";
import { type RoutesResolution, inScope } from "../scope/routes.ts";
import { AGENT_STALE_MS } from "./data.ts";
import { type Elsewhere, roomSomewhere } from "./machines.ts";
import type { QuestionCause, QuestionCode } from "./question-words.ts";
import type { QueueCard, RouteStep } from "./queue.ts";

/** SKILL.md "Reading a subagent reply": re-dispatch once, then stop guessing. Also bounds a command that could not run. */
const MAX_ATTEMPTS = 2;
/**
 * triage-fix.md, gates 3 / 3b / 3c: "max 2 cycles, then it escalates". Read as: the second refusal of a
 * card by one gate escalates it, unless every finding in it is new (`newFindings`). The cycle is meant to
 * stop a fixer that cannot fix what it was told; a judge that finds a second, real defect once the first
 * is fixed is the loop working, and one PR was stopped by exactly that.
 */
const MAX_GATE_CYCLES = 2;
/** Refusals by one gate of one card, however new each one's findings: the loop ends whatever a judge says. */
const MAX_JUDGE_REFUSALS = 4;
/** triage-fix.md, merge mode: "up to 5 per round". */
const MAX_CARDS_PER_ROUND = 5;
/** Issues of the measurement in one sentence, and in one decision's facts. The rest are counted. */
const MAX_NAMED = 5;
const MAX_LISTED = 20;

/** Closes a card whose defect neither its writer nor QA found. Nothing merges, so the candidate did not change. */
export const NOT_THERE = "not-reproduced";
/** The steps that produce the change; every other step of a route judges it. */
export const WRITERS = new Set(["fixer", "fallbacker", "perf-optimizer", "cms-writer", "porter"]);
/** Route steps an agent does; the rest are commands the hub runs itself. */
const JUDGE_AGENTS = new Set(["reviewer", "qa", "security"]);
/**
 * What reads the candidate itself, which a merge replaces under it. QA does when it judges a page, not a card's PR;
 * the last two read it as the base of a PR.
 */
const READS_CANDIDATE = new Set(
  "measure triager card-reviewer qa deterministic checkout-test".split(" "),
);
/** The full chain for a card with no route: "a default for missing data, not a classification". */
const DEFAULT_ROUTE = ["fixer", "build", "reviewer", "qa", "merge"];
/** Cheap before expensive, for the steps a `route-check` adds (it reports a set, not an order). */
const ADDED_ORDER = [
  "build",
  "gate",
  "deterministic",
  "reviewer",
  "qa",
  "security",
  "security-test",
  "login-test",
  "checkout-test",
  "benchmark",
];
const TRIAGE_STEPS = ["triager", "card-reviewer", "file-findings"];
const SEVERITY = ["critical", "high", "medium", "low"];

/** One execution of one step: an agent dispatch, or a command the hub ran. */
export interface RouterRun {
  id: string;
  /** The agent's name, or the command's: `build`, `gate`, `deterministic`, `route-check`, `merge`, `measure`, `file-findings`… */
  step: string;
  cards: string[];
  page?: string;
  component?: string;
  round?: number;
  startMs: number;
  stopMs?: number;
  /**
   * Absent = still running. `changes`: it ran and said no. `inconclusive`: it ran and judged nothing.
   * `unreported`: it stopped without a result, which is never read as success.
   */
  outcome?: "ok" | "changes" | "inconclusive" | "failed" | "lost" | "unreported";
  /** `route-check` only: the steps the policy floor still wants. */
  missing?: string[];
  /**
   * A refusal only: the keys of what it found (an id, or a file and rule), when the judge named every one.
   * Absent = free text, which cannot be told apart from the refusal before it.
   */
  findings?: string[];
  /** A writer's only: it ended well having changed nothing, because it found no defect. Its word, until QA looks. */
  noChange?: boolean;
  /** A writer's only: it was sent a refusal, and left the PR at the very commit that was refused. */
  stood?: boolean;
  /** Why it refused, or why it changed nothing, in its own words: for the person who has to decide between the two. */
  why?: string;
  /**
   * Started by a page loop of this process, and not ended: running by construction. No age makes it a ghost,
   * or a laptop that slept past `AGENT_STALE_MS` with a fixer open would start a second one on the same card.
   */
  own?: boolean;
}

export interface RouterCard extends QueueCard {
  mergedAtMs?: number;
  /** Its PR was closed without a merge: the work goes back to To do. */
  prClosed?: boolean;
  /** Steps `state.gates` shows resolved. They carry no time, so they only count while nothing was reworked. */
  recorded: string[];
}

/** What the migration has recorded. */
export interface RouterState {
  /** Epoch ms: the only clock the router sees. */
  now: number;
  page: string;
  /** Who runs this loop: a live lease on the page held by anyone else means wait. */
  worker: string;
  round: number;
  fixRounds: number | null;
  tokenLimit: number | null;
  maxParallel: number;
  /** The visual score this page must reach: its milestone's, else the contract's. The other groups: `groupTargets`. */
  target: number | null;
  /** `autonomy.confirmedAt` is set on an autonomous contract. */
  confirmed: boolean;
  /** `autonomy.decisions: "delegated"`. */
  delegated: boolean;
  stackPrs: boolean;
  /** What the hub's own merge requires of every PR, whatever its route (`auto-merge.ts`); absent or empty = a person merges. */
  mergeFloor?: string[][];
  fixMode: string;
  optimizeRound: number | null;
  plan: MigrationPlan;
  cards: RouterCard[];
  runs: RouterRun[];
  questions: Question[];
  decisions: Array<{ surface?: string; decision?: string; page?: string }>;
  routes: RoutesResolution;
  capabilities: CapabilitiesResolution;
  /**
   * Epoch ms of the last porting batch the hub merged with this page's components and without QA (`hub-merged`
   * with `qa`, `auto-merge.ts`). That merge was owed a QA of the page: until one passes, the page is not done.
   */
  qaOwedSince?: number | null;
  /** Epoch ms when production's recording took the place of another (`golden.replacedAt`); null or absent = never. */
  recordingReplacedAt?: number | null;
  /** What each triage of the page left for a person to decide, with its round (`findings-left-out`, kind `blocked`). */
  leftToOwner?: Array<{ round: number; reason: string }>;
}

/** What was measured. */
export interface RouterResults {
  /** The newest run that compared the page. `score: null` = it gave no usable verdict. */
  reading: {
    /** The average of `groups`: said, never compared with a target (`belowTarget` is). */
    score: number | null;
    groups: GroupScores;
    runId: string;
    atMs: number;
    /** The flow checks a run with no flow could not run (`PageReading.left`): the closing verification's. */
    left?: string[];
    /**
     * What it lists for the page, worst first, one per root cause, with the group each one costs. `cards`: those whose
     * finding names it.
     */
    issues?: Array<{
      id: string;
      group: PageGroup;
      summary: string;
      cards: string[];
      missingFromPlan?: string;
    }>;
    /** Ids of its `goLive` findings: in no page's score, so no work of this loop, and not in `issues`. */
    goLive?: string[];
    /** Ids of the page's findings the run set aside as production's own variation (#908): not in `issues`. */
    setAside?: string[];
    /** Links to pages the plan has as `pending`: out of the score and not in `issues` (`page-score.ts`, `waitingOn`). */
    waiting?: Array<{ id: string; waitsFor: string }>;
  } | null;
  stagnation: Stagnation;
  capacity: CapacityReport;
  /** The computers joined to the migration, for one more of that agent; null or absent = none (`machines.ts`). */
  elsewhere?: (agent: string) => Elsewhere | null;
  /** Tokens spent by the run; null = not measured. */
  tokensUsed: number | null;
}

interface Deferred {
  kind: "card" | "component";
  id: string;
  reason: string;
}

interface Work {
  page: string;
  round: number;
  /** The findings it works on (card ids). */
  cards: string[];
  /** Inputs by reference (`plan:`, `run:`, `card:`, `pr:`, `dispatch:`): the agent reads each datum from its home. */
  refs: string[];
  /** Work with the same key shares a worktree and never runs twice at once. */
  isolation: string;
  attempt: number;
}

export type Decision = {
  reason: string;
  /** The recorded facts that caused it, for the step ledger. */
  facts: Record<string, unknown>;
  /** Everything on this page the loop is NOT going to do now, with why. */
  deferred: Deferred[];
} & (
  | ({ do: "dispatch"; agent: string } & Work)
  | ({ do: "run"; step: string } & Work)
  | { do: "wait"; for: "agents" | "capacity" | "lease" | "answer"; on: string[] }
  | { do: "park"; question: ParkInput }
  | { do: "stop"; why: "target" | "budget" | "stagnant" | "nothing-measured" | "owner" }
);
// `Omit` on the union would collapse it to its common keys.
type Step = Decision extends infer D ? (D extends Decision ? Omit<D, "deferred"> : never) : never;

const NEVER = Number.NEGATIVE_INFINITY;
const latest = (xs: Array<number | undefined>) => Math.max(NEVER, ...xs.map((x) => x ?? NEVER));
export const idOf = (c: QueueCard) => c.id ?? c.title;
/** Has it a PR that is still its own? A closed one is not, nor one merged before the card was reopened. */
export const hasPr = (c: RouterCard) =>
  !!c.pr && !c.prClosed && (c.mergedAtMs === undefined || c.status === "done");

/** Sorted by `keys`, ties broken by content. Never by position: position is what the caller may shuffle. */
export function sorted<T>(xs: T[], ...keys: Array<(x: T) => string | number>): T[] {
  const all = [...keys, (x: T) => JSON.stringify(x)];
  return [...xs].sort((a, b) => {
    for (const k of all) {
      const [x, y] = [k(a), k(b)];
      if (x !== y) return x < y ? -1 : 1;
    }
    return 0;
  });
}

/**
 * Is the newest of these refusals (in order) about findings none of the earlier ones named? Only from the keys
 * the judges gave: a refusal without them, the newest or an earlier one, is read as the same finding again,
 * which is what the cycle count did before there were keys. No model compares the words: two wordings of one
 * defect would read as new, and the loop would spend its rounds on it.
 */
function newFindings(refusals: RouterRun[]): boolean {
  const last = refusals.at(-1);
  if (!last?.findings?.length) return false;
  const before = refusals.slice(0, -1);
  if (before.some((r) => !r.findings?.length)) return false;
  const seen = new Set(before.flatMap((r) => r.findings ?? []));
  return last.findings.every((f) => !seen.has(f));
}

/** A card names a path or a page kind; with neither, the pages that show its component own it. */
export const belongs = (c: QueueCard, p: MigrationPlan["pages"][number]) =>
  c.page !== undefined
    ? normPath(c.page) === normPath(p.path) || c.page === p.kind
    : (p.components ?? []).some((n) => c.component !== undefined && key(n) === key(c.component));

export function route(state: RouterState, results: RouterResults): Decision {
  const { plan, now } = state;
  const { reading, capacity, stagnation } = results;
  const page = normPath(state.page);
  const sheet = pagePlan(plan, state.page);
  const row = plan.pages.find((p) => normPath(p.path) === page);
  if (!sheet || !row) throw new Error(`the plan has no page ${state.page}`);

  const runs = sorted(
    state.runs,
    (r) => r.startMs,
    (r) => r.id,
  );
  const questions = sorted(
    state.questions,
    (q) => String(q.ts ?? ""),
    (q) => q.id,
  );
  // Past the bound it is a ghost: its process died and nobody wrote the stop.
  const running = (r: RouterRun) =>
    r.outcome === undefined && (r.own === true || now - r.startMs <= AGENT_STALE_MS);
  const live = runs.filter(running);
  const onPage = (r: RouterRun) => r.page === undefined || normPath(r.page) === page;
  const component = (name: string | undefined) =>
    name ? plan.components.find((c) => key(c.name) === key(name)) : undefined;
  // A card can be on several pages, and its PR can carry another page's card: the run that works on
  // it then has the page of the loop that started it, and it is work on this page all the same.
  const mine = state.cards.filter((c) => belongs(c, row));
  const prsHere = new Set(mine.flatMap((c) => (c.status !== "done" && hasPr(c) ? [c.pr] : [])));
  const cardsHere = new Set(
    [...mine, ...state.cards.filter((c) => c.pr && prsHere.has(c.pr))].map(idOf),
  );
  const liveHere = live.filter((r) => onPage(r) || r.cards.some((id) => cardsHere.has(id)));
  const round = Math.max(state.round, ...runs.filter(onPage).map((r) => r.round ?? 0));
  const tokens = budgetVerdict(state.tokenLimit, results.tokensUsed);

  const deferred: Deferred[] = [];
  const facts = {
    page,
    round,
    fixRounds: state.fixRounds,
    target: state.target,
    score: reading?.score ?? null,
    groups: reading?.groups ?? null,
    runId: reading?.runId ?? null,
    tokens,
    running: live.map((r) => r.id),
  };
  const say = (d: Step): Decision =>
    ({
      ...d,
      facts: { ...facts, ...d.facts },
      deferred: sorted(
        deferred,
        (x) => x.kind,
        (x) => x.id,
      ),
    }) as Decision;

  // ---- questions ---------------------------------------------------------------------------
  const asked = (blocks: string) => questions.filter((q) => q.blocks === blocks).at(-1);
  /** When a person answered "retry": attempts before it no longer count. */
  const retriedAt = (blocks: string) => {
    const q = asked(blocks);
    return q?.status === "answered" && q.answer?.trim().toLowerCase() === "retry"
      ? Date.parse(String(q.ts))
      : NEVER;
  };
  const park = (
    code: QuestionCode,
    blocks: string,
    question: string,
    why: string,
    options: string[],
    extra: Record<string, unknown> = {},
    kind = "judgement",
    cause?: QuestionCause,
  ): Step => ({
    do: "park",
    reason: why,
    facts: { ...extra, blocks },
    question: {
      ...{ code, kind, phase: "router", question, options, applied: "blocked", blocks, page },
      ...(cause ? { cause } : {}),
    },
  });
  /** Something the whole loop is stuck on: ask once, then wait for the answer (or stop, when there is a stop for it). */
  const ask = (
    code: QuestionCode,
    blocks: string,
    question: string,
    why: string,
    stop?: "budget" | "stagnant" | "nothing-measured",
    extra: Record<string, unknown> = {},
    cause?: QuestionCause,
  ): Decision => {
    const q = asked(blocks);
    if (!q || retriedAt(blocks) !== NEVER)
      return say(park(code, blocks, question, why, ["retry", "stop"], extra, "hard-stop", cause));
    if (stop)
      return say({ do: "stop", why: stop, reason: why, facts: { ...extra, question: q.id } });
    if (q.status === "open")
      return say({ do: "wait", for: "answer", on: [q.id], reason: why, facts: extra });
    return say({
      do: "stop",
      why: "owner",
      reason: `${q.id} was answered "${q.answer}"`,
      facts: extra,
    });
  };

  // ---- may this loop run at all -------------------------------------------------------------
  const guards: Array<[boolean, string, string]> = [
    [
      !state.confirmed,
      "run contract",
      "the run contract is not confirmed, and merging is one of its items",
    ],
    [
      state.stackPrs,
      "stack mode",
      "budget.stackPrs is set: nothing is merged, so there is nothing to re-measure",
    ],
    [
      state.fixMode !== "plugin",
      "fix mode",
      `qa.fixMode is ${state.fixMode}: the board's agent fixes the cards, not this loop`,
    ],
    [
      state.target === null,
      "score target",
      "no target score is recorded, so reaching it cannot be judged",
    ],
    [
      state.fixRounds === null,
      "round budget",
      "budget.fixRounds is not set, and a loop with no ceiling is not started",
    ],
    [state.routes.state === "invalid", "routes.json", "routes.json is invalid"],
    [state.capabilities.state === "invalid", "capabilities.json", "capabilities.json is invalid"],
    [
      state.routes.state === "valid" && !inScope(page, state.routes.scope),
      "route scope",
      `${page} is outside the migration's routes`,
    ],
  ];
  for (const [hit, what, why] of guards)
    if (hit)
      return ask(
        "page-guard",
        `page ${page}: ${what}`,
        `${why}. How should the loop for ${page} go on?`,
        why,
        undefined,
        {},
        { reason: why },
      );
  if (row.status === "skipped")
    return say({ do: "stop", why: "owner", reason: `${page} is skipped in the plan`, facts: {} });
  if (row.claim && row.claim.by !== state.worker && !isExpired(row.claim, now))
    return say({
      do: "wait",
      for: "lease",
      on: [row.claim.by],
      reason: `${row.claim.by} holds the page`,
      facts: { heartbeatAt: row.claim.heartbeatAt },
    });

  const waitForRuns = (reason: string) =>
    say({ do: "wait", for: "agents", on: liveHere.map((r) => r.id), reason, facts: {} });

  // Spent stops new work, never the work in flight: that is already paid for.
  if (tokens === "spent") {
    if (liveHere.length)
      return waitForRuns("the token budget is spent; the work in flight finishes first");
    return ask(
      "page-tokens",
      `budget.tokens ${state.tokenLimit}`,
      `The token budget is spent (${results.tokensUsed} of ${state.tokenLimit}). Raise budget.tokens?`,
      "the token budget is spent",
      "budget",
      { used: results.tokensUsed, limit: state.tokenLimit },
    );
  }
  // A measurement describes one version of the candidate: nothing starts or merges under it.
  if (liveHere.some((r) => r.step === "measure")) return waitForRuns("the page is being measured");

  // ---- the page's cards ---------------------------------------------------------------------
  const byPriority = (cards: RouterCard[]) =>
    sorted(
      cards,
      (c) => (c.from === "owner" ? 0 : 1),
      (c) => (SEVERITY.indexOf(c.severity ?? "") + SEVERITY.length + 1) % (SEVERITY.length + 1),
      (c) => -(component(c.component)?.reach ?? 0),
      idOf,
    );
  const all = byPriority(state.cards);
  const defer = (c: QueueCard, reason: string) =>
    deferred.push({ kind: "card", id: idOf(c), reason });
  const blocksOf = (c: QueueCard) => `card ${idOf(c)}`;
  // A reopened card starts over: what ran before its merge, or before it was closed as not there, is about the
  // previous finding.
  const sinceOf = (c: RouterCard) =>
    latest([
      c.status === "done" ? undefined : c.mergedAtMs,
      ...runs
        .filter((r) => r.step === NOT_THERE && r.outcome === "ok" && r.cards.includes(idOf(c)))
        .map((r) => r.stopMs),
      retriedAt(blocksOf(c)),
    ]);
  const runsOf = (c: RouterCard) =>
    runs.filter((r) => r.cards.includes(idOf(c)) && r.startMs >= sinceOf(c));
  const routeOf = (cards: RouterCard[]) => {
    const steps: string[] = [];
    for (const c of cards)
      for (const s of c.route?.length ? c.route.map((x: RouteStep) => x.step) : DEFAULT_ROUTE)
        if (!steps.includes(s)) steps.push(s);
    return steps;
  };
  const writerOf = (cards: RouterCard[]) => routeOf(cards).find((s) => WRITERS.has(s)) ?? "fixer";
  const merged = (c: RouterCard) =>
    c.status === "done" || runsOf(c).some((r) => r.step === "merge" && r.outcome === "ok");
  // A CMS write has no PR; for every other writer the PR is the proof, whatever its last line said.
  const cmsWrite = (c: RouterCard) =>
    runsOf(c).find((r) => r.step === "cms-writer" && r.outcome === "ok");
  // A PR whose every recorded writer failed is a leftover to continue from, not a change to judge.
  const delivered = (c: RouterCard) => {
    const w = runsOf(c).filter((r) => WRITERS.has(r.step) && r.outcome !== undefined);
    return !w.length || w.some((r) => r.outcome === "ok" || r.outcome === "unreported");
  };
  // No PR because there was nothing to fix. Not a failed attempt, and not an answer either: QA settles it.
  const claimOf = (c: RouterCard) => {
    const w = runsOf(c).filter((r) => WRITERS.has(r.step) && r.outcome === "ok");
    return !hasPr(c) && w.at(-1)?.noChange ? w.at(-1) : undefined;
  };
  const written = (c: RouterCard) =>
    (hasPr(c) && delivered(c)) ||
    (writerOf([c]) === "cms-writer" && cmsWrite(c) !== undefined) ||
    claimOf(c) !== undefined;

  const disabled = (agent: string): string | undefined => {
    if (state.capabilities.state === "invalid") return undefined; // refused above
    for (const id of Object.keys(CAPABILITIES) as Capability[]) {
      const cap = state.capabilities.capabilities[id];
      if (!cap.enabled && (CAPABILITIES[id].agents as readonly string[]).includes(agent))
        return `${agent} is off: capability ${id} (${cap.reason ?? "no reason recorded"})`;
    }
    return undefined;
  };
  /** Accepted by a person, or by the authority a person delegated: no agent is sent at it again. */
  const accepted = (c: QueueCard): string | undefined => {
    const r = component(c.component);
    if (r && ["as-is", "upgrade", "skipped", "vanished"].includes(r.status))
      return `${r.name} is ${r.status} in the plan`;
    const names = [c.id, c.component].flatMap((n) => (n ? [key(n)] : []));
    const d = state.decisions.find(
      (x) =>
        /^(as-is|upgrade)\b/i.test(x.decision ?? "") &&
        names.includes(key(x.surface ?? "")) &&
        (!x.page || normPath(x.page) === page),
    );
    return d ? `accepted: ${d.decision}` : undefined;
  };
  /** Also a question another writer parked, when its `blocks` names the card. */
  const openOn = (c: RouterCard) =>
    questions.find(
      (q) =>
        q.status === "open" &&
        (q.blocks === blocksOf(c) ||
          q.cards?.includes(idOf(c)) ||
          (q.blocks ?? "").split(/[\s,;]+/).includes(idOf(c))),
    );
  const heldBack = (c: RouterCard): string | undefined => {
    if (c.status === "deferred") return c.reason ?? "deferred with no reason recorded";
    const ok = accepted(c);
    if (ok) return ok;
    const own = asked(blocksOf(c));
    if (own?.status === "answered" && retriedAt(blocksOf(c)) === NEVER)
      return `${own.id} was answered "${own.answer}"`;
    const open = openOn(c);
    if (open) return `waiting for the answer to ${open.id}`;
    if (c.id?.split(":")[1] === "perf-optimization" && state.optimizeRound !== round)
      return "a perf optimization outside its one pre-go-live round";
    return disabled(writerOf([c]));
  };

  const open: RouterCard[] = [];
  for (const c of all) {
    if (merged(c)) continue;
    if (!belongs(c, row)) {
      // Another page's card is that page's to report; a card NO page owns would be reported by nobody.
      if (!plan.pages.some((p) => belongs(c, p)))
        defer(c, "no page of the plan owns it, so no page's loop will take it");
      continue;
    }
    const why = heldBack(c);
    if (why) defer(c, why);
    else open.push(c);
  }

  // ---- proposals: the first one that may start is the decision -------------------------------
  const liveAgents = live.filter(
    (r) =>
      WRITERS.has(r.step) ||
      JUDGE_AGENTS.has(r.step) ||
      r.step === "triager" ||
      r.step === "card-reviewer",
  );
  const holds: Array<{ for: "agents" | "capacity"; on: string[]; reason: string }> = [];
  const admitted = (agent: string): boolean => {
    // The first agent needs no check; an unreadable machine (exit 2) runs one at a time.
    if (!liveAgents.length) return true;
    const more = results.elsewhere?.(agent);
    if (more) {
      const live = liveAgents.length;
      const hubAdmits = () => capacityExitCode(capacity) === 0;
      if (roomSomewhere({ live, max: state.maxParallel, hubAdmits, more })) return true;
      holds.push({
        for: "capacity",
        on: liveAgents.map((r) => r.id),
        reason:
          live >= state.maxParallel + more.ceiling
            ? `${live} agents run, the ceiling is ${state.maxParallel} here and ${more.ceiling} on the joined computers`
            : `no computer has room for one more ${agent}. Here: ${capacity.advice}`,
      });
      return false;
    }
    if (liveAgents.length < state.maxParallel && capacityExitCode(capacity) === 0) return true;
    holds.push({
      for: "capacity",
      on: liveAgents.map((r) => r.id),
      reason:
        liveAgents.length >= state.maxParallel
          ? `${liveAgents.length} agents run, the ceiling is ${state.maxParallel}`
          : capacity.advice,
    });
    return false;
  };
  /** What a writer on these cards may touch: the component's row and its file; with no component, the page. */
  const touches = (cards: QueueCard[]) =>
    new Set(
      cards.flatMap((c) => {
        if (!c.component) return [`page:${c.page ? normPath(c.page) : page}`];
        const file = component(c.component)?.file;
        return [`component:${key(c.component)}`, ...(file ? [`file:${file}`] : [])];
      }),
    );
  const clash = (cards: RouterCard[]): RouterRun | undefined => {
    const mine = touches(cards);
    return live.find((r) => {
      if (!WRITERS.has(r.step)) return false;
      const theirs = touches([
        ...state.cards.filter((c) => r.cards.includes(idOf(c))),
        ...(r.component ? [{ title: "", status: "todo" as const, component: r.component }] : []),
      ]);
      // A writer that names no target could be anywhere.
      return !theirs.size || [...theirs].some((t) => mine.has(t));
    });
  };
  const work = (
    cards: RouterCard[],
    refs: string[],
    attempt: number,
    isolation?: string,
  ): Work => ({
    page,
    round,
    cards: cards.map(idOf),
    refs: [...cards.map((c) => `card:${idOf(c)}`), ...refs],
    isolation: isolation ?? [...touches(cards)].sort()[0] ?? `page:${page}`,
    attempt,
  });
  const write = (
    cards: RouterCard[],
    refs: string[],
    attempt: number,
    reason: string,
    extra: Record<string, unknown>,
  ): Step | null => {
    const other = clash(cards);
    if (other) {
      holds.push({
        for: "agents",
        on: [other.id],
        reason: `${other.id} is writing to the same component or file`,
      });
      return null;
    }
    return admitted(writerOf(cards))
      ? {
          do: "dispatch",
          agent: writerOf(cards),
          ...work(cards, refs, attempt),
          reason,
          facts: { ...extra },
        }
      : null;
  };
  const giveUp = (cards: RouterCard[], why: string, extra: Record<string, unknown>): Step => {
    // One question per card: each is accepted, deferred or retried on its own.
    const c = cards[0] as RouterCard;
    return park(
      "card-give-up",
      blocksOf(c),
      `Card ${idOf(c)} ("${c.title}"): ${why}. Retry it, accept it as it is, or defer it?`,
      why,
      ["retry", "as-is", "defer"],
      extra,
    );
  };

  /** The writer changed nothing and says it is right: the gate and it disagree on one commit, and neither will move. */
  const disagree = (
    cards: RouterCard[],
    no: RouterRun,
    sent: RouterRun[],
    pr: string | undefined,
  ): Step | null => {
    const w = sent.find((r) => r.stood && r.outcome === "ok");
    return w
      ? giveUp(
          cards,
          `${no.step} refused PR ${pr} (${no.why ?? "no reason recorded"}), and the ${w.step} sent to fix it changed nothing (${w.why ?? "it gave no reason"}), so the same commit is not judged again`,
          { step: no.step, verdict: no.id, stood: w.id },
        )
      : null;
  };

  /**
   * The next step of a change that exists: its gates in route order, the policy check, the merge.
   * `carried` is every card in the PR: another page's, or one accepted since, still decides which
   * gates the diff needs, but only `cards` are ever dispatched.
   */
  const advance = (cards: RouterCard[], carried: RouterCard[]): Step | null => {
    const lead = cards[0] as RouterCard;
    const pr = hasPr(lead) ? lead.pr : undefined;
    // Asked of every live run, not of `own`: a "retry" does not stop what is already running.
    if (live.some((r) => carried.some((c) => r.cards.includes(idOf(c))))) return null;
    // The cards share their runs, so a "retry" of one starts the count again for all: the others may
    // be deferred or still waiting for their own answer, and would keep the old count alive for ever.
    const since = latest(cards.map(sinceOf));
    const own = runs.filter(
      (r) => r.startMs >= since && carried.some((c) => runsOf(c).includes(r)),
    );
    const writes = own.filter(
      (r) =>
        WRITERS.has(r.step) &&
        // Nothing was written: every verdict on this commit stands, the refusal too.
        !r.stood &&
        (r.outcome === "ok" || (pr !== undefined && r.outcome === "unreported")),
    );
    const writtenAt = latest(writes.map((r) => r.stopMs));
    const after = own.filter((r) => r.startMs >= writtenAt);
    const refs = pr ? [`pr:${pr}`] : [];
    // `state.gates` has no time: after a rework it may speak of the diff before it. Counted over the
    // card's whole life, so a "retry" cannot bring an old approval back.
    const reworked =
      runs.filter((r) => WRITERS.has(r.step) && carried.some((c) => r.cards.includes(idOf(c))))
        .length > 1;
    const claim = claimOf(lead);
    // With no diff there is nothing to build, review or measure: only whether the defect is there.
    const steps = claim ? ["qa"] : routeOf(carried).filter((s) => !WRITERS.has(s) && s !== "merge");
    // A light route (a content card's) has no review, and the hub merges nothing without one: what its merge will
    // ask for is run here, or the run would stop to ask a person for a step an agent does.
    const owed = claim || pr === undefined ? [] : (state.mergeFloor ?? []);
    const added = [
      ...after.flatMap((r) => (r.step === "route-check" ? (r.missing ?? []) : [])),
      ...owed.flatMap((any) => (any.some((s) => steps.includes(s)) ? [] : any.slice(0, 1))),
    ];
    for (const s of sorted(
      [...new Set(added)],
      (x) => (ADDED_ORDER.indexOf(x) + ADDED_ORDER.length + 1) % (ADDED_ORDER.length + 1),
    ))
      if (!steps.includes(s)) steps.push(s);

    let passedAt = writtenAt;
    for (let i = 0; i < steps.length; i++) {
      const step = steps[i] as string;
      const tries = after.filter((r) => r.step === step);
      const last = tries.at(-1);
      if (
        last
          ? last.outcome === "ok"
          : !claim && !reworked && cards.every((c) => c.recorded.includes(step))
      ) {
        passedAt = Math.max(passedAt, last?.stopMs ?? NEVER);
        continue;
      }
      if (last?.outcome === "changes") {
        const refusals = own.filter((r) => r.step === step && r.outcome === "changes");
        const no = refusals.length;
        const fresh = newFindings(refusals);
        if (no >= MAX_GATE_CYCLES && (!fresh || no >= MAX_JUDGE_REFUSALS))
          return giveUp(
            cards,
            fresh
              ? `${step} asked for changes ${no} times, each for a new finding: the most one gate may`
              : `${step} asked for changes ${no} times`,
            { step, cycles: no, verdict: last.id, ...(fresh ? { cap: MAX_JUDGE_REFUSALS } : {}) },
          );
        const died = after.filter(
          (r) => WRITERS.has(r.step) && r.startMs >= (last.stopMs ?? NEVER),
        );
        const stuck = disagree(cards, last, died, pr);
        if (stuck) return stuck;
        if (died.length >= MAX_ATTEMPTS)
          return giveUp(
            cards,
            `the rework ${step} asked for ended without a result ${died.length} times`,
            { step, dispatches: died.map((r) => r.id) },
          );
        return write(
          cards,
          [...refs, `dispatch:${last.id}`, ...died.map((r) => `dispatch:${r.id}`)],
          died.length + 1,
          `${step} asked for changes`,
          { step, verdict: last.id, cycles: no },
        );
      }
      if (step === "deterministic" && last?.outcome === "inconclusive") {
        // Nothing was measured, and that is never a pass: the QA agent has to look.
        if (!steps.includes("qa")) steps.push("qa");
        continue;
      }
      if (tries.length >= MAX_ATTEMPTS)
        return giveUp(cards, `${step} gave no verdict in ${tries.length} attempts`, {
          step,
          dispatches: tries.map((r) => r.id),
        });
      const w = work(cards, [...refs, ...tries.map((r) => `dispatch:${r.id}`)], tries.length + 1);
      const reason = tries.length
        ? `${step} gave no verdict (${last?.outcome ?? "lost"})`
        : claim
          ? `${claim.step} changed nothing: QA says whether the defect is there`
          : `${step} is next on the route`;
      const facts = { step, ...(claim ? { noChange: claim.id } : {}) };
      if (!JUDGE_AGENTS.has(step)) return { do: "run", step, ...w, reason, facts };
      return admitted(step) ? { do: "dispatch", agent: step, ...w, reason, facts } : null;
    }
    if (claim) {
      const closes = after.filter((r) => r.step === NOT_THERE);
      if (closes.length >= MAX_ATTEMPTS)
        return giveUp(cards, `it could not be closed in ${closes.length} attempts`, {
          step: NOT_THERE,
        });
      return {
        do: "run",
        step: NOT_THERE,
        ...work(cards, [`dispatch:${claim.id}`], closes.length + 1),
        reason: "its writer found nothing to fix, and QA did not find the defect either",
        facts: {},
      };
    }
    if (pr === undefined) return null; // a CMS write: nothing to merge

    // Before EVERY merge the diff is held against the policy floor; what it lacks was added above.
    const checks = after.filter((r) => r.step === "route-check" && r.startMs >= passedAt);
    const check = checks.at(-1);
    if (check?.outcome !== "ok") {
      if (checks.length >= MAX_ATTEMPTS)
        return giveUp(cards, `route-check did not pass in ${checks.length} attempts`, {
          step: "route-check",
          missing: check?.missing ?? [],
        });
      return {
        do: "run",
        step: "route-check",
        ...work(cards, refs, checks.length + 1),
        reason: "every step of the route passed",
        facts: { steps },
      };
    }
    const merges = after.filter((r) => r.step === "merge");
    const conflict = merges.at(-1);
    if (conflict?.outcome === "changes") {
      // Its writer takes in what was merged meanwhile; every gate then judges the new head.
      const no = own.filter((r) => r.step === "merge" && r.outcome === "changes").length;
      const died = after.filter(
        (r) => WRITERS.has(r.step) && r.startMs >= (conflict.stopMs ?? NEVER),
      );
      const stuck = disagree(cards, conflict, died, pr);
      if (stuck) return stuck;
      if (no > MAX_ATTEMPTS || died.length >= MAX_ATTEMPTS)
        return giveUp(cards, `PR ${pr} conflicted with the base branch ${no} times`, {
          step: "merge",
          pr,
        });
      return write(
        cards,
        [...refs, `dispatch:${conflict.id}`, ...died.map((r) => `dispatch:${r.id}`)],
        died.length + 1,
        "its PR conflicts with what was merged meanwhile",
        { step: "merge", verdict: conflict.id, cycles: no },
      );
    }
    if (merges.length >= MAX_ATTEMPTS)
      return giveUp(cards, `the merge of PR ${pr} was refused ${merges.length} times`, {
        step: "merge",
        pr,
      });
    const merging = live.find((r) => r.step === "merge");
    if (merging) {
      holds.push({ for: "agents", on: [merging.id], reason: "one merge at a time" });
      return null;
    }
    // Pages are worked side by side: this merge would change the candidate another page is being read on. Only what
    // this process runs: a killed hub's measurement has no end until its page's next loop, which this one may precede.
    const reader = live.find(
      (r) =>
        r.own &&
        !liveHere.includes(r) &&
        READS_CANDIDATE.has(r.step) &&
        !(r.step === "qa" && r.cards.length),
    );
    if (reader) {
      holds.push({
        ...{ for: "agents", on: [reader.id] },
        reason: `${reader.step} reads the candidate for ${reader.page}, and a merge would change it`,
      });
      return null;
    }
    return {
      do: "run",
      step: "merge",
      ...work(cards, refs, merges.length + 1),
      reason: "approved for its route",
      facts: { steps, routeCheck: check.id },
    };
  };

  // Work that already has a change goes first: it is the closest to done.
  const units = new Map<string, RouterCard[]>();
  for (const c of open.filter(written)) {
    const unit = hasPr(c) ? `pr:${c.pr}` : `run:${(claimOf(c) ?? cmsWrite(c))?.id}`;
    units.set(unit, [...(units.get(unit) ?? []), c]);
  }
  for (const cards of units.values()) {
    const lead = cards[0] as RouterCard;
    const step = advance(cards, hasPr(lead) ? all.filter((c) => c.pr === lead.pr) : cards);
    if (step) return say(step);
  }

  /**
   * A component shown on several pages is one file: each page's triage files its defect, and two fixers would pay for
   * it twice and conflict. `write` holds the second while the first fixer runs; this, while its PR is open. What that
   * PR fixed, the second writer then says and QA confirms (`NOT_THERE`). Never behind a card that itself waits for a
   * person: that could last for days.
   */
  const fixedElsewhere = (c: RouterCard) =>
    component(c.component) &&
    state.cards.find(
      (x) =>
        x.page !== undefined &&
        x.page !== c.page &&
        key(x.component ?? "") === key(c.component ?? "") &&
        hasPr(x) &&
        !merged(x) &&
        !heldBack(x) &&
        delivered(x),
    );
  // This page's: the round is the whole run's, and the cards of a page worked beside it are not this page's five.
  const startedNow = new Set(
    runs
      .filter(
        (r) =>
          WRITERS.has(r.step) &&
          r.round === round &&
          (onPage(r) || r.cards.some((id) => cardsHere.has(id))),
      )
      .flatMap((r) => r.cards),
  );
  let waiting = 0;
  let room = MAX_CARDS_PER_ROUND - startedNow.size;
  const ready: RouterCard[] = [];
  for (const c of open.filter((x) => !written(x))) {
    const tries = runsOf(c).filter((r) => WRITERS.has(r.step));
    if (tries.some(running)) continue;
    if (tries.length >= MAX_ATTEMPTS)
      return say(
        giveUp([c], `${tries.length} dispatches ended with no PR`, {
          dispatches: tries.map((r) => r.id),
        }),
      );
    const other = tries.length ? undefined : fixedElsewhere(c);
    if (other) {
      holds.push({
        for: "agents",
        on: [`pr:${other.pr}`],
        reason: `${c.component} is being fixed by card ${idOf(other)} of ${other.page}`,
      });
      continue;
    }
    // The owner's task is no finding of a triage: the cap does not hold it, or a page at its target would close on it.
    if (!startedNow.has(idOf(c)) && c.from !== "owner" && room-- <= 0) {
      waiting++;
      defer(c, `over the ${MAX_CARDS_PER_ROUND} cards of round ${round}: it goes in the next one`);
    } else ready.push({ ...c, status: "todo" });
  }
  // Which cards share a writer is `parity route batch`'s rule, not a second one.
  const batches = planBatches(ready).batches;
  const started = new Set<string>();
  for (const c of ready) {
    if (started.has(idOf(c))) continue;
    const ids = batches.find((b) => b.cards.includes(idOf(c)))?.cards ?? [idOf(c)];
    const cards = ready.filter((x) => ids.includes(idOf(x)));
    for (const id of ids) started.add(id);
    const tries = runs.filter(
      (r) => WRITERS.has(r.step) && cards.some((x) => runsOf(x).includes(r)),
    );
    const step = write(
      cards,
      tries.map((r) => `dispatch:${r.id}`),
      tries.length + 1,
      tries.length ? "the last dispatch ended with no PR" : "an open card has no change yet",
      { severity: c.severity ?? null },
    );
    if (step) return say(step);
  }
  const held = holds[0];
  if (held)
    return say({
      do: "wait",
      for: held.for,
      on: held.on,
      reason: held.reason,
      facts: { slots: capacity.slots, limitedBy: capacity.limitedBy },
    });

  // ---- nothing left to fix: measure, then judge ----------------------------------------------
  const inTriage = (step: string) => runs.filter((r) => r.step === step && onPage(r));
  const filed = inTriage("file-findings").filter((r) => r.outcome === "ok");
  // `budget.fixRounds` is each page's. The round on record is the whole run's and only grows: read as the budget, the
  // first pages would spend it, and the rest of the site would stop with its defects found and nobody sent to fix them.
  const spentRounds = new Set(filed.map((r) => r.round)).size;
  if (liveHere.length) return waitForRuns("work on the page is in flight");
  /** Another page's `step`, in flight in this process: what is read of the candidate now waits for its end. */
  const behind = (step: string, reason: string) => {
    const r = live.find((x) => x.own && x.step === step);
    return r ? say({ do: "wait", for: "agents", on: [r.id], reason, facts: {} }) : null;
  };
  const merging = behind("merge", "another page's merge is changing the candidate");
  if (merging) return merging;

  // A step a person has to carry out (a merge): the change is not in the candidate yet, so a
  // measurement now would find the same defects and spend a round on them.
  const byHand = questions.filter(
    (q) =>
      q.status === "open" &&
      q.step &&
      (q.cards?.length
        ? state.cards.some(
            (c) => q.cards?.includes(idOf(c)) && cardsHere.has(idOf(c)) && !merged(c),
          )
        : q.page !== undefined && normPath(q.page) === page),
  );
  if (byHand.length)
    return say({
      do: "wait",
      for: "answer",
      on: byHand.map((q) => q.id),
      reason: `waiting for a person: ${byHand.map((q) => q.step).join(", ")}`,
      facts: {},
    });

  // Any merge counts, not only this page's: a fix to a shared component moves pages nobody touched.
  const siteAt = latest([
    ...state.cards.map((c) => c.mergedAtMs),
    ...runs
      .filter((r) => r.outcome === "ok" && (r.step === "merge" || r.step === "cms-writer"))
      .map((r) => r.stopMs),
  ]);
  // A new recording of production counts the same: what was measured and triaged against the old one proves nothing now.
  const candidateAt = latest([siteAt, state.recordingReplacedAt ?? undefined]);
  // The candidate is what the last triage saw, so its findings are on cards already: measuring and triaging it
  // again would pay for the same answer. Cards with no room this round are the exception: they need the next one.
  const left = mine.filter((c) => !merged(c));
  const parked = left.flatMap((c) => openOn(c) ?? []);
  const below = belowTarget(reading, state.target as number);
  const asTriaged =
    !waiting &&
    reading &&
    reading.atMs >= candidateAt &&
    below.length > 0 &&
    latest(filed.map((r) => r.startMs)) > candidateAt;
  if (asTriaged && parked.length) {
    const on = [...new Set(parked.map((q) => q.id))];
    return say({
      do: "wait",
      for: "answer",
      on,
      reason: `nothing changed since the last triage, and its open cards wait for the answer to ${on.join(", ")}`,
      facts: {},
    });
  }
  // What the measurement lists and no open card names. A merged card does not count: the issue outlived it.
  const bare = (reading?.issues ?? []).filter((i) => !left.some((c) => i.cards.includes(idOf(c))));
  const bareSaid = bare.length
    ? `the measurement lists ${bare.length} issue(s) that no open card names: ${bare
        .slice(0, MAX_NAMED)
        .map((i) => `${i.id} (${i.summary})`)
        .join("; ")}${bare.length > MAX_NAMED ? "; and more" : ""}`
    : "";
  // A triage that put nothing on the queue found nothing to do, or did not look: the two read the same.
  const lastFiled = filed.at(-1);
  const empties = filed.filter(
    (r) => r.startMs > candidateAt && !mine.some((c) => c.round === r.round),
  );
  const empty = lastFiled !== undefined && empties.includes(lastFiled);
  // Nobody is left to ask about a card. Either the cards are the whole story, and the page stays as it is, or
  // something was never put on one: that gets one more triage, and then a person.
  if (asTriaged && reading.score !== null && left.every(heldBack)) {
    const short = `the target was not reached: the page is at ${gapsText(below)}`;
    if (left.length && !(empty && bare.length)) {
      const decided = left.map((c) => `${idOf(c)} (${heldBack(c)})`).join(", ");
      return say({
        do: "stop",
        why: "owner",
        reason: `${short}, nothing changed since the last triage, and its open cards are settled: ${decided}${bareSaid && `; ${bareSaid}`}`,
        facts: { settled: left.map(idOf), issues: bare.slice(0, MAX_LISTED) },
      });
    }
    // Named by its round: after a "retry", one more empty triage asks again.
    const blocks = `page ${page}: empty triage of round ${lastFiled?.round}`;
    if (empty && empties.length >= MAX_ATTEMPTS && retriedAt(blocks) === NEVER) {
      const why = `${short}, and ${empties.length} triages of the unchanged page filed no card`;
      const spent = spentRounds >= (state.fixRounds as number);
      const rounds = new Set(empties.map((r) => r.round));
      const asks = [
        ...new Set((state.leftToOwner ?? []).filter((x) => rounds.has(x.round)).map((x) => x.reason)),
      ];
      const owners = `${asks.slice(0, MAX_NAMED).join("; ")}${asks.length > MAX_NAMED ? "; and more" : ""}`;
      return ask(
        "page-empty-triage",
        blocks,
        `${why}; ${owners && `it left to you: ${owners}; `}${bareSaid || "the measurement lists no issue on it either"}. Put what is missing on a card, or triage it again?${spent ? ` The ${state.fixRounds} fix rounds are spent: a retry needs a higher budget.fixRounds.` : ""}`,
        why,
        undefined,
        { triages: empties.map((r) => r.id), issues: bare.slice(0, MAX_LISTED) },
        owners ? { reason: owners } : undefined,
      );
    }
  }
  const changedAt = latest([candidateAt, ...filed.map((r) => r.stopMs)]);
  const fresh = reading && reading.atMs >= changedAt ? reading : null;
  // A group nothing judged is measured again like a page nothing judged, and after two tries a person is asked: never
  // a pass, and never a wait with no end. One with defects of its own beside it goes to triage first.
  const unread = fresh ? below.filter((g) => g.score === null) : [];
  if (fresh?.score == null || (unread.length > 0 && unread.length === below.length)) {
    const nothing =
      fresh?.score == null ? "nothing" : `no ${unread.map((g) => g.group).join(" or ")}`;
    const blocks = `page ${page}: measurement`;
    const since = Math.max(changedAt, retriedAt(blocks));
    const tries = runs.filter((r) => r.step === "measure" && onPage(r) && r.startMs >= since);
    const n = Math.max(tries.length, fresh && fresh.atMs >= since ? 1 : 0);
    const extra = { changedAt: changedAt === NEVER ? null : changedAt, attempts: n };
    if (n >= MAX_ATTEMPTS)
      return ask(
        "page-nothing-measured",
        blocks,
        `${n} measurements of ${page} measured ${nothing}. Fix the candidate or the instrument, then retry?`,
        `${n} measurements in a row measured ${nothing}`,
        "nothing-measured",
        extra,
        { count: n },
      );
    // One at a time: two would load the one candidate server, and each would read the other's slowness.
    const measuring = behind("measure", "another page is being measured");
    if (measuring) return measuring;
    return say({
      do: "run",
      step: "measure",
      ...work([], [`plan:${page}`], n + 1),
      reason: n
        ? `the last measurement measured ${nothing}`
        : reading
          ? "the page changed after its last measurement"
          : "the page was never measured",
      facts: extra,
    });
  }

  /**
   * The QA a porting batch's merge left to this page (`qaOwedSince`): QA judges the page as it is now, after the
   * last change, and a page at target is not done before it passes. A refusal or no verdict is a person's.
   * Null = nothing is owed, or it passed.
   */
  const pageQa = (): Decision | null => {
    if (state.qaOwedSince == null) return null;
    const blocks = `page ${page}: QA after porting`;
    // Not a new recording: the QA judged the site, which did not change, and the page is measured against the new one.
    const since = Math.max(
      ...[state.qaOwedSince, siteAt, retriedAt(blocks)],
      ...filed.map((r) => r.stopMs ?? NEVER),
    );
    const tries = runs.filter(
      (r) => r.step === "qa" && !r.cards.length && onPage(r) && r.startMs >= since,
    );
    if (tries.some((r) => r.outcome === "ok")) return null;
    if (tries.some((r) => r.outcome === undefined))
      return waitForRuns("QA judges the page the porting batch merged without it");
    const last = tries.at(-1);
    const extra = { qaOwedSince: state.qaOwedSince, dispatches: tries.map((r) => r.id) };
    if (last?.outcome === "changes")
      return ask(
        "page-qa-refused",
        blocks,
        `QA refused ${page} after the porting merge (dispatch ${last.id}): fix it and retry, or stop?`,
        `QA refused ${page}, which the porting batch was merged without`,
        undefined,
        extra,
      );
    if (tries.length >= MAX_ATTEMPTS)
      return ask(
        "page-qa-silent",
        blocks,
        `QA gave no verdict on ${page} in ${tries.length} attempts after the porting merge. Retry?`,
        `QA gave no verdict on ${page} in ${tries.length} attempts`,
        undefined,
        extra,
        { count: tries.length },
      );
    // Never null here: that would let the page stop at target with the QA it is owed not run.
    if (!admitted("qa"))
      return say({
        ...{ do: "wait", for: "capacity", on: liveAgents.map((r) => r.id) },
        reason: holds.at(-1)?.reason ?? capacity.advice,
        facts: extra,
      });
    return say({
      do: "dispatch",
      agent: "qa",
      ...work([], [`plan:${page}`, ...tries.map((r) => `dispatch:${r.id}`)], tries.length + 1),
      reason: "the porting batch was merged before QA could see the page: QA follows on the page",
      facts: extra,
    });
  };

  const target = state.target as number;
  const fixRounds = state.fixRounds as number;
  const leftOpen = () => {
    for (const t of sheet.tasks ?? [])
      if (t.disposition === "build" || t.disposition === "validate")
        deferred.push({
          kind: "component",
          id: t.name,
          reason:
            t.disposition === "build"
              ? `${t.status} in the plan: not built`
              : "no recorded verdict",
        });
  };
  // A triage of this measurement that began ends in its own round: a page worked beside this one can move the run's
  // round meanwhile, and the triage would be paid for again.
  const begun = inTriage("triager")
    .filter((r) => r.outcome === "ok" && r.startMs >= fresh.atMs)
    .at(-1)?.round;
  const next =
    begun !== undefined && !filed.some((r) => r.round === begun)
      ? begun
      : filed.some((r) => r.round === round)
        ? round + 1
        : round;
  const another = spentRounds < fixRounds && stagnation.verdict !== "stagnant";
  // At target with cards the round had no room for: they get their round while there is one.
  if (!below.length && !(waiting && another)) {
    const owed = pageQa();
    if (owed) return owed;
    leftOpen();
    return say({
      do: "stop",
      why: "target",
      // The loop walks no flow: what only a flow judges is left to the closing verification, and said to be.
      reason: `every group reaches its target (visual ${fresh.groups.visual} of ${target}, behaviour and seo 100)${fresh.left?.length ? `; no flow ran here, so the closing verification still has to judge ${fresh.left.join(", ")}` : ""}`,
      facts: {
        pageReady: sheet.ready,
        waiting,
        ...(fresh.left?.length ? { left: fresh.left } : {}),
      },
    });
  }
  if (spentRounds >= fixRounds) {
    leftOpen();
    const why = `the ${fixRounds} fix rounds are spent and the page is at ${gapsText(below) || "its target"}`;
    if (state.delegated) return say({ do: "stop", why: "budget", reason: why, facts: { next } });
    return ask(
      "page-fix-rounds",
      `page ${page}: budget.fixRounds ${fixRounds}`,
      `${why}. Raise the budget or accept it?`,
      why,
      "budget",
      { next },
    );
  }
  const stuck = `page ${page}: stagnant at round ${round}`;
  if (stagnation.verdict === "stagnant" && retriedAt(stuck) === NEVER) {
    leftOpen();
    const extra = { rounds: stagnation.rounds };
    if (state.delegated)
      return say({ do: "stop", why: "stagnant", reason: stagnation.reason, facts: extra });
    return ask(
      "page-stagnant",
      stuck,
      `${stagnation.reason}. ${page} is at ${gapsText(below) || "its target"}. Go on or stop here?`,
      stagnation.reason,
      "stagnant",
      extra,
    );
  }

  // ---- triage --------------------------------------------------------------------------------
  const triage = `page ${page}: triage of round ${next}`;
  // Each step answers for what was there when it started: a triage from before this measurement read an older page,
  // and its drafts are held as already fixed. So does a review of drafts that were written again after it.
  let after = fresh.atMs;
  for (const step of TRIAGE_STEPS) {
    const all = inTriage(step).filter((r) => r.round === next && r.startMs >= retriedAt(triage));
    const done = all.filter((r) => r.outcome === "ok" && r.startMs >= after).at(-1);
    if (done) {
      after = done.stopMs ?? done.startMs;
      continue;
    }
    // One that ended well on an older page is no failed attempt: it counts neither way.
    const tries = all.filter((r) => r.outcome !== "ok");
    if (tries.length >= MAX_ATTEMPTS)
      return ask(
        "page-step-silent",
        triage,
        `${step} gave no result in ${tries.length} attempts on ${page}. Retry?`,
        `${step} gave no result in ${tries.length} attempts`,
        undefined,
        { step, dispatches: tries.map((r) => r.id) },
        { step, count: tries.length },
      );
    const w = {
      ...work(
        [],
        [`plan:${page}`, `run:${fresh.runId}`, ...tries.map((r) => `dispatch:${r.id}`)],
        tries.length + 1,
      ),
      round: next,
    };
    const reason = below.length
      ? `below target: ${gapsText(below)}${empty ? `, and the last triage of this same page filed no card, with ${bare.length} measured issue(s) on none` : ""}`
      : `${waiting} cards had no room in round ${round}`;
    const issues = bare.slice(0, MAX_LISTED);
    const extra = {
      next,
      stagnation: stagnation.verdict,
      issues,
      below,
      ...(fresh.goLive?.length
        ? { goLive: fresh.goLive.slice(0, MAX_LISTED), goLiveCount: fresh.goLive.length }
        : {}),
      // The round's files are still the older triage's: its drafts, and the review that held them.
      ...(step === "triager" && all.at(-1)?.outcome === "ok" ? { startsOver: true } : {}),
      ...(fresh.setAside?.length
        ? { setAside: fresh.setAside.slice(0, MAX_LISTED), setAsideCount: fresh.setAside.length }
        : {}),
      ...(fresh.waiting?.length
        ? { waiting: fresh.waiting.slice(0, MAX_LISTED), waitingCount: fresh.waiting.length }
        : {}),
    };
    if (step === "file-findings") return say({ do: "run", step, ...w, reason, facts: extra });
    if (admitted(step)) return say({ do: "dispatch", agent: step, ...w, reason, facts: extra });
    break;
  }
  return say({
    do: "wait",
    for: "capacity",
    on: liveAgents.map((r) => r.id),
    reason: holds[0]?.reason ?? capacity.advice,
    facts: { slots: capacity.slots },
  });
}
