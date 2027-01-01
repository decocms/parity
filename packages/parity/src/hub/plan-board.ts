/**
 * The whole plan as the board's cards (#908): every step the run will take, in the order it takes them, each in the
 * lane its record puts it. Under V1 the hub conducts the plan, so the plan IS the work: a board that showed only what
 * an agent is on now read as "planning mapped one task".
 *
 * Nothing here decides anything. The order comes from the routers' own code: the phases and their steps from
 * `runOutline` (the tables `runRoute` walks), the components in porting's scope order (`loadPorting`, which
 * `routePorting` picks from), the pages from `pageOrderOf`. "Next" is what `runRoute` (and, in porting,
 * `routePorting`) answers on the same record, never a guess of our own. What no record can say yet (how many fix
 * rounds a page will need) is not invented: the page's cards say what they wait for instead.
 *
 * Pure but for `loadPlanBoard`, which reads the record the run loop reads.
 */
import { normPath } from "../migrate/coverage.ts";
import { groupsSaid, measuredBelow } from "../migrate/milestones.ts";
import type { PlanPage } from "../migrate/plan.ts";
import { type PortingInput, loadPorting } from "./porting-input.ts";
import { type PortingDecision, routePorting } from "./porting-router.ts";
import { loadRunInput } from "./run-router-input.ts";
import {
  type RunDecision,
  type RunState,
  type RunStep,
  STEP_ENDS,
  pageOrderOf,
  runOutline,
  runRoute,
} from "./run-router.ts";
import { goesAlone, toPort } from "./slices.ts";

export type PlanLane = "done" | "in_review" | "doing" | "todo";
/** The board's filter by kind of task (`preparar`, `componente`, `página/QA`, `correção`, `publicação`). */
export type PlanKind = "setup" | "component" | "page" | "fix" | "golive";

export interface PlanCard {
  /** Stable and raw: `step:plan`, `component:<name>`, `page:<path>:qa`. Shown under details, never as the title. */
  id: string;
  kind: PlanKind;
  /** The step's code name (`plan`, `port`, `measure`, `qa`, `fix`, `gate`, `review`, `merge`, `build`…): the screen words it. */
  step: string;
  /** The component's name or the page's path: the raw id of what the card is about. */
  subject?: string;
  /** The plan's own words for it where it has them: a component's `role`, a page's `kind`. */
  role?: string;
  lane: PlanLane;
  /** Its place in the run, from 0: "A fazer" is read in this order. */
  order: number;
  /** What the router would run next on this record. */
  next?: boolean;
  /** The agent role that does it (`porter`, `qa`, …), working now only when `working`. */
  agent?: string;
  working?: boolean;
  /** What it waits for: other cards' ids. */
  waits?: string[];
  /** Landed and not done: what is missing (`merge`: the batch's PR; `page-qa`: QA on its pages). */
  missing?: "merge" | "page-qa";
  /** `failed`: its last try failed and the run tries again or asks; `waiting`: its step waits on a person. */
  status?: "failed" | "waiting";
  /** The group it is drawn in: `setup`, `components`, a page's path, `golive`. */
  group: string;
  pages?: string[];
  pr?: number;
  /** A component the plan set aside (skipped, gone from production): only with "show skipped". */
  hidden?: boolean;
  /** A page's newest reading and its target, when there is one. */
  score?: number | null;
  target?: number | null;
  /** The groups of `score`, in words (`groupsSaid`). */
  said?: string;
}

export interface PlanBoard {
  /** `none`: no plan yet, so no page or component is known; the setup's steps still are. `empty`: it maps nothing. */
  plan: "ok" | "none" | "empty";
  phase: string | null;
  cards: PlanCard[];
  /** What the router answers now, in its own terms: `run`/`page` also mark a card `next`. */
  decision: {
    do: string;
    step?: string;
    page?: string;
    component?: string;
    for?: string;
    reason: string;
  } | null;
  /** While porting runs: how many components of its scope are done, and which are being written now. */
  porting: { done: number; total: number; writing: string[] } | null;
}

/** The agent each step dispatches, where it dispatches one (the rest are code the hub runs itself). */
const AGENT: Partial<Record<string, string>> = {
  discovery: "scout",
  conventions: "scout",
  "nav-strategy": "spa-strategist",
  workflows: "deployer",
  scaffold: "builder",
  build: "builder",
  content: "cms-writer",
  catalog: "catalog-migrator",
  port: "porter",
  review: "reviewer",
  qa: "qa",
  fix: "fixer",
  "go-live-sources": "hunter",
  "perf-optimization": "perf-optimizer",
};

/** The steps after the pages (`phases/parity.md`, "Go-live", and the verification that closes a round). */
const GO_LIVE: RunStep[] = ["verification", "go-live-sources", "perf-optimization", "go-live"];
/** The steps of one page's loop (`router.ts`): measured, judged by QA, its fixes, and closed at its target. */
const PAGE_STEPS = ["measure", "qa", "fix", "gate"] as const;
const PAGE_PHASES = new Set([
  "triage",
  "fix",
  "parity",
  "performance",
  "benchmark",
  "qa-sweep",
  "source-drift",
]);

export interface PlanBoardInput {
  run: RunState;
  /** Null when porting's scope cannot be read (no plan): the plan's own component order stands in. */
  porting: PortingInput | null;
  /** The run loop holds the lease now: a started step with no end is being done, not stopped. */
  live: boolean;
}

export function planBoard({ run, porting, live }: PlanBoardInput): PlanBoard {
  const phase = run.phase;
  const outline = runOutline(run);
  const cards: PlanCard[] = [];
  const push = (c: Omit<PlanCard, "order">) => cards.push({ ...c, order: cards.length });
  const at = phase ? outline.findIndex((o) => o.phase === phase) : 0;
  const pastSetup =
    phase !== null && (PAGE_PHASES.has(phase) || phase === "go-live" || phase === "done");

  // ---- the setup --------------------------------------------------------------------------------
  const seen = new Set<string>();
  const stepLane = (
    step: RunStep,
    past: boolean,
  ): Pick<PlanCard, "lane" | "status" | "working"> => {
    const ends =
      (run.steps as Record<string, Array<{ atMs: number; status: string }> | undefined>)[step] ??
      [];
    const last = ends.at(-1);
    const started = run.stepStarts?.[step];
    if (started !== undefined && (!last || started > last.atMs))
      return live ? { lane: "doing", working: true } : { lane: "todo" };
    if (last?.status === "done") return { lane: "done" };
    if (past) return { lane: "done" };
    if (last?.status === "waiting" || last?.status === "limited")
      return { lane: "todo", status: "waiting" };
    if (last) return { lane: "todo", status: "failed" };
    return { lane: "todo" };
  };
  outline.forEach((o, i) => {
    const past = pastSetup || (at >= 0 && i < at);
    for (const step of o.steps) {
      if (step === "porting") {
        if (!seen.has("porting")) components(past);
        seen.add("porting");
        continue;
      }
      if (seen.has(step)) continue;
      seen.add(step);
      push({
        id: `step:${step}`,
        kind: "setup",
        step,
        group: "setup",
        agent: AGENT[step],
        ...stepLane(step, past),
      });
    }
    // The green build is porting's own (`BY_PORTING`): the install and the build of what landed, one card.
    if (o.phase === "build-green")
      push({
        id: "step:build",
        kind: "setup",
        step: "build",
        group: "setup",
        agent: "builder",
        ...(past
          ? { lane: "done" }
          : phase === "build-green"
            ? live
              ? { lane: "doing", working: true }
              : { lane: "todo" }
            : { lane: "todo" }),
      });
  });
  if (!seen.has("porting")) components(pastSetup);
  // A phase's steps are asked of the record as it is now, and some drop a step once it went through (`reconcile`
  // lists the target repository only while the inventory runs): a step that ended is still a done card.
  const ended = Object.keys(STEP_ENDS).filter(
    (s) =>
      !seen.has(s) &&
      s !== "baseline" &&
      s !== "final-measure" &&
      (run.steps as Record<string, unknown[] | undefined>)[s]?.length,
  ) as RunStep[];
  const firstOpen = cards.findIndex((c) => c.lane !== "done");
  const at0 = firstOpen < 0 ? cards.length : firstOpen;
  cards.splice(
    at0,
    0,
    ...ended.map(
      (step): PlanCard => ({
        id: `step:${step}`,
        kind: "setup",
        step,
        group: "setup",
        agent: AGENT[step],
        order: 0,
        ...stepLane(step, pastSetup),
      }),
    ),
  );
  cards.forEach((c, i) => {
    c.order = i;
  });

  // ---- the pages, in the order the run takes them -----------------------------------------------
  const buildDone = cards.find((c) => c.id === "step:build")?.lane === "done" || pastSetup;
  const landed = new Set(
    cards
      .filter((c) => c.kind === "component" && c.lane !== "todo" && c.lane !== "doing")
      .map((c) => c.subject),
  );
  for (const p of pageOrderOf(run)) pageCards(p);

  // ---- go-live ----------------------------------------------------------------------------------
  const pageIds = cards
    .filter((c) => c.kind === "page" && c.step === "gate" && c.lane !== "done")
    .map((c) => c.id);
  const g = run.goLive;
  for (const step of GO_LIVE) {
    const done =
      phase === "done" ||
      (phase === "go-live" &&
        (step === "verification" ||
          (step === "go-live-sources" && g.sources.next !== null) ||
          (step === "perf-optimization" && g.perf.length > 0)));
    const doing = !done && live && (run.stepStarts?.[step] ?? 0) > (run.phaseAtMs ?? 0);
    push({
      id: `step:${step}`,
      kind: "golive",
      step,
      group: "golive",
      agent: AGENT[step],
      lane: done ? "done" : doing ? "doing" : "todo",
      ...(doing ? { working: true } : {}),
      ...(!done && step === "verification" && pageIds.length ? { waits: pageIds.slice(0, 3) } : {}),
    });
  }

  // ---- next: the router's answer on this record --------------------------------------------------
  let decision: PlanBoard["decision"] = null;
  let portNext: PortingDecision | null = null;
  try {
    // The lease is the live loop's: asked as that loop would ask, or every read would say "wait for the lease".
    const d: RunDecision = runRoute({ ...run, leaseHeldBy: null });
    decision = { do: d.do, reason: d.reason };
    if (d.do === "run") decision.step = d.step;
    if (d.do === "page") decision.page = d.page;
    if (d.do === "wait") decision.for = d.for;
    if (d.do === "run" && d.step === "porting" && porting) {
      portNext = routePorting(porting);
      // Busy with the ports in flight: the one it starts when a slot frees is asked of it with one slot more. Still
      // its own pick (`choose`), never ours.
      if (portNext.do === "wait" && portNext.for === "running") {
        const inFlight = porting.runs.filter((r) => r.outcome === undefined).length;
        const more = routePorting({
          ...porting,
          maxParallel: Math.max(porting.maxParallel, inFlight + 1),
        });
        if (more.do === "port") portNext = more;
      }
      if (portNext.do === "port" || portNext.do === "land") decision.component = portNext.component;
    }
  } catch {
    decision = null;
  }
  const mark = (id: string | undefined) => {
    const c = id && cards.find((x) => x.id === id);
    if (c && c.lane === "todo") c.next = true;
  };
  if (decision?.do === "run" && decision.step !== "porting") mark(`step:${decision.step}`);
  // A page's loop is one decision: its first card is next only while nothing of that page runs (then it is "doing").
  if (decision?.page) {
    const mine = cards.filter(
      (c) =>
        c.pages?.[0] === normPath(decision?.page ?? "") && (c.kind === "page" || c.kind === "fix"),
    );
    if (!mine.some((c) => c.lane === "doing")) mark(mine.find((c) => c.lane === "todo")?.id);
  }
  if (portNext?.do === "port") mark(`component:${portNext.component}`);
  if (portNext?.do === "review") mark("step:review");
  if (
    portNext?.do === "pr" ||
    (portNext?.do === "park" && /merge/.test(String(portNext.question.blocks)))
  )
    mark("step:merge");
  if (portNext?.do === "build" || portNext?.do === "builder") mark("step:build");

  const scope = cards.filter((c) => c.kind === "component" && c.subject && !c.hidden);
  const portingNow = phase === "porting" || phase === "build-green";
  return {
    // A plan that maps nothing is not a plan with nothing left to do: said apart, never as "all done".
    plan: !run.plan ? "none" : run.plan.pages.length + run.plan.components.length ? "ok" : "empty",
    phase,
    cards,
    decision,
    porting: portingNow
      ? {
          done: scope.filter((c) => c.lane === "done" || c.lane === "in_review").length,
          total: scope.length,
          writing: scope.filter((c) => c.working).map((c) => c.subject as string),
        }
      : null,
  };

  // ---- porting: each component, then the batch's review and merge -------------------------------------
  function components(past: boolean) {
    const rows = run.plan?.components ?? [];
    const byName = new Map(rows.map((c) => [c.name, c]));
    // Porting's scope order (global first, then the pages' order): the order `routePorting` picks from.
    const order = porting ? porting.components.map((c) => c.name) : rows.map((c) => c.name);
    const names = [...new Set([...order, ...rows.map((c) => c.name)])];
    const runs = porting?.runs ?? [];
    const batch = porting?.batch ?? null;
    const alone = (n: string) => {
      const c = byName.get(n) as Parameters<typeof goesAlone>[0] | undefined;
      return !!c && goesAlone(c);
    };
    const globals = names.filter((n) => alone(n) && toPort(byName.get(n) as never));
    for (const name of names) {
      const row = byName.get(name);
      const status = row?.status ?? "pending";
      const mine = runs.filter((r) => r.component === name);
      const working = live && mine.some((r) => r.step === "port" && r.outcome === undefined);
      const lastPort = mine.filter((r) => r.step === "port" && r.outcome !== undefined).at(-1);
      const base = {
        id: `component:${name}`,
        kind: "component" as const,
        step: "port",
        subject: name,
        role: row?.role,
        group: "components",
        agent: "porter",
        pages: (run.plan?.pages ?? [])
          .filter((p) => (p.components ?? []).includes(name))
          .map((p) => normPath(p.path)),
      };
      if (status === "skipped" || status === "vanished") {
        push({ ...base, lane: "done", hidden: true });
        continue;
      }
      if (status === "as-is" || (status === "upgrade" && row?.verified?.verdict === "pass")) {
        push({ ...base, lane: "done" });
        continue;
      }
      if (status === "done" || status === "upgrade") {
        if (row?.verified?.verdict === "pass") push({ ...base, lane: "done" });
        else {
          const unmerged = batch?.landed.includes(name);
          push({
            ...base,
            lane: "in_review",
            missing: unmerged ? "merge" : "page-qa",
            ...(unmerged && batch?.pr ? { pr: batch.pr } : {}),
          });
        }
        continue;
      }
      if (working) {
        push({ ...base, lane: "doing", working: true });
        continue;
      }
      // Everything waits for the shared ones (`choose` in porting-router.ts): they set the patterns.
      const waits = alone(name) ? [] : globals.map((n) => `component:${n}`);
      push({
        ...base,
        lane: "todo",
        ...(waits.length ? { waits } : {}),
        ...(lastPort && /^(failed|conflict)$/.test(String(lastPort.outcome))
          ? { status: "failed" as const }
          : {}),
      });
    }
    // The batch is one PR: the reviewer judges its head where the hub may merge, and then it is merged. No
    // component, no batch.
    if (!names.length) return;
    const merged = past || (!batch && runs.some((r) => r.step === "land" && r.outcome === "ok"));
    const reviewing = live && runs.some((r) => r.step === "review" && r.outcome === undefined);
    const reviewed =
      !!batch &&
      runs.some((r) => r.step === "review" && r.batch === batch.id && r.outcome === "ok");
    const portIds = cards
      .filter((c) => c.kind === "component" && c.lane === "todo")
      .map((c) => c.id);
    if (porting?.review !== false)
      push({
        id: "step:review",
        kind: "component",
        step: "review",
        group: "components",
        agent: "reviewer",
        lane: merged || reviewed ? "done" : reviewing ? "doing" : "todo",
        ...(reviewing ? { working: true } : {}),
        ...(batch?.pr ? { pr: batch.pr } : {}),
        ...(!merged && !reviewed && portIds.length ? { waits: portIds.slice(0, 3) } : {}),
      });
    push({
      id: "step:merge",
      kind: "component",
      step: "merge",
      group: "components",
      lane: merged ? "done" : batch?.pr ? "in_review" : "todo",
      ...(batch?.pr ? { pr: batch.pr } : {}),
    });
  }

  function pageCards(p: PlanPage) {
    const page = normPath(p.path);
    const common = {
      kind: "page" as const,
      subject: page,
      role: p.kind,
      group: page,
      pages: [page],
    };
    if (p.status === "skipped") {
      for (const step of PAGE_STEPS)
        push({ ...common, id: `page:${page}:${step}`, step, lane: "done", hidden: true });
      return;
    }
    const { target = null, reading = null } = run.measured[page] ?? {};
    const score = reading?.score ?? null;
    const done = p.status === "done";
    const loop = run.loops.filter((l) => l.page === page).at(-1);
    const looping = live && !!loop && loop.stopMs === undefined;
    const below = target !== null && measuredBelow(reading, target).length > 0;
    // What has to be there before the page can be judged: the install and build, and its own components.
    const waits = done
      ? []
      : [
          ...(buildDone ? [] : ["step:build"]),
          ...(p.components ?? []).filter((n) => !landed.has(n)).map((n) => `component:${n}`),
        ];
    const lane = (step: (typeof PAGE_STEPS)[number]): PlanLane => {
      if (done) return "done";
      if (step === "measure") return reading ? "done" : looping ? "doing" : "todo";
      if (!looping || !reading) return "todo";
      // Below the target its fixes come first: QA has not judged it, and a card never says it did.
      if (step === "qa") return below ? "todo" : "doing";
      if (step === "fix") return below ? "doing" : "todo";
      return "todo";
    };
    for (const step of PAGE_STEPS) {
      const l = lane(step);
      push({
        ...common,
        // The fixes are their own kind of task: the board filters "correção" apart from the page's QA.
        ...(step === "fix" ? { kind: "fix" as const } : {}),
        id: `page:${page}:${step}`,
        step,
        lane: l,
        agent: AGENT[step],
        ...(l === "doing" ? { working: true } : {}),
        ...(step === "measure" && l === "todo" && waits.length ? { waits } : {}),
        ...(step === "gate"
          ? {
              score,
              target,
              ...(reading && score !== null ? { said: groupsSaid(reading.groups, target) } : {}),
            }
          : {}),
      });
    }
  }
}

/** Reads the record the run loop reads. Throws when migration.json cannot be read: unreadable is not an empty plan. */
export function loadPlanBoard(dir: string, now = Date.now()): PlanBoard {
  // No capacity reading for a board: "what comes next" is asked as if the machine had room, and reading it costs
  // processes on every refresh. Nothing is started from here.
  const room = () => ({ slots: 1, admit: true, unknown: [], advice: "" }) as never;
  const run = loadRunInput(dir, { now, capacity: room, joined: () => 0 });
  const live = run.leaseHeldBy !== null;
  // Background steps the live loop started and has not ended: the router must not start them again in its answer.
  const running = live
    ? (Object.entries(run.stepStarts ?? {}) as Array<[RunStep, number]>)
        .filter(
          ([s, t]) =>
            !((run.steps as Record<string, Array<{ atMs: number }> | undefined>)[s] ?? []).some(
              (e) => e.atMs >= t,
            ),
        )
        .map(([s]) => s)
    : [];
  let porting: PortingInput | null = null;
  try {
    porting = run.plan ? loadPorting(dir, () => true) : null;
  } catch {
    porting = null;
  }
  return planBoard({ run: { ...run, running }, porting, live });
}
