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
 * by getting a line in `BY_CODE`, and losing its row in `BY_HAND`.
 */
import { normPath } from "../migrate/coverage.ts";
import { type MigrationPlan, type PageStatus, isExpired } from "../migrate/plan.ts";
import type { ParkInput, Question } from "../questions.ts";
import { type RoutesResolution, inScope } from "../scope/routes.ts";
import { sorted } from "./router.ts";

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
}

/** One discovery, from its `discovery-end` event. */
export interface DiscoveryRun {
  atMs: number;
  status: "discovered" | "waiting" | "failed";
  reason?: string;
  /** `waiting`: the question it parked for the owner. */
  question?: string;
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
  plan: MigrationPlan | null;
  /** The candidate's URL, where the page loop measures; null = none recorded. */
  candidate: string | null;
  /** In the owner's order, each with its plan pages in its own order. */
  milestones: Array<{ id: string; resolved: string[] }>;
  activeMilestone: string | null;
  routes: RoutesResolution;
  questions: Question[];
  loops: PageLoopRun[];
  /** Each discovery's end (`discovery-end`), oldest first. A discovery killed before its end left none. */
  discoveries: DiscoveryRun[];
  /**
   * By normalized path: the page's newest measurement (the ruler its loop stops on; `score: null` = no
   * usable verdict) and its target (its milestone's, else the contract's; null = none recorded).
   */
  measured: Record<
    string,
    { target: number | null; reading: { score: number | null; runId: string; atMs: number } | null }
  >;
  /** Another live run loop on this migration, by name; null = none. */
  leaseHeldBy: string | null;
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
} & (
  | { do: "step"; step: "phase"; to: string }
  | {
      do: "step";
      step: "close";
      page: string;
      /** What goes on the row as `closed`, but for who wrote it and when. */
      closed: { score: number; target: number; run: string; measuredAt: string; loop: string };
      /** The page the run goes to next, for `currentPage`; null = none open. */
      next: string | null;
      /** Every page of the active milestone is closed: the one it moves to (null = none left). */
      milestone?: { from: string; to: string | null };
    }
  | {
      do: "step";
      step: "reopen";
      page: string;
      /** The later measurement below the target. */
      reading: { run: string; score: number; target: number };
      to: PageStatus;
    }
  | { do: "page"; page: string; attempt: number }
  /** `runDiscovery`: scout maps the source, and code records what holds of its answer. */
  | { do: "discover"; attempt: number }
  | { do: "park"; question: ParkInput }
  | {
      do: "wait";
      /** `contract`: the owner confirms the run contract in the hub; nothing in the run can do it. */
      for: "answer" | "page" | "lease" | "limit" | "contract";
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
/** `phases/pages.md`, "Order": after the milestones, the rest of the site by kind. */
const KIND_ORDER = ["home", "plp", "pdp"];

/**
 * What a person does for each phase the hub cannot run yet, and where the run may go after it (the phase
 * machine of SKILL.md; a fork lists both sides, and the person names the one that applies).
 */
const BY_HAND: Record<string, { file: string; todo: string; next: string[]; issue?: string }> = {
  reconcile: {
    file: "reconcile.md",
    todo: "build or merge migration-plan.json with `parity migrate`, `parity plan merge` and `parity plan notes`",
    next: ["repo-setup"],
    issue: "#966",
  },
  "client-notes": {
    file: "reconcile.md",
    todo: "bring the client's notes into the plan with `parity plan notes`",
    next: ["repo-setup"],
    issue: "#966",
  },
  "repo-setup": {
    file: "repo-setup.md",
    todo: "create the target repository, turn its Actions off, and record its conventions with conventions.packageManager",
    next: ["template-bootstrap", "framework-upgrade"],
    issue: "#966",
  },
  "template-bootstrap": {
    file: "repo-setup.md",
    todo: "copy the target's starter theme into the repository",
    next: ["workflows"],
    issue: "#966",
  },
  workflows: {
    file: "workflows.md",
    todo: "scaffold the CI files (inactive) and set up the preview deploys",
    next: ["transpile"],
    issue: "#966",
  },
  transpile: {
    file: "transpile.md",
    todo: "pick the mechanical transpiler of the pair, if there is one, and record which row applied",
    next: ["migrate-script", "porting"],
    issue: "#966",
  },
  "migrate-script": {
    file: "porting.md",
    todo: "run the pair's migration script",
    next: ["build-green"],
    issue: "#966",
  },
  porting: {
    file: "porting.md",
    todo: "port each pending component of the plan",
    next: ["build-green"],
    issue: "#967",
  },
  "framework-upgrade": {
    file: "framework-upgrade.md",
    todo: "move the site to the framework's next major with the upstream script, and turn its report into cards",
    next: ["build-green", "content"],
  },
  "build-green": {
    file: "porting.md",
    todo: "get the target's build green",
    next: ["content", "framework-upgrade"],
    issue: "#967",
  },
  content: {
    file: "content.md",
    todo: "move the CMS content into the target's CMS branch",
    next: ["nav-strategy"],
  },
  catalog: {
    file: "catalog.md",
    todo: "move the product catalog to the target's commerce backend",
    next: ["porting"],
  },
  "nav-strategy": {
    file: "porting.md",
    todo: "decide SPA or full-reload navigation per route",
    next: ["triage"],
    issue: "#967",
  },
  "stack-review": {
    file: "triage-fix.md",
    todo: "review the stacked PRs and land the stack (the hub merges nothing)",
    next: ["done"],
  },
  "go-live": {
    file: "parity.md",
    todo: "run `parity readiness --cutover`, turn Actions back on, deploy for go-live with the owner's approval, and open the go-live PR",
    next: ["done"],
    issue: "#965 (g)",
  },
};

/**
 * The phases of the fix loop, which this router runs page by page. The verification sources an older plugin
 * saved as phases fold into it (SKILL.md, "Resuming a run saved in an old phase").
 */
const LOOP_PHASES = [
  "triage",
  "fix",
  "parity",
  "performance",
  "benchmark",
  "qa-sweep",
  "source-drift",
];

/** Where the run goes once discovery recorded the source (the phase machine of SKILL.md). */
const AFTER_DISCOVERY = "reconcile";

/** Every phase id this router answers for. A test holds it to the orchestrator's list. */
export const RUN_PHASES: readonly string[] = [
  "discovery",
  ...Object.keys(BY_HAND),
  ...LOOP_PHASES,
  "done",
];

export function runRoute(state: RunState): RunDecision {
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
    blocks: string,
    question: string,
    why: string,
    options: string[],
    extra: Record<string, unknown> = {},
    on = "run",
  ): RunDecision =>
    say({
      do: "park",
      reason: why,
      facts: { ...extra, blocks },
      question: { kind: "hard-stop", phase: on, question, options, applied: "blocked", blocks },
    });
  const waitFor = (ids: string[], why: string, extra: Record<string, unknown> = {}) =>
    say({ do: "wait", for: "answer", on: ids, reason: why, facts: extra });
  /** Something the run cannot go on without: ask, wait, and go on only after a "retry". */
  const need = (blocks: string, question: string, why: string): RunDecision => {
    const q = asked(blocks);
    if (q?.status === "open") return waitFor([q.id], why);
    if (q && answer(q) !== "retry")
      return say({
        do: "stop",
        why: "owner",
        reason: `${q.id} was answered "${q.answer}"`,
        facts: { question: q.id },
      });
    return park(blocks, `${question} Answer "retry" once it is done.`, why, ["retry", "stop"], {
      ...(q ? { retried: q.id } : {}),
    });
  };
  /** A phase that is done by hand: the person's answer is where the run goes next. */
  const byHand = (
    blocks: string,
    question: string,
    why: string,
    next: string[],
    since?: number,
    on = phase,
  ): RunDecision => {
    const q = asked(blocks, since);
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
      blocks,
      `${question} Answer ${choose} once it is done, or "stop".`,
      q ? `${why}; ${q.id} was answered "${q.answer}", which names no next phase` : why,
      [...next, "stop"],
      { next, ...(q ? { unclear: q.id } : {}) },
      on,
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

  // ---- the phase ---------------------------------------------------------------------------
  /** Phases with code. Adding one is a line here; its row leaves `BY_HAND`. */
  const BY_CODE: Record<string, () => RunDecision> = {
    done: () => say({ do: "stop", why: "done", reason: "the migration is done", facts: {} }),
    discovery: () => discovery(),
    ...Object.fromEntries(LOOP_PHASES.map((p) => [p, () => pages()])),
  };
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
    `run: phase ${phase}`,
    `The recorded phase "${phase}" is none the run knows (${RUN_PHASES.join(", ")}). Set state.phase to the right one.`,
    `the phase "${phase}" is unknown`,
  );

  // ---- discovery ---------------------------------------------------------------------------
  function discovery(): RunDecision {
    // Discovery dispatches scout, which spends the budget the contract states (`discovery.ts`), and only the
    // owner confirms it: a question here would be answered by anyone with "retry" and change nothing.
    if (!state.confirmed)
      return say({
        do: "wait",
        for: "contract",
        on: ["autonomy.confirmedAt"],
        reason:
          'the run contract is not confirmed as autonomous: the owner confirms it in the hub, under "Contrato da execução" on the migration\'s overview',
        facts: {},
      });
    // Only this visit's: a discovery from before the phase was set back to discovery is not this one's answer.
    const ends = state.discoveries.filter((d) => d.atMs >= (state.phaseAtMs ?? 0));
    const last = ends.at(-1);
    const about = { discovery: last ? { at: last.atMs, status: last.status } : null };
    if (last?.status === "discovered")
      return say({
        do: "step",
        step: "phase",
        to: AFTER_DISCOVERY,
        reason: "discovery recorded the source, the routes and the milestones",
        facts: about,
      });
    let why = !last
      ? "no discovery ran in this phase yet"
      : `the last discovery failed: ${last.reason ?? ""}`;
    if (last?.status === "waiting") {
      // The source gate is the owner's: the discovery parked it and goes on once it is answered.
      const q = last.question
        ? questions.find((x) => x.id === last.question)
        : questions.filter((x) => x.blocks === "discovery: source" && at(x) <= last.atMs).at(-1);
      if (!q || q.status === "open")
        return waitFor(
          q ? [q.id] : [],
          `discovery waits for the owner: ${last.reason ?? ""}`,
          about,
        );
      why = `${q.id} was answered "${q.answer}" after the last discovery parked it`;
    }
    // Bounded as a page is: twice in a row, then a person, whose "retry" counts from its answer.
    const q = asked("run: discovery");
    const since = q?.status === "answered" && answer(q) === "retry" ? at(q) : 0;
    let failed = 0;
    for (const d of [...ends].reverse()) {
      if (d.status !== "failed" || d.atMs < since) break;
      failed++;
    }
    if (failed >= MAX_FAILED) {
      if (q?.status === "open")
        return waitFor([q.id], `${failed} discoveries failed in a row`, about);
      if (q && answer(q) !== "retry")
        return say({
          do: "stop",
          why: "owner",
          reason: `${q.id} was answered "${q.answer}"`,
          facts: { question: q.id },
        });
      return park(
        "run: discovery",
        `${failed} discoveries in a row failed, the last with: ${last?.reason ?? ""}. Fix what stops it, then answer "retry", or "stop".`,
        `${failed} discoveries failed in a row`,
        ["retry", "stop"],
        about,
      );
    }
    return say({ do: "discover", attempt: ends.length + 1, reason: why, facts: about });
  }

  // ---- the pages, one at a time ------------------------------------------------------------
  function pages(): RunDecision {
    if (!state.confirmed)
      return need(
        "run: contract",
        "The run contract is not confirmed (autonomy.mode autonomous with autonomy.confirmedAt), and the page loops do not start without it.",
        "the run contract is not confirmed",
      );
    const plan = state.plan;
    if (!plan)
      return need(
        "run: plan",
        "There is no migration-plan.json, so there are no pages to close. Build it as the reconcile phase says.",
        "there is no migration plan",
      );
    if (!state.candidate)
      return need(
        "run: candidate",
        "No candidate URL is recorded (parity.preview), so no page can be measured.",
        "no candidate URL is recorded",
      );
    if (state.routes.state === "invalid")
      return need(
        "run: routes",
        `routes.json is invalid: ${state.routes.reason}.`,
        "routes.json is invalid",
      );

    const scope = state.routes.state === "valid" ? state.routes.scope : null;
    const byPath = new Map(plan.pages.map((p) => [normPath(p.path), p]));
    const order: MigrationPlan["pages"] = [];
    const add = (p: MigrationPlan["pages"][number] | undefined) => {
      if (p && !order.includes(p)) order.push(p);
    };
    // The active milestone first, then the others in the owner's order, then the rest of the site.
    const active = state.milestones.filter((m) => m.id === state.activeMilestone);
    for (const m of [...active, ...state.milestones.filter((m) => !active.includes(m))])
      for (const path of m.resolved) add(byPath.get(normPath(path)));
    const rank = (kind: string) =>
      KIND_ORDER.includes(kind) ? KIND_ORDER.indexOf(kind) : KIND_ORDER.length;
    for (const p of sorted(
      plan.pages,
      (p) => rank(p.kind),
      (p) => normPath(p.path),
    ))
      add(p);

    const unclosed = (p: MigrationPlan["pages"][number], but: unknown) =>
      p !== but &&
      p.status !== "done" &&
      p.status !== "skipped" &&
      (!scope || inScope(normPath(p.path), scope));
    /** Where the run goes once `row` is closed: the next open page, and the milestone if `row` was its last. */
    const movesOn = (row: MigrationPlan["pages"][number]) => {
      const next = order.find((p) => unclosed(p, row));
      const left = (m: { resolved: string[] }) =>
        m.resolved.some((path) => {
          const p = byPath.get(normPath(path));
          return !!p && unclosed(p, row);
        });
      const act = state.milestones.find((m) => m.id === state.activeMilestone);
      const to =
        act && !left(act)
          ? (state.milestones.find((m) => m !== act && left(m)) ?? null)
          : undefined;
      return {
        next: next ? normPath(next.path) : null,
        ...(act && to !== undefined ? { milestone: { from: act.id, to: to?.id ?? null } } : {}),
      };
    };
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
          ? reading.score < target
            ? { run: reading.runId, score: reading.score, target }
            : null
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
            reason: `${page} was closed at ${c.score} in ${c.run}, and ${fell.run}, measured later, has it at ${fell.score}, below its target ${fell.target}`,
            facts: { page, closedIn: c.run, reading: fell },
          });
        if (fell && !c)
          deferred.push({
            page,
            reason: `done in the plan by hand, but ${fell.run} measures it at ${fell.score}, below its target ${fell.target}`,
          });
        else atTarget++;
        continue;
      }
      // Someone's page loop is on it, maybe started by hand: one page at a time, so the run waits.
      if (row.claim && !isExpired(row.claim, now))
        return say({
          do: "wait",
          for: "page",
          on: [row.claim.by],
          reason: `${row.claim.by} holds ${page}`,
          facts: { page, heartbeatAt: row.claim.heartbeatAt },
        });
      const mine = loops.filter((l) => normPath(l.page) === page);
      const last = mine.at(-1);
      const about = {
        page,
        loop: last?.id ?? null,
        end: last?.end ?? null,
        why: last?.why ?? null,
      };
      // The page loop's own verdict, written into the plan with the measurement behind it. A measurement
      // after it (another page's merge moved a shared component) that is below target runs the loop again.
      const fell = last?.end === "stop" && last.why === "target" && fellAfter(last.stopMs ?? 0);
      if (last?.end === "stop" && last.why === "target" && !fell) {
        if (!reading || reading.score === null || target === null || reading.score < target)
          return need(
            `run: page ${page}`,
            `The loop of ${page} stopped at its target (${last.reason ?? ""}), but its newest measurement (${reading ? `${reading.runId}: ${reading.score}` : "none"}) against the target ${target ?? "(none recorded)"} does not show it, so it is not written done. Measure it again, then answer "retry".`,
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
          reason: `the loop of ${page} stopped at its target: ${reading.runId} measured ${reading.score}, at or above ${target}`,
          facts: { ...about, reading },
        });
      }
      // The account is out for every page, not only this one. Its end is a fact (the reset time on record) or
      // the clock (a probe), never "a later start": that record never changes, and a run started again by hand
      // after the limit lifted would wait on it for ever.
      const limit = last?.end === "paused" && last.why === "usage-limit" ? limitOf(last) : null;
      if (limit) {
        const lq = asked("run: limit", 0);
        const since = lq?.status === "answered" && answer(lq) === "retry" ? at(lq) : 0;
        let streak = 0;
        for (const l of loops.filter((l) => l.startMs >= since).reverse()) {
          if (l.end !== "paused" || l.why !== "usage-limit") break;
          streak++;
        }
        if (streak >= MAX_LIMIT_TRIES)
          return need(
            "run: limit",
            `${streak} page loops in a row ended on the account's usage limit, the last with: ${last?.reason ?? ""}. Free an account or wait for the reset, then answer "retry".`,
            `${streak} page loops in a row hit the usage limit`,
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
        const answered = questions.some(
          (q) => q.status === "answered" && at(q) > (last.stopMs ?? last.startMs),
        );
        if (!answered) {
          // One page at a time, so what was parked while its loop ran is its loop's.
          const left = open.filter((q) => at(q) >= last.startMs).map((q) => q.id);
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
          blocks,
          `${failed.length} loops of ${page} failed or lost the page, the last with: ${last?.reason ?? ""}. Fix what stops it, then answer "retry", or "stop" to leave the page.`,
          `${failed.length} loops of ${page} failed in a row`,
          ["retry", "stop"],
          { ...about, failed: failed.map((l) => l.id) },
        );
      }
      return say({
        do: "page",
        page,
        attempt: mine.length + 1,
        reason: !last
          ? `${page} is the next open page, and its loop never ran`
          : fell
            ? `${fell.run}, measured after the last loop of ${page} stopped at target, has it at ${fell.score}, below ${fell.target}`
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
        "run: pages",
        `The plan has no page${scope ? " inside the migration's routes" : ""}, so there is nothing to close.`,
        "no page to close",
      );
    // Answers from before the last page closed were about other pages.
    const closedAt = Math.max(state.phaseAtMs ?? 0, ...loops.map((l) => l.stopMs ?? 0));
    const below = deferred.filter((d) => !/^outside/.test(d.reason)).map((d) => d.page);
    const short = below.length ? `; below target or left: ${below.join(", ")}` : "";
    return byHand(
      "run: verification",
      `Every page of the plan is closed (${atTarget} of ${considered} at target${short}). The hub cannot run the round's verification yet (#965 f): run its sources and \`parity readiness\` as ${PHASES_DIR}/parity.md says, then go-live.`,
      `every page is closed (${atTarget}/${considered} at target), and the verification has no code yet`,
      ["go-live"],
      closedAt,
      "parity",
    );
  }
}

/** When a loop that ended on the usage limit may be tried again, and from what. */
function limitOf(l: PageLoopRun): { until: number; how: "it resets" | "it is probed" } {
  const stopped = l.stopMs ?? l.startMs;
  return l.resetMs !== undefined && l.resetMs > stopped
    ? { until: l.resetMs, how: "it resets" }
    : { until: stopped + LIMIT_PROBE_MS, how: "it is probed" };
}
