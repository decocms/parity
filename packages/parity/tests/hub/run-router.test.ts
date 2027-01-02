import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PHASE_STEPS } from "../../src/hub/data.ts";
import {
  LIMIT_PROBE_MS,
  MAX_LIMIT_TRIES,
  MAX_PAGES,
  type PageLoopRun,
  RUN_PHASES,
  type RunDecision,
  type RunState,
  runRoute,
} from "../../src/hub/run-router.ts";
import type { MigrationPlan } from "../../src/migrate/plan.ts";
import type { Question } from "../../src/questions.ts";
import { scored } from "../helpers/page-groups.ts";

const T0 = Date.parse("2026-02-01T10:00:00Z");
const min = (n: number) => T0 + n * 60_000;
const iso = (n: number) => new Date(min(n)).toISOString();

const plan = (pages = ["/", "/b"]): MigrationPlan =>
  ({
    url: "https://shop.example.com",
    timestamp: "2026-01-01T00:00:00.000Z",
    source: { kind: "live-only", label: "Live only", dir: null, notes: [] },
    target: { name: "faststore-v4" },
    pages: pages.map((path) => ({ path, kind: "home", status: "code" })),
    components: [],
  }) as unknown as MigrationPlan;

/** Each page measured once at minute 0, at 100, against a target of 95. */
const measuredAt100 = (pages = ["/", "/b"]): RunState["measured"] =>
  Object.fromEntries(
    pages.map((p) => [p, { target: 95, reading: { ...scored(100), runId: "r-0", atMs: min(0) } }]),
  );
/** The plan with `done` pages the run loop closed, on the minute-0 measurement. */
const closedPlan = (done: string[], pages = ["/", "/b"]): MigrationPlan => {
  const p = plan(pages);
  for (const row of p.pages)
    if (done.includes(row.path)) {
      row.status = "done";
      row.closed = {
        ...{ score: 100, target: 95, run: "r-0", measuredAt: iso(0), loop: `l-${row.path}` },
        ...{ by: "run-x", at: iso(1), from: "code" },
      };
    }
  return p;
};
/** What the run loop does with a reopen: the row back to its status before `done`. */
const reopen = (p: MigrationPlan, page: string): MigrationPlan => {
  const next = structuredClone(p);
  const row = next.pages.find((r) => r.path === page) as (typeof next.pages)[number];
  row.status = row.closed?.from ?? "code";
  return next;
};
/** What the run loop does with a close: the row `done`, with its measurement. */
const close = (p: MigrationPlan, d: RunDecision): MigrationPlan => {
  if (d.do !== "step" || d.step !== "close") return p;
  const next = structuredClone(p);
  const row = next.pages.find((r) => r.path === d.page) as (typeof next.pages)[number];
  row.closed = { ...d.closed, by: "run-x", at: iso(0), from: row.status ?? "pending" };
  row.status = "done";
  return next;
};

/** A go-live none of whose steps ran. */
const NOT_LIVE: RunState["goLive"] = {
  sources: { next: null, atMs: null, cards: [], tries: [] },
  perf: [],
  ends: [],
  roundSincePhase: false,
};
const base = (extra: Partial<RunState> = {}): RunState => ({
  now: min(600),
  phase: "fix",
  phaseAtMs: min(0),
  confirmed: true,
  plan: plan(),
  candidate: "https://cand.example.com",
  milestones: [],
  activeMilestone: null,
  routes: { state: "none" },
  questions: [],
  loops: [],
  porting: [],
  kind: null,
  round: 0,
  stackPrs: false,
  verification: null,
  roundStart: null,
  pair: { source: null, target: null },
  measured: measuredAt100(),
  leaseHeldBy: null,
  goLive: NOT_LIVE,
  ...extra,
  // The inventory went through before anything here: these tests are about what comes after it (its own are below).
  steps: { inventory: [{ atMs: min(-60), status: "done", said: "complete" }], ...extra.steps },
});
const loop = (
  id: string,
  page: string,
  at: number,
  end?: PageLoopRun["end"],
  why?: string,
): PageLoopRun => ({
  id,
  page,
  startMs: min(at),
  ...(end ? { stopMs: min(at + 5), end, why, reason: `${end} ${why ?? ""}` } : {}),
});
const q = (id: string, blocks: string, at: number, answer?: string): Question => ({
  id,
  blocks,
  ts: iso(at),
  status: answer ? "answered" : "open",
  ...(answer ? { answer } : {}),
});

function line(d: RunDecision): string {
  if (d.do === "step")
    return d.step === "phase"
      ? `step phase → ${d.to}`
      : d.step === "round"
        ? `round ${d.round} [${d.pages.join(",")}]`
        : d.step === "advance"
          ? `advance ${d.to ?? "site"}`
          : d.step === "candidate"
            ? `candidate ${d.url}`
            : `${d.step} ${d.page}`;
  if (d.do === "page") return `page ${d.page} #${d.attempt}`;
  if (d.do === "run") return `${d.step} #${d.attempt}`;
  if (d.do === "wait") return `wait ${d.for} [${d.on.join(" ")}]`;
  if (d.do === "park") return `park ${d.question.blocks}`;
  return `stop ${d.why}`;
}
const next = (extra: Partial<RunState> = {}) => line(runRoute(base(extra)));
/** A verification of the current round that ended with its hunt and its summary, saying `then`. */
const ended = (
  then: NonNullable<NonNullable<RunState["verification"]>["next"]>,
  extra: Partial<NonNullable<RunState["verification"]>> = {},
): RunState["verification"] => ({ tries: [], next: then, fell: [], cards: [], ...extra });

describe("every phase has an answer", () => {
  // The orchestrator's table of phases, and the hub's stepper: the two places a phase is named today.
  const skill = readFileSync(
    join(__dirname, "../../../../skills/migration-orchestrator/SKILL.md"),
    "utf8",
  );
  const table = skill.slice(skill.indexOf("| Phase | Load |"));
  const rows = table.slice(0, table.indexOf("\n\n")).split("\n").slice(2);
  const fromSkill = rows.flatMap((r) =>
    [...(r.split("|")[1] ?? "").matchAll(/`([a-z-]+)`/g)].map((m) => m[1] as string),
  );
  const fromHub = PHASE_STEPS.flatMap((s) => s.members);
  const phases = [...new Set([...fromSkill, ...fromHub])].sort();

  it("knows the same phases as the orchestrator and the hub", () => {
    expect(fromSkill.length).toBeGreaterThanOrEqual(19);
    expect(fromHub.length).toBeGreaterThanOrEqual(24);
    expect([...RUN_PHASES].sort()).toEqual(phases);
  });

  it("answers each one: code for the loop and done, a named question for the rest", () => {
    expect(phases.length).toBeGreaterThanOrEqual(24);
    const loop = [
      "triage",
      "fix",
      "parity",
      "performance",
      "benchmark",
      "qa-sweep",
      "source-drift",
    ];
    // The phases that are steps in code: each runs its first step.
    const byStep: Record<string, string> = {
      discovery: "discovery #1",
      reconcile: "plan #1",
      "repo-setup": "target-repo #1",
      "template-bootstrap": "template #1",
      "nav-strategy": "nav-strategy #1",
      content: "content #1",
      "framework-upgrade": "framework-upgrade #1",
      "client-notes": "client-notes #1",
      catalog: "catalog #1",
      porting: "porting #1",
      "build-green": "porting #1",
      workflows: "workflows #1",
      // A pair nobody recorded runs the pick, which fails with the reason: never "no transpiler".
      transpile: "transpile #1",
      "migrate-script": "transpile #1",
      "go-live": "go-live-sources #1",
      // An optimize run's phases (#1069): the repository's rules first, then production measured.
      baseline: "conventions #1",
      "final-measure": "final-measure #1",
      // Of an optimize run only: in a run of no recorded kind it asks, never runs a perf optimization.
      optimization: "park run: phase optimization",
    };
    let asked = 0;
    for (const phase of phases) {
      const d = runRoute(base({ phase }));
      if (phase === "done") expect(line(d)).toBe("stop done");
      else if (phase in byStep) expect(line(d), phase).toBe(byStep[phase]);
      else if (loop.includes(phase)) expect(line(d), phase).toBe("page / #1");
      else {
        asked++;
        // Parked for a person, naming the phase and what to do: never a step, never a stop, never a pass.
        expect(d.do, phase).toBe("park");
        if (d.do !== "park") continue;
        expect(d.question.blocks).toBe(`run: phase ${phase}`);
        expect(d.question.question).toContain(`phase ${phase}`);
        expect(d.question.question).toMatch(/skills\/migration-orchestrator\/phases\/[a-z-]+\.md/);
        expect(d.question.options?.at(-1)).toBe("stop");
        expect(d.question.options?.length).toBeGreaterThanOrEqual(2);
      }
    }
    expect(asked).toBe(phases.length - loop.length - 1 - Object.keys(byStep).length);
  });

  it("starts at discovery when no phase is recorded, and asks about a phase it does not know", () => {
    // Only on a record with nothing past discovery in it: a plan, a round or a phase change says the phase was lost.
    expect(next({ phase: null, plan: null, phaseAtMs: null })).toBe("discovery #1");
    for (const past of [{}, { plan: null }, { plan: null, phaseAtMs: null, round: 2 }]) {
      const lost = runRoute(base({ phase: null, ...past }));
      expect(line(lost)).toBe("park run: phase");
      expect(lost.reason).toContain("went past discovery");
    }
    const d = runRoute(base({ phase: "porting-v2" }));
    expect(line(d)).toBe("park run: phase porting-v2");
    expect(d.reason).toContain("unknown");
  });
});

describe("discovery", () => {
  const end = (at: number, status: "done" | "waiting" | "failed", question?: string) => ({
    atMs: min(at),
    status,
    reason: `${status} at ${at}`,
    ...(question ? { question } : {}),
  });
  const disc = (extra: Partial<RunState> = {}) => base({ phase: "discovery", ...extra });

  it("waits for the owner's confirmation of the contract, and says where it is given", () => {
    const d = runRoute(disc({ confirmed: false }));
    expect(line(d)).toBe("wait contract [autonomy.confirmedAt]");
    expect(d.reason).toContain("Contrato da execução");
  });

  it("runs discovery, and moves to the next phase once it recorded the source", () => {
    expect(next({ phase: "discovery" })).toBe("discovery #1");
    const d = runRoute(disc({ steps: { discovery: [end(5, "done")] } }));
    expect(line(d)).toBe("step phase → reconcile");
  });

  it("does not take a discovery from before the run entered the phase again", () => {
    expect(
      line(runRoute(disc({ phaseAtMs: min(10), steps: { discovery: [end(5, "done")] } }))),
    ).toBe("discovery #1");
  });

  it("waits for the question it parked, and runs again once it is answered", () => {
    const parked = [end(5, "waiting", "q-src")];
    const open = [q("q-src", "discovery: source", 5)];
    expect(next({ phase: "discovery", steps: { discovery: parked }, questions: open })).toBe(
      "wait answer [q-src]",
    );
    const answered = [q("q-src", "discovery: source", 5, "use it")];
    const d = runRoute(disc({ steps: { discovery: parked }, questions: answered }));
    expect(line(d)).toBe("discovery #2");
    expect(d.reason).toContain("q-src");
  });

  it("tries again once after a failure, then asks a person, whose retry counts from the answer", () => {
    expect(next({ phase: "discovery", steps: { discovery: [end(5, "failed")] } })).toBe(
      "discovery #2",
    );
    const two = [end(5, "failed"), end(10, "failed")];
    const d = runRoute(disc({ steps: { discovery: two } }));
    expect(line(d)).toBe("park run: discovery");
    if (d.do === "park") expect(d.question.question).toContain("failed at 10");
    const blocks = "run: discovery";
    expect(
      next({ phase: "discovery", steps: { discovery: two }, questions: [q("q-1", blocks, 11)] }),
    ).toBe("wait answer [q-1]");
    const retry = [q("q-1", blocks, 11, "retry")];
    expect(next({ phase: "discovery", steps: { discovery: two }, questions: retry })).toBe(
      "discovery #3",
    );
    expect(
      next({
        phase: "discovery",
        steps: { discovery: [...two, end(15, "failed")] },
        questions: retry,
      }),
    ).toBe("discovery #4");
    expect(
      next({
        phase: "discovery",
        steps: { discovery: [...two, end(15, "failed"), end(20, "failed")] },
        questions: retry,
      }),
    ).toBe("park run: discovery");
    expect(
      next({
        phase: "discovery",
        steps: { discovery: two },
        questions: [q("q-1", blocks, 11, "stop")],
      }),
    ).toBe("stop owner");
  });

  it("does not count a failure before a discovery that went through", () => {
    const d = [end(5, "failed"), end(6, "waiting", "q-src"), end(10, "failed")];
    const answered = [q("q-src", "discovery: source", 6, "use it")];
    expect(next({ phase: "discovery", steps: { discovery: d }, questions: answered })).toBe(
      "discovery #4",
    );
  });
});

describe("the setup steps after discovery", () => {
  const end = (at: number, status: "done" | "waiting" | "failed", question?: string) => ({
    atMs: min(at),
    status,
    reason: `${status} at ${at}`,
    ...(question ? { question } : {}),
  });

  it("does not count a try that a pause ended as a failure, for the recording or any other step", () => {
    const planned = { plan: [end(5, "done")] };
    // One real failure, then a person paused the run 10 minutes into the next try: its end said "exit null".
    const failThenPause = { ...planned, golden: [end(6, "failed"), end(20, "failed")] };
    const paused = { golden: [min(20)] };
    expect(next({ phase: "reconcile", steps: failThenPause })).toBe("park run: golden");
    const d = runRoute(base({ phase: "reconcile", steps: failThenPause, paused }));
    expect(line(d)).toBe("golden #3");
    expect(d.reason).toBe("the last recording of production was paused: it runs again");
    // A failure after the pause is the first of a new count, not the second in a row.
    const after = { ...planned, golden: [end(6, "failed"), end(20, "failed"), end(30, "failed")] };
    expect(next({ phase: "reconcile", steps: after, paused })).toBe("golden #4");
    // A marker of another try, or of another step, changes nothing.
    expect(next({ phase: "reconcile", steps: failThenPause, paused: { golden: [min(10)] } })).toBe(
      "golden #3",
    );
    expect(next({ phase: "reconcile", steps: failThenPause, paused: { plan: [min(20)] } })).toBe(
      "park run: golden",
    );
    // A foreground step the same way: the target repository, in repo-setup.
    const repo = { "target-repo": [end(5, "failed"), end(8, "failed")] };
    expect(next({ phase: "repo-setup", steps: repo })).toBe("park run: target-repo");
    const r = runRoute(
      base({ phase: "repo-setup", steps: repo, paused: { "target-repo": [min(8)] } }),
    );
    expect(line(r)).toBe("target-repo #3");
    expect(r.reason).toBe("the last target-repo was paused: it runs again");
  });

  it("plans in reconcile, then sets the target repository up, and forks on the migration's kind", () => {
    expect(next({ phase: "reconcile", steps: { plan: [end(5, "failed")] } })).toBe("plan #2");
    const planned = { plan: [end(5, "done")] };
    // Production is recorded once, between the plan and everything built on it (#1078).
    expect(next({ phase: "reconcile", steps: planned })).toBe("golden #1");
    expect(next({ phase: "reconcile", steps: { ...planned, golden: [end(6, "failed")] } })).toBe(
      "golden #2",
    );
    const never = { ...planned, golden: [end(6, "failed"), end(7, "failed")] };
    expect(next({ phase: "reconcile", steps: never })).toBe("park run: golden");
    expect(next({ phase: "reconcile", steps: { ...planned, golden: [end(6, "done")] } })).toBe(
      "step phase → repo-setup",
    );
    // A run past the plan has none and goes on without: its steps read live production, as they did.
    for (const phase of ["repo-setup", "template-bootstrap", "porting", "fix"])
      expect(next({ phase, steps: planned }), phase).not.toContain("golden");
    const ready = { "target-repo": [end(5, "done")] };
    expect(next({ phase: "repo-setup", steps: ready })).toBe("step phase → template-bootstrap");
    expect(next({ phase: "repo-setup", steps: ready, kind: "framework-upgrade" })).toBe(
      "step phase → framework-upgrade",
    );
  });

  it("waits for the contract, a parked question by id, and asks after two failures, as discovery does", () => {
    expect(next({ phase: "reconcile", confirmed: false })).toBe(
      "wait contract [autonomy.confirmedAt]",
    );
    const parked = { "target-repo": [end(5, "waiting", "q-repo")] };
    expect(next({ phase: "repo-setup", steps: parked, questions: [q("q-repo", "x", 5)] })).toBe(
      "wait answer [q-repo]",
    );
    expect(
      next({ phase: "repo-setup", steps: parked, questions: [q("q-repo", "x", 5, "create")] }),
    ).toBe("target-repo #2");
    const two = { plan: [end(5, "failed"), end(10, "failed")] };
    expect(next({ phase: "reconcile", steps: two })).toBe("park run: plan");
  });

  it("bootstraps the template, then reads the conventions, and only then moves to workflows", () => {
    const copied = { template: [end(5, "done")] };
    expect(next({ phase: "template-bootstrap", steps: copied })).toBe("conventions #1");
    expect(
      next({ phase: "template-bootstrap", steps: { ...copied, conventions: [end(6, "failed")] } }),
    ).toBe("conventions #2");
    expect(
      next({ phase: "template-bootstrap", steps: { ...copied, conventions: [end(6, "done")] } }),
    ).toBe("step phase → workflows");
  });

  it("a pair with a transpiler runs it before workflows and conventions, in migrate-script", () => {
    const pair = { source: "deco-fresh", target: "tanstack-deco" };
    const seq: string[] = [];
    let steps: Partial<RunState["steps"]> = {};
    let at = 5;
    let phaseAtMs = min(0);
    // Each decision carried out as the run loop does: a step ends done, a phase change moves on, later.
    for (let phase = "template-bootstrap"; seq.length < 12; ) {
      const d = runRoute(base({ phase, phaseAtMs, pair, steps }));
      seq.push(`${phase}: ${line(d)}`);
      if (d.do === "run") steps = { ...steps, [d.step]: [end(at++, "done")] };
      else if (d.do === "step" && d.step === "phase") {
        if (d.to === "build-green") break;
        phase = d.to;
        phaseAtMs = min(at++);
      } else break;
    }
    expect(seq).toEqual([
      "template-bootstrap: template #1",
      "template-bootstrap: conventions #1",
      "template-bootstrap: step phase → workflows",
      "workflows: step phase → transpile",
      "transpile: step phase → migrate-script",
      "migrate-script: transpile #1",
      "migrate-script: scaffold #1",
      "migrate-script: conventions #1",
      "migrate-script: workflows #1",
      "migrate-script: step phase → build-green",
    ]);
    const d = runRoute(base({ phase: "workflows", pair }));
    expect(d.reason).toBe(
      "deco-fresh → tanstack-deco has a transpiler: workflows runs after it, in migrate-script",
    );
    expect(runRoute(base({ phase: "transpile", pair })).reason).toContain("deco-migrate");
  });

  it("a pair without one runs workflows, records the pick, and goes to porting", () => {
    const pair = { source: "vtex-io", target: "tanstack-deco" };
    expect(next({ phase: "workflows", pair })).toBe("workflows #1");
    expect(next({ phase: "workflows", pair, steps: { workflows: [end(5, "done")] } })).toBe(
      "step phase → transpile",
    );
    expect(next({ phase: "transpile", pair })).toBe("transpile #1");
    expect(next({ phase: "transpile", pair, steps: { transpile: [end(5, "done")] } })).toBe(
      "step phase → porting",
    );
    // A failed pick is never porting: twice, then a person.
    const two = { transpile: [end(5, "failed"), end(6, "failed")] };
    expect(next({ phase: "transpile", pair, steps: two })).toBe("park run: transpile");
  });

  it("never runs a transpiler, or its scaffold's fixes, that went through again, back in migrate-script", () => {
    const pair = { source: "deco-fresh", target: "tanstack-deco" };
    const steps = { transpile: [end(5, "done")], conventions: [end(6, "done")] };
    expect(next({ phase: "migrate-script", phaseAtMs: min(10), pair, steps })).toBe("scaffold #1");
    expect(
      next({
        phase: "migrate-script",
        phaseAtMs: min(10),
        pair,
        steps: { ...steps, scaffold: [end(6, "done")] },
      }),
    ).toBe("conventions #1");
    // A failure from an earlier visit is not this one's.
    expect(
      next({
        phase: "migrate-script",
        phaseAtMs: min(10),
        pair,
        steps: { transpile: [end(5, "failed")] },
      }),
    ).toBe("transpile #1");
  });

  it("does not take a plan from before the run came back to reconcile", () => {
    expect(
      next({ phase: "reconcile", phaseAtMs: min(10), steps: { plan: [end(5, "done")] } }),
    ).toBe("plan #1");
  });
});

describe("production's recording beside the setup (#908)", () => {
  const end = (at: number, status: "done" | "failed", reason = `${status} at ${at}`) => ({
    atMs: min(at),
    status,
    reason,
  });
  const planned = { plan: [end(5, "done")] };
  const running: RunState["running"] = ["golden"];
  const room = { ok: true, why: "2 slot(s), limited by memory" };
  const full = { ok: false, why: "0 slot(s), limited by memory" };
  const deco = { source: "deco-fresh", target: "tanstack-deco" };
  const setupDone = {
    ...planned,
    "target-repo": [end(6, "done")],
    template: [end(7, "done")],
    conventions: [end(8, "done")],
    workflows: [end(9, "done")],
    transpile: [end(10, "done")],
  };

  it("starts it after the plan, and the setup goes on while it runs", () => {
    expect(next({ phase: "reconcile", steps: planned })).toBe("golden #1");
    // Started: the phase moves on, and each setup step runs beside it.
    expect(next({ phase: "reconcile", steps: planned, running })).toBe("step phase → repo-setup");
    const at = { phaseAtMs: min(6), running, room };
    expect(next({ ...at, phase: "repo-setup", steps: planned })).toBe("target-repo #1");
    const ready = { ...planned, "target-repo": [end(5, "done")] };
    expect(next({ ...at, phase: "repo-setup", steps: ready })).toBe(
      "step phase → template-bootstrap",
    );
    expect(next({ ...at, phase: "template-bootstrap", steps: ready })).toBe("template #1");
    expect(next({ ...at, phase: "workflows", steps: ready })).toBe("workflows #1");
    expect(next({ ...at, phase: "transpile", steps: ready })).toBe("transpile #1");
    // The transpiler's install and the scaffold's build too, where the machine has room.
    expect(next({ ...at, phase: "migrate-script", steps: ready, pair: deco })).toBe("transpile #1");
    const transpiled = { ...ready, transpile: [end(7, "done")] };
    expect(next({ ...at, phase: "migrate-script", steps: transpiled, pair: deco })).toBe(
      "scaffold #1",
    );
  });

  // Changed on purpose: leaving the setup for porting or the green build waited for the recording. A porter builds from
  // the plan's capture, so they run beside it now, and what judges a page waits instead (the test below).
  it("nothing that judges against the recording starts before it ended; porting and the green build do", () => {
    const at = { phaseAtMs: min(6), running, room };
    expect(next({ ...at, phase: "transpile", steps: setupDone })).toBe("step phase → porting");
    const script = { ...setupDone, scaffold: [end(11, "done")] };
    expect(next({ ...at, phase: "migrate-script", steps: script, pair: deco })).toBe(
      "step phase → build-green",
    );
    for (const phase of ["porting", "build-green"])
      expect(next({ ...at, phase, steps: setupDone }), phase).toBe("porting #1");
    // A phase that judges pages, set by hand while it runs, waits.
    for (const phase of ["fix", "triage"])
      expect(next({ ...at, phase, steps: setupDone }), phase).toBe("wait step [golden]");
    // Ended: the setup goes on to porting.
    const recorded = { ...setupDone, golden: [end(12, "done")] };
    expect(next({ phaseAtMs: min(6), phase: "transpile", steps: recorded })).toBe(
      "step phase → porting",
    );
    // An optimize run's baseline and an upgrade in place wait for it as well.
    const ready = { ...planned, "target-repo": [end(7, "done")] };
    for (const kind of ["optimize", "framework-upgrade"])
      expect(next({ ...at, phase: "repo-setup", steps: ready, kind }), kind).toBe(
        "wait step [golden]",
      );
  });

  it("with no room for both, the install and the build wait for it, and say why", () => {
    const at = { phaseAtMs: min(6), running, phase: "migrate-script", pair: deco };
    const d = runRoute(base({ ...at, room: full, steps: planned }));
    expect(line(d)).toBe("wait step [golden]");
    expect(d.reason).toBe(
      "transpile waits for production's recording to end: no room on this machine for both (0 slot(s), limited by memory)",
    );
    const transpiled = { ...planned, transpile: [end(7, "done")] };
    expect(next({ ...at, room: full, steps: transpiled })).toBe("wait step [golden]");
    // A capacity nobody read is no room either.
    expect(next({ ...at, steps: planned })).toBe("wait step [golden]");
    // The light steps do not ask: they only touch git and GitHub.
    expect(next({ ...at, phase: "template-bootstrap", room: full, steps: planned })).toBe(
      "template #1",
    );
    // A pair with no transpiler only records that: not heavy.
    const none = { phaseAtMs: min(6), running, room: full, phase: "transpile", steps: planned };
    expect(next(none)).toBe("transpile #1");
    // Once it ended, nothing asks the machine.
    const recorded = { ...planned, golden: [end(8, "done")] };
    expect(next({ ...at, running: [], room: full, steps: recorded })).toBe("transpile #1");
  });

  describe("porting beside it", () => {
    type Port = RunState["porting"][number];
    const ported = (id: string, at: number): Port => ({
      ...{ id, startMs: min(at), stopMs: min(at + 5) },
      ...{ end: "stop", why: "ported", reason: "nothing in scope is pending" },
    });
    const at = { phaseAtMs: min(11), running, steps: setupDone };

    it("runs where a computer has room: the hub's own, or a joined one", () => {
      const d = runRoute(base({ ...at, phase: "porting", room }));
      expect(line(d)).toBe("porting #1");
      const joined = { ...full, joined: 1 };
      expect(next({ ...at, phase: "porting", room: joined })).toBe("porting #1");
      expect(next({ ...at, phase: "build-green", room: joined })).toBe("porting #1");
    });

    it("with no room anywhere it waits, and says why", () => {
      const d = runRoute(base({ ...at, phase: "porting", room: { ...full, joined: 0 } }));
      expect(line(d)).toBe("wait step [golden]");
      expect(d.reason).toBe(
        "porting waits for production's recording to end: no computer has room for both (0 slot(s), limited by memory)",
      );
      // A capacity nobody read is no room either; a retry after a failure waits the same way.
      expect(next({ ...at, phase: "porting" })).toBe("wait step [golden]");
      const failed: Port = { id: "p1", startMs: min(12), stopMs: min(13), end: "failed" };
      expect(next({ ...at, phase: "porting", room: full, porting: [failed] })).toBe(
        "wait step [golden]",
      );
      // Once it ended, nothing asks the machine.
      const recorded = { ...setupDone, golden: [end(12, "done")] };
      expect(next({ ...at, running: [], room: full, phase: "porting", steps: recorded })).toBe(
        "porting #1",
      );
    });

    it("no page's gate is decided before the recording is in, and it is the next step after", () => {
      // Ported while it records: porting goes on to the green build, and leaving that waits for the recording.
      expect(next({ ...at, phase: "porting", room, porting: [ported("p1", 12)] })).toBe(
        "step phase → build-green",
      );
      const green = { ...at, phase: "build-green", phaseAtMs: min(18), room };
      const d = runRoute(base({ ...green, porting: [ported("p2", 19)] }));
      expect(line(d)).toBe("wait step [golden]");
      expect(d.reason).toContain("the pages are judged against it");
      // Whatever phase a person sets by hand, no page loop starts while it records.
      for (const phase of ["content", "triage", "fix", "parity"])
        expect(next({ ...at, phase, room }), phase).toBe("wait step [golden]");
      // In: the build goes on, and the first page's gate is what comes next.
      const recorded = { ...setupDone, golden: [end(24, "done")] };
      expect(next({ ...green, running: [], steps: recorded, porting: [ported("p2", 19)] })).toBe(
        "step phase → content",
      );
      expect(next({ phase: "triage", phaseAtMs: min(30), steps: recorded })).toBe("page / #1");
    });

    it("a recording that fails twice parks its question; porting goes on, and the gates wait on the answer", () => {
      const starts = { stepStarts: { golden: min(5) } };
      const twice = { ...setupDone, golden: [end(12, "failed"), end(14, "failed", "no browser")] };
      const d = runRoute(base({ ...at, ...starts, running: [], phase: "porting", steps: twice }));
      expect(line(d)).toBe("park run: golden");
      const open = [q("q-g", "run: golden", 15)];
      const parked = { ...at, ...starts, running: [], steps: twice, questions: open };
      // What is written stays, and porting goes on writing.
      expect(next({ ...parked, phase: "porting" })).toBe("porting #1");
      // Its gates wait on the answer: at the end of the green build, and in any page phase.
      const green = { ...parked, phase: "build-green", phaseAtMs: min(18) };
      expect(next({ ...green, porting: [ported("p2", 19)] })).toBe("wait answer [q-g]");
      expect(next({ ...parked, phase: "triage" })).toBe("wait answer [q-g]");
    });

    it("a hub restarted in this window starts the recording again, then goes on porting", () => {
      // Both were killed with the hub: a recording started with no end, a porting started with no end.
      const killed = {
        ...{ phase: "porting", phaseAtMs: min(11), steps: setupDone },
        ...{ stepStarts: { golden: min(6), porting: min(12) } },
        porting: [{ id: "p1", startMs: min(12) }],
      };
      const d = runRoute(base(killed));
      expect(line(d)).toBe("golden #1");
      expect(d.reason).toContain("left no end");
      // The next ask, with the recording running again: porting goes on from its record.
      const again = runRoute(base({ ...killed, running, room }));
      expect(line(again)).toBe("porting #2");
      expect(again.reason).toContain("ended without a record");
    });
  });

  it("a failure is tried again, then asked, as before; the setup goes on and leaving it waits on the answer", () => {
    const at = { phaseAtMs: min(6), stepStarts: { golden: min(5) } };
    const once = { ...planned, golden: [end(7, "failed", "boom")] };
    expect(next({ ...at, phase: "template-bootstrap", steps: once })).toBe("golden #2");
    const twice = { ...planned, golden: [end(7, "failed"), end(8, "failed", "boom again")] };
    const d = runRoute(base({ ...at, phase: "template-bootstrap", steps: twice }));
    expect(line(d)).toBe("park run: golden");
    if (d.do === "park") expect(d.question.question).toContain("boom again");
    // Parked in an earlier phase, it is the same question: never a second one.
    const open = [q("q-g", "run: golden", 9)];
    const later = { ...at, phaseAtMs: min(10), questions: open };
    expect(next({ ...later, phase: "workflows", steps: twice })).toBe("workflows #1");
    const all = { ...setupDone, golden: twice.golden };
    // Changed on purpose: porting runs beside the question now; leaving the green build is what waits on it.
    expect(next({ ...later, phase: "transpile", steps: all })).toBe("step phase → porting");
    const ported = {
      id: "p1",
      startMs: min(11),
      stopMs: min(12),
      end: "stop" as const,
      why: "ported",
    };
    expect(next({ ...later, phase: "build-green", steps: all, porting: [ported] })).toBe(
      "wait answer [q-g]",
    );
    expect(
      next({
        ...later,
        phase: "transpile",
        steps: all,
        questions: [q("q-g", "run: golden", 9, "retry")],
      }),
    ).toBe("golden #3");
    // "stop" stops the run, wherever it is.
    expect(
      next({
        ...later,
        phase: "workflows",
        steps: twice,
        questions: [q("q-g", "run: golden", 9, "stop")],
      }),
    ).toBe("stop owner");
  });

  it("a hub killed under it starts it again; a run from before it, or one that recorded it, goes on as it did", () => {
    // Its start is on record and no end, and this loop is not running it: it was killed with the hub.
    const killed = { phaseAtMs: min(8), stepStarts: { golden: min(6) }, steps: planned };
    const d = runRoute(base({ ...killed, phase: "workflows" }));
    expect(line(d)).toBe("golden #1");
    expect(d.reason).toContain("left no end");
    // A run that left reconcile before there was a recording: no start, no end. It goes on without.
    expect(next({ phase: "workflows", phaseAtMs: min(8), steps: planned })).toBe("workflows #1");
    expect(next({ phase: "transpile", phaseAtMs: min(8), steps: setupDone })).toBe(
      "step phase → porting",
    );
    // The old order: recorded in reconcile, before the phase moved. Nothing to wait for.
    const old = { ...setupDone, golden: [end(5.5, "done")] };
    expect(next({ phase: "transpile", phaseAtMs: min(8), steps: old })).toBe(
      "step phase → porting",
    );
    // Kept: a recording `parity golden replace` put in place is what the step keeps, and counts as recorded.
    const kept = { ...setupDone, golden: [{ ...end(6, "done"), said: "kept" }] };
    expect(next({ phase: "transpile", phaseAtMs: min(8), steps: kept })).toBe(
      "step phase → porting",
    );
  });

  it("at the spending ceiling nothing new starts, the recording included", () => {
    const ceiling = { question: "The run is at its spending ceiling.", why: "at the ceiling" };
    expect(next({ phase: "reconcile", steps: planned, ceiling })).toBe("park run: budget.maxUsd");
    expect(next({ phase: "template-bootstrap", steps: planned, running, ceiling })).toBe(
      "park run: budget.maxUsd",
    );
  });
});

describe("porting and the green build", () => {
  type Port = RunState["porting"][number];
  const port = (id: string, at: number, end?: Port["end"], extra: Partial<Port> = {}): Port => ({
    id,
    startMs: min(at),
    ...(end ? { stopMs: min(at + 5), end, reason: `${end} ${extra.why ?? ""}` } : {}),
    ...extra,
  });
  const ported = (id: string, at: number) => port(id, at, "stop", { why: "ported" });

  it("ports, then builds green in its own phase, then goes to content, or to the upgrade for a deco TanStack target", () => {
    expect(next({ phase: "porting" })).toBe("porting #1");
    expect(next({ phase: "porting", porting: [ported("p1", 5)] })).toBe("step phase → build-green");
    // `ported` from the porting phase says nothing of the build after the phase changed.
    const after = { phase: "build-green", phaseAtMs: min(11), porting: [ported("p1", 5)] };
    expect(next(after)).toBe("porting #1");
    const green = { ...after, porting: [ported("p1", 5), ported("p2", 12)] };
    // Not a deco TanStack target: no major to move, and no person is asked.
    expect(next(green)).toBe("step phase → content");
    expect(next({ ...green, pair: { source: "vtex-io", target: "faststore-v4" } })).toBe(
      "step phase → content",
    );
    // The registry's 8 decides nothing: the deco-fresh transpiler emits a 7 tree. The step reads the branch.
    const deco = { source: "deco-fresh", target: "tanstack-deco", frameworkMajor: 8 };
    expect(next({ ...green, pair: deco })).toBe("step phase → framework-upgrade");
    // Once it went through, upgraded or skipped, the next green build goes on.
    const upgraded = { "framework-upgrade": [{ atMs: min(8), status: "done" as const }] };
    expect(next({ ...green, pair: deco, steps: upgraded })).toBe("step phase → content");
  });

  it("reads the client's notes as a step, and goes on to repo-setup without waiting on their questions", () => {
    expect(next({ phase: "client-notes" })).toBe("client-notes #1");
    const read = { "client-notes": [{ atMs: min(5), status: "done" as const }] };
    expect(next({ phase: "client-notes", steps: read })).toBe("step phase → repo-setup");
    expect(next({ phase: "client-notes", confirmed: false })).toBe(
      "wait contract [autonomy.confirmedAt]",
    );
  });

  /** Each decision carried out as the run loop does, from `phase`, until content or `max` decisions. */
  function walk(
    from: Partial<RunState>,
    upgrade: { said: string; status?: "done" | "waiting"; question?: string },
    max = 12,
  ): string[] {
    const seq: string[] = [];
    let at = 20;
    let s: Partial<RunState> = { phaseAtMs: min(at++), ...from };
    while (seq.length < max) {
      const d = runRoute(base(s));
      seq.push(`${s.phase}: ${line(d)}`);
      if (d.do === "run" && d.step === "framework-upgrade") {
        const e = {
          atMs: min(at++),
          status: upgrade.status ?? ("done" as const),
          said: upgrade.said,
        };
        const q = upgrade.question ? { question: upgrade.question } : {};
        s = { ...s, steps: { ...s.steps, "framework-upgrade": [{ ...e, ...q }] } };
      } else if (d.do === "run" && d.step === "porting")
        s = { ...s, porting: [...(s.porting ?? []), ported(`p${at}`, at++)] };
      else if (d.do === "step" && d.step === "phase" && d.to !== "content")
        s = { ...s, phase: d.to, phaseAtMs: min(at++) };
      else break;
    }
    return seq;
  }
  const DECO = { source: "deco-fresh", target: "tanstack-deco", frameworkMajor: 8 };

  it("a new migration upgraded after its green build builds green again, on 8, then goes to content, once", () => {
    const green = { phase: "build-green", pair: DECO, porting: [ported("p1", 21)] };
    expect(walk(green, { said: "upgraded" })).toEqual([
      "build-green: step phase → framework-upgrade",
      "framework-upgrade: framework-upgrade #1",
      // The green build before it was on 7: the v8 gate runs in build-green.
      "framework-upgrade: step phase → build-green",
      "build-green: porting #1",
      "build-green: step phase → content",
    ]);
    // A branch already on 8 changed nothing that was built: straight on.
    expect(walk(green, { said: "skipped" })).toEqual([
      "build-green: step phase → framework-upgrade",
      "framework-upgrade: framework-upgrade #1",
      "framework-upgrade: step phase → content",
    ]);
  });

  it("an upgrade run upgrades after repo-setup, then builds green, then goes to content", () => {
    expect(
      walk(
        { phase: "framework-upgrade", pair: DECO, kind: "framework-upgrade" },
        { said: "upgraded" },
      ),
    ).toEqual([
      "framework-upgrade: framework-upgrade #1",
      "framework-upgrade: step phase → build-green",
      "build-green: porting #1",
      "build-green: step phase → content",
    ]);
  });

  it("a branch whose major cannot be read waits on the step's question", () => {
    const seq = walk(
      {
        phase: "framework-upgrade",
        pair: DECO,
        questions: [q("q-framework-upgrade-1", "framework-upgrade: major", 21)],
      },
      { said: "waiting", status: "waiting", question: "q-framework-upgrade-1" },
      3,
    );
    expect(seq.at(-1)).toBe("framework-upgrade: wait answer [q-framework-upgrade-1]");
  });

  it("runs the framework upgrade as a step, once", () => {
    expect(next({ phase: "framework-upgrade" })).toBe("framework-upgrade #1");
    const done = { "framework-upgrade": [{ atMs: min(5), status: "done" as const }] };
    // An upgrade from an earlier visit still counts: run again over what came after it, it would refuse.
    expect(next({ phase: "framework-upgrade", phaseAtMs: min(9), steps: done })).toBe(
      "step phase → build-green",
    );
    expect(next({ phase: "framework-upgrade", confirmed: false })).toBe(
      "wait contract [autonomy.confirmedAt]",
    );
  });

  it("waits on the questions it left, and goes on once one is answered after it ended", () => {
    const waiting = [port("p1", 5, "waiting", { questions: ["q-a"] })];
    // q-b is porting's own, q-c another part of the run's: not porting's to wait on.
    const open = [
      q("q-a", "porting: budget", 3),
      q("q-b", "porting: component Hero", 4),
      q("q-c", "run: page /", 4),
    ];
    expect(next({ phase: "porting", porting: waiting, questions: open })).toBe(
      "wait answer [q-a q-b]",
    );
    const answered = [q("q-a", "x", 20, "retry"), q("q-c", "run: page /", 20, "retry")];
    expect(next({ phase: "porting", porting: waiting, questions: answered })).toBe("porting #2");
    // An answer from before it ended was read by it already.
    const before = [q("q-a", "x", 7, "retry")];
    expect(next({ phase: "porting", porting: waiting, questions: before })).toBe(
      "park run: porting",
    );
  });

  it("waits out the usage limit by the page loops' rule, then ports again", () => {
    const limited = [port("p1", 5, "paused", { why: "usage-limit", resetMs: min(120) })];
    expect(next({ phase: "porting", porting: limited, now: min(60) })).toBe("wait limit [p1]");
    expect(next({ phase: "porting", porting: limited, now: min(121) })).toBe("porting #2");
    // No reset time on record: probed after LIMIT_PROBE_MS, never "a later start".
    const probe = [port("p1", 5, "paused", { why: "usage-limit" })];
    const d = runRoute(base({ phase: "porting", porting: probe, now: min(30) }));
    expect(d).toMatchObject({ do: "wait", for: "limit", until: min(10) + LIMIT_PROBE_MS });
  });

  it("asks a person after two failures in a row, a lost lock included, and stops on the owner's no", () => {
    expect(next({ phase: "porting", porting: [port("p1", 5, "failed")] })).toBe("porting #2");
    // A shutdown or a kill goes on from the record.
    expect(
      next({
        phase: "porting",
        porting: [port("p1", 5, "paused", { why: "stopped" }), port("p2", 20)],
      }),
    ).toBe("porting #3");
    const two = [port("p1", 5, "failed"), port("p2", 20, "paused")];
    expect(next({ phase: "porting", porting: two })).toBe("park run: porting");
    // What the hub says it with, apart from the sentence: the step, the count, the last reason.
    expect(runRoute(base({ phase: "porting", porting: two }))).toMatchObject({
      question: { code: "run-step-failed", cause: { step: "porting", count: 2 } },
    });
    expect(
      next({ phase: "porting", porting: two, questions: [q("q-r", "run: porting", 30, "retry")] }),
    ).toBe("porting #3");
    const owner = [port("p1", 5, "stop", { why: "owner", questions: ["q-o"] })];
    expect(
      next({ phase: "porting", porting: owner, questions: [q("q-o", "porting: budget", 4)] }),
    ).toBe("stop owner");
    // The way back from the owner's no is porting's own question again, answered.
    expect(
      next({
        phase: "porting",
        porting: owner,
        questions: [q("q-o", "porting: budget", 20, "retry")],
      }),
    ).toBe("porting #2");
  });

  it("does not port before the owner confirmed the contract", () => {
    expect(next({ phase: "build-green", confirmed: false })).toBe(
      "wait contract [autonomy.confirmedAt]",
    );
  });
});

describe("a phase done by a person", () => {
  const blocks = "run: phase stack-review";
  it("waits for the answer, then goes where it names", () => {
    expect(next({ phase: "stack-review", questions: [q("q-1", blocks, 5)] })).toBe(
      "wait answer [q-1]",
    );
    const d = runRoute(base({ phase: "stack-review", questions: [q("q-1", blocks, 5, "done")] }));
    expect(line(d)).toBe("step phase → done");
    expect(d.reason).toContain("q-1");
  });

  it("asks again when the answer names no next phase, and stops on a stop", () => {
    const d = runRoute(base({ phase: "stack-review", questions: [q("q-1", blocks, 5, "yes")] }));
    expect(line(d)).toBe(`park ${blocks}`);
    expect(d.reason).toContain('"yes"');
    expect(next({ phase: "stack-review", questions: [q("q-1", blocks, 5, "stop")] })).toBe(
      "stop owner",
    );
  });

  it("does not take an answer given before the run entered the phase again", () => {
    const old = [q("q-1", blocks, 5, "done")];
    expect(next({ phase: "stack-review", phaseAtMs: min(10), questions: old })).toBe(
      `park ${blocks}`,
    );
  });
});

describe("the content phase, in code", () => {
  const end = (at: number, status: "done" | "waiting" | "failed" | "limited", more = {}) => ({
    atMs: min(at),
    status,
    reason: status,
    ...more,
  });
  it("runs the content step, then goes to catalog once it went through", () => {
    expect(next({ phase: "content" })).toBe("content #1");
    expect(next({ phase: "content", steps: { content: [end(5, "done")] } })).toBe(
      "step phase → catalog",
    );
  });

  it("runs the catalog step after it, then goes to nav-strategy once it went through", () => {
    expect(next({ phase: "catalog" })).toBe("catalog #1");
    expect(next({ phase: "catalog", steps: { catalog: [end(5, "done")] } })).toBe(
      "step phase → nav-strategy",
    );
  });

  it("waits on the one question the step parked, and runs it again once it is answered", () => {
    const steps = { content: [end(5, "waiting", { question: "q-1" })] };
    expect(next({ phase: "content", steps, questions: [q("q-1", "content: cms login", 4)] })).toBe(
      "wait answer [q-1]",
    );
    const answered = [q("q-1", "content: cms login", 4, "retry")];
    expect(next({ phase: "content", steps, questions: answered })).toBe("content #2");
  });

  it("waits for the usage limit to reset, never counting it as a failure", () => {
    const limited = [end(5, "limited"), end(40, "limited", { resetMs: min(120) })];
    expect(next({ phase: "content", now: min(60), steps: { content: limited } })).toBe(
      "wait limit [content]",
    );
    expect(next({ phase: "content", now: min(121), steps: { content: limited } })).toBe(
      "content #3",
    );
    // With no reset time on record, it is probed.
    const probed = [end(5, "limited")];
    expect(next({ phase: "content", now: min(10), steps: { content: probed } })).toBe(
      "wait limit [content]",
    );
    expect(next({ phase: "content", now: min(36), steps: { content: probed } })).toBe("content #2");
  });
});

describe("from a plan and a candidate to every page at target", () => {
  it("runs one page at a time, then verifies the round, then goes to go-live", () => {
    const seq: string[] = [];
    let s = base();
    const go = (extra: Partial<RunState>) => {
      s = { ...s, ...extra };
      let d = runRoute(s);
      seq.push(line(d));
      // As the run loop does: a close is written, and the router asked again.
      while (d.do === "step" && d.step === "close") {
        s = { ...s, plan: close(s.plan as MigrationPlan, d) };
        d = runRoute(s);
        seq.push(line(d));
      }
    };
    go({});
    go({ loops: [loop("l1", "/", 10, "stop", "target")] });
    go({ loops: [...s.loops, loop("l2", "/b", 20, "stop", "target")] });
    go({ verification: ended({ do: "advance", reason: "round 0 verified the site" }) });
    go({ phase: "go-live", phaseAtMs: min(31) });
    const passed = { do: "advance" as const, reason: "every go-live source judged" };
    go({ goLive: { ...NOT_LIVE, sources: { ...NOT_LIVE.sources, next: passed, atMs: min(32) } } });
    go({ goLive: { ...s.goLive, perf: [{ atMs: min(33), status: "flat", reason: "flat" }] } });
    const golive = (status: string, at: number) => ({
      atMs: min(at),
      status,
      reason: status,
      questions: [],
    });
    go({ goLive: { ...s.goLive, ends: [golive("done", 40)] } });
    go({ phase: "done", phaseAtMs: min(41) });
    expect(seq).toEqual([
      "page / #1",
      "close /",
      "page /b #1",
      "close /b",
      "verification #1",
      "step phase → go-live",
      "go-live-sources #1",
      "perf-optimization #1",
      "go-live #1",
      "step phase → done",
      "stop done",
    ]);
  });

  it("names the pages below target in the verification's reason", () => {
    const d = runRoute(
      base({
        plan: closedPlan(["/"]),
        loops: [loop("l1", "/", 10, "stop", "target"), loop("l2", "/b", 20, "stop", "budget")],
      }),
    );
    expect(line(d)).toBe("verification #1");
    expect(d.reason).toContain("1 of 2 at target");
    expect(d.deferred).toEqual([{ page: "/b", reason: expect.stringContaining("budget") }]);
  });

  it("never reads an empty plan, or one wholly out of scope, as every page at target", () => {
    expect(next({ plan: plan([]) })).toBe("park run: pages");
    const routes = {
      state: "valid" as const,
      file: "routes.json",
      scope: { allow: ["/x"], deny: [] },
    };
    const d = runRoute(base({ routes }));
    expect(line(d)).toBe("park run: pages");
    expect(d.deferred).toHaveLength(2);
  });

  it("walks the active milestone, verifies it, then the next one with pages open, then the rest by kind", () => {
    const p = plan(["/c", "/p", "/a", "/"]);
    p.pages[0] = { ...p.pages[0], kind: "pdp" } as (typeof p.pages)[number];
    const milestones = [
      { id: "m1", resolved: ["/a"] },
      { id: "m2", resolved: ["/p"] },
    ];
    let s = base({
      plan: p,
      milestones,
      activeMilestone: "m2",
      measured: measuredAt100(["/c", "/p", "/a", "/"]),
    });
    const seq: string[] = [];
    for (let i = 0; i < 20 && seq.at(-1) !== "step phase → go-live"; i++) {
      const d = runRoute(s);
      seq.push(line(d));
      // As the run loop and the page loop record each decision.
      if (d.do === "page")
        s = { ...s, loops: [...s.loops, loop(`l${i}`, d.page, i * 10, "stop", "target")] };
      else if (d.do === "step" && d.step === "close")
        s = { ...s, plan: close(s.plan as MigrationPlan, d) };
      else if (d.do === "run")
        s = { ...s, verification: ended({ do: "advance", reason: "verified" }) };
      else if (d.do === "step" && d.step === "advance")
        s = { ...s, activeMilestone: d.to, round: d.round, verification: null };
      else if (!(d.do === "step" && d.step === "phase")) throw new Error(line(d));
    }
    expect(seq.length).toBeGreaterThanOrEqual(14);
    expect(seq).toEqual([
      ...["page /p #1", "close /p", "verification #1", "advance m1"],
      ...["page /a #1", "close /a", "verification #1", "advance site"],
      ...["page / #1", "close /", "page /c #1", "close /c", "verification #1"],
      "step phase → go-live",
    ]);
  });
});

describe("the round's verification", () => {
  const two = ["/", "/b"];
  const allClosed = { plan: closedPlan(two) };
  const tried = (...ends: Array<"inconclusive" | "killed">) =>
    ({
      tries: ends.map((end, i) => ({ atMs: min(20 + i), end, reason: `${end} ${i}` })),
      next: null,
      fell: [],
      cards: [],
    }) as RunState["verification"];

  it("runs once the active milestone's pages are closed, before any other page", () => {
    const milestones = [
      { id: "m1", resolved: ["/"] },
      { id: "m2", resolved: ["/b"] },
    ];
    const d = runRoute(base({ plan: closedPlan(["/"]), milestones, activeMilestone: "m1" }));
    expect(line(d)).toBe("verification #1");
    expect(d.facts).toMatchObject({ round: 0, milestone: "m1" });
    // With no milestone, only once every page of the plan is closed.
    expect(next({ plan: closedPlan(["/"]) })).toBe("page /b #1");
    expect(next(allClosed)).toBe("verification #1");
  });

  it("never reads a killed or an empty verification as passed: once more, then a person", () => {
    expect(next({ ...allClosed, verification: tried("killed") })).toBe("verification #2");
    const twice = { ...allClosed, verification: tried("killed", "inconclusive") };
    const d = runRoute(base(twice));
    expect(line(d)).toBe("park run: verification");
    if (d.do === "park") expect(d.question.question).toContain("inconclusive 1");
    expect(next({ ...twice, questions: [q("q-v", "run: verification", 30, "retry")] })).toBe(
      "verification #3",
    );
    expect(next({ ...twice, questions: [q("q-v", "run: verification", 30, "stop")] })).toBe(
      "stop owner",
    );
  });

  it("waits on the GitHub credential question instead of running into it, and counts from its answer", () => {
    const open = [q("q-gh", "run: github credential", 25)];
    expect(next({ ...allClosed, verification: tried("killed"), questions: open })).toBe(
      "wait answer [q-gh]",
    );
    // The try that ran into it is what the question was about: answered, it runs again, not "failed twice".
    const answered = [q("q-gh", "run: github credential", 25, "retry")];
    expect(next({ ...allClosed, verification: tried("killed"), questions: answered })).toBe(
      "verification #2",
    );
    // Another step's question parks nothing here, and the bound holds as before.
    const other = [q("q-x", "run: candidate", 25)];
    expect(next({ ...allClosed, verification: tried("killed", "killed"), questions: other })).toBe(
      "park run: verification",
    );
  });

  it("sends its pages back: a fallen one by its reading, a carded one by its cards, then opens the round", () => {
    const sent = ended(
      { do: "round", round: 1, pages: ["/", "/b"], reason: "round 0 failed" },
      { runId: "r-v", fell: [{ page: "/", score: 80, target: 95 }], cards: ["c-1"] },
    );
    let s = base({
      ...allClosed,
      verification: sent,
      loops: [loop("l1", "/", 10, "stop", "target"), loop("l2", "/b", 12, "stop", "target")],
    });
    const first = runRoute(s);
    expect(first).toMatchObject({
      ...{ do: "step", step: "reopen", page: "/", to: "code" },
      reading: { run: "r-v", score: 80, target: 95 },
    });
    s = { ...s, plan: reopen(s.plan as MigrationPlan, "/") };
    const second = runRoute(s);
    // At its target by score, so the reason is the cards, never a reading.
    expect(second).toMatchObject({ do: "step", step: "reopen", page: "/b", cards: ["c-1"] });
    expect(second).not.toHaveProperty("reading");
    s = { ...s, plan: reopen(s.plan as MigrationPlan, "/b") };
    expect(line(runRoute(s))).toBe("round 1 [/,/b]");
    // The round opened: its verification is a new one, and the pages' old "target" loops are the last round's.
    s = {
      ...s,
      round: 1,
      verification: null,
      roundStart: { round: 1, atMs: min(30), pages: ["/", "/b"] },
    };
    expect(line(runRoute(s))).toBe("page / #1");
  });

  it("leaves a done a person set, and says so", () => {
    const p = plan();
    (p.pages[1] as (typeof p.pages)[number]).status = "done";
    (p.pages[0] as (typeof p.pages)[number]).status = "done";
    const sent = ended(
      { do: "round", round: 1, pages: ["/b"], reason: "cards" },
      { cards: ["c-1"] },
    );
    const d = runRoute(base({ plan: p, verification: sent }));
    expect(line(d)).toBe("round 1 [/b]");
    expect(d.deferred).toEqual([{ page: "/b", reason: expect.stringContaining("by hand") }]);
  });

  it("parks its question, and goes on only on the owner's advance", () => {
    const asks = {
      ...allClosed,
      verification: ended({ do: "ask", reason: "the budget is spent" }),
    };
    const d = runRoute(base(asks));
    expect(line(d)).toBe("park run: verification r0");
    if (d.do === "park") expect(d.question.options).toEqual(["advance", "stop"]);
    const said = (a?: string) => [q("q-a", "run: verification r0", 40, a)];
    expect(next({ ...asks, questions: said() })).toBe("wait answer [q-a]");
    expect(next({ ...asks, questions: said("advance") })).toBe("step phase → go-live");
    expect(next({ ...asks, questions: said("stop") })).toBe("stop owner");
    // Another round's question is not this one's answer.
    expect(next({ ...asks, round: 1, questions: said("advance") })).toBe(
      "park run: verification r1",
    );
  });

  it("ends the fix loop in stack-review when nothing is merged", () => {
    const passed = { ...allClosed, verification: ended({ do: "advance", reason: "ok" }) };
    expect(next(passed)).toBe("step phase → go-live");
    expect(next({ ...passed, stackPrs: true })).toBe("step phase → stack-review");
  });

  it("moves to the next milestone in a round of its own", () => {
    const milestones = [
      { id: "m1", resolved: ["/"] },
      { id: "m2", resolved: ["/b"] },
    ];
    const d = runRoute(
      base({
        plan: closedPlan(["/"]),
        milestones,
        activeMilestone: "m1",
        round: 3,
        verification: ended({ do: "advance", reason: "ok" }),
      }),
    );
    expect(d).toMatchObject({ do: "step", step: "advance", from: "m1", to: "m2", round: 4 });
  });
});

describe("pages side by side", () => {
  const P = ["/", "/b", "/c", "/d"];
  const many = (extra: Partial<RunState> = {}) => ({
    ...{ plan: plan(P), measured: measuredAt100(P) },
    ...extra,
  });
  const beside = (inHand: string[], extra: Partial<RunState> = {}) =>
    next(many({ inHand, seats: 5, loops: inHand.map((p) => loop(`l${p}`, p, 590)), ...extra }));

  it("opens the next page while an agent is free, up to its most", () => {
    expect(MAX_PAGES).toBe(3);
    expect(beside(["/"])).toBe("page /b #1");
    expect(beside(["/", "/b"])).toBe("page /c #1");
    expect(beside(["/", "/b", "/c"])).toBe("wait page [/ /b /c]");
    expect(beside(["/"], { seats: 0 })).toBe("wait page [/]");
    // Not read is never room.
    expect(beside(["/"], { seats: undefined })).toBe("wait page [/]");
  });

  it("decides as before with no page in hand, whatever the seats", () => {
    for (const extra of [{}, { inHand: [] }, { inHand: [], seats: 5 }, { seats: 0 }])
      expect(runRoute(base(many(extra)))).toEqual(runRoute(base(many())));
  });

  it("closes a page that ended beside one in hand", () => {
    const loops = [loop("l1", "/", 500), loop("l2", "/b", 510, "stop", "target")];
    expect(beside(["/"], { loops })).toBe("close /b");
  });

  it("changes no phase, verifies, asks and stops nothing while a page is in hand", () => {
    const b = ["/", "/b"];
    const two = { plan: plan(b), measured: measuredAt100(b) };
    const held = (extra: Partial<RunState>, alone: string) => {
      expect(next({ ...two, ...extra })).toBe(alone);
      expect(beside(["/"], { ...two, ...extra })).toBe("wait page [/]");
    };
    // The next slice is not ported: porting would be entered under the page in hand.
    const sliced = plan(b);
    Object.assign(sliced.pages[1] as object, { kind: "pdp", components: ["Buy"] });
    sliced.components = [{ name: "Buy", scope: "page", status: "pending" }] as never;
    held(
      { plan: { ...sliced, pages: sliced.pages.slice(1) }, slices: [["/"]] },
      "step phase → porting",
    );
    held({ plan: closedPlan(b, b) }, "verification #1");
    held(
      {
        loops: [loop("l1", "/b", 1, "failed"), loop("l2", "/b", 9, "failed")],
        plan: closedPlan(["/"], b),
      },
      "park run: page /b",
    );
    held({ phase: "done" }, "stop done");
    held({ leaseHeldBy: "host/run-1" }, "wait lease [host/run-1]");
  });

  it("does not go past a page somebody else holds", () => {
    const p = plan(P);
    Object.assign(p.pages[1] as object, {
      claim: { token: "t", by: "host/loop-9", heartbeatAt: iso(599) },
    });
    expect(beside(["/"], { plan: p })).toBe("wait page [/]");
  });

  it("opens no page into a usage limit one of them met, and counts them as one try of it", () => {
    const loops = [loop("l1", "/", 590), loop("l2", "/b", 591, "paused", "usage-limit")];
    expect(beside(["/"], { loops })).toBe("wait page [/]");
    // A page before the limited one in the order, freed meanwhile, neither.
    const after = [loop("l2", "/b", 590), loop("l3", "/c", 591, "paused", "usage-limit")];
    expect(beside(["/b"], { loops: after })).toBe("wait page [/b]");

    const tries = (n: number) =>
      Array.from({ length: n }, (_, i) =>
        ["/", "/b", "/c"].map((p, k) => ({
          ...loop(`l${i}${p}`, p, i * 40, "paused", "usage-limit"),
          startMs: min(i * 40) + k,
        })),
      ).flat();
    const at = (n: number) => ({ loops: tries(n), now: min(2000) });
    expect(next(many(at(MAX_LIMIT_TRIES - 1)))).toBe(`page / #${MAX_LIMIT_TRIES}`);
    expect(next(many(at(MAX_LIMIT_TRIES)))).toBe("park run: limit");
  });

  it("takes no question of a page worked beside it for its own", () => {
    const loops = [loop("l1", "/", 10, "stop", "budget"), loop("l2", "/b", 11)];
    const theirs = { ...q("q-router-1", "card C-9", 12), page: "/b" };
    const d = (extra: Partial<RunState>) =>
      runRoute(base(many({ loops, inHand: ["/b"], seats: 5, ...extra }))).deferred[0]?.reason;
    expect(d({ questions: [theirs] })).toMatch(/^its loop stopped/);
    // An approval names no page: the loop that parked it does, at its end.
    const approval = q("approval-1", "C-9", 12);
    const named = { ...loop("l2", "/b", 11, "waiting"), questions: ["approval-1"] };
    expect(
      d({ questions: [approval], loops: [loops[0] as PageLoopRun, named], inHand: [] }),
    ).toMatch(/^its loop stopped/);
    expect(d({ questions: [{ ...theirs, page: "/" }] })).toBe("waits for q-router-1");
  });
});

describe("what it waits for", () => {
  it("another run loop, a page someone's loop holds, the usage limit", () => {
    expect(next({ leaseHeldBy: "host/run-1" })).toBe("wait lease [host/run-1]");
    const held = plan();
    held.pages[0] = {
      ...held.pages[0],
      claim: { token: "t", by: "host/loop-1", heartbeatAt: iso(599) },
    } as (typeof held.pages)[number];
    expect(next({ plan: held })).toBe("wait page [host/loop-1]");
    // An expired one is a dead loop's: the page is run again.
    held.pages[0] = {
      ...held.pages[0],
      claim: { token: "t", by: "x", heartbeatAt: iso(500) },
    } as (typeof held.pages)[number];
    expect(next({ plan: held, loops: [loop("l1", "/", 400)] })).toBe("page / #2");
    expect(next({ loops: [loop("l1", "/", 590, "paused", "usage-limit")] })).toBe(
      "wait limit [l1]",
    );
  });

  it("the usage limit until its reset time on record, or else until the clock says to try it again", () => {
    const limited = (at: number, resetAt?: number) => ({
      ...loop("l1", "/", at, "paused", "usage-limit"),
      ...(resetAt === undefined ? {} : { resetMs: min(resetAt) }),
    });
    // No reset time: tried again 30 minutes after the loop ended (it ended at 595), never on "started again".
    const probe = runRoute(base({ loops: [limited(590)] }));
    expect(probe).toMatchObject({ do: "wait", for: "limit", until: min(625) });
    expect(next({ loops: [limited(590)], now: min(625) })).toBe("page / #2");
    // A reset time ahead holds past the probe; once it passed, the page runs again.
    expect(runRoute(base({ loops: [limited(590, 700)], now: min(650) }))).toMatchObject({
      do: "wait",
      until: min(700),
    });
    expect(next({ loops: [limited(590, 700)], now: min(700) })).toBe("page / #2");
    // A reset time from before the loop ended belongs to an older limit: it is probed instead.
    expect(runRoute(base({ loops: [limited(590, 100)] }))).toMatchObject({ until: min(625) });
  });

  it("a page run again after a shutdown, but asked about after it lost its page twice", () => {
    const stopped = [
      loop("l1", "/", 10, "paused", "stopped"),
      loop("l2", "/", 20, "paused", "stopped"),
    ];
    expect(next({ loops: stopped })).toBe("page / #3");
    const lost = [loop("l1", "/", 10, "paused"), loop("l2", "/", 20, "paused")];
    expect(next({ loops: lost })).toBe("park run: page /");
  });

  it("moves past a page that waits for a person, and waits once every open page does", () => {
    const loops = [loop("l1", "/", 10, "waiting", "answer")];
    const parked = [q("q-router-1", "page /: merge of PR 7", 12)];
    expect(next({ loops, questions: parked })).toBe("page /b #1");
    const both = [...loops, loop("l2", "/b", 20, "waiting", "answer")];
    const two = [...parked, q("q-router-2", "page /b: merge of PR 8", 22)];
    expect(next({ loops: both, questions: two })).toBe("wait answer [q-router-1 q-router-2]");
    // Answered after the loop ended: it goes on.
    const done = [
      { ...(two[0] as Question), status: "answered", answer: "done", ts: iso(30) },
      two[1] as Question,
    ];
    expect(next({ loops: both, questions: done })).toBe("page / #2");
  });

  it("waits for a question asked before the page's last loop began, and asks no second one", () => {
    const older = [q("q-router-1", "card C-1", 3)];
    const again = loop("l2", "/", 10, "waiting", "answer");
    const named = { loops: [{ ...again, questions: ["q-router-1"] }], questions: older };
    expect(next(named)).toBe("page /b #1");
    // An end that names nothing is still a page that stopped for no reason a person can see.
    expect(next({ loops: [again], questions: older })).toBe("park run: page /");
  });

  it("holds a page whose loop stopped on a question, and runs it again once it is answered", () => {
    const loops = [
      loop("l1", "/", 10, "stop", "nothing-measured"),
      loop("l2", "/b", 20, "stop", "target"),
    ];
    const left = q("q-router-1", "page /: measurement", 14);
    const plan = closedPlan(["/b"]);
    expect(next({ plan, loops, questions: [left] })).toBe("wait answer [q-router-1]");
    const retried = { ...left, status: "answered", answer: "retry", ts: iso(30) };
    expect(next({ plan, loops, questions: [retried] })).toBe("page / #2");
  });

  it("asks about a loop that ended waiting with nothing open, instead of running it for ever", () => {
    expect(next({ loops: [loop("l1", "/", 10, "stuck")] })).toBe("park run: page /");
  });
});

describe("a page whose loop fails", () => {
  const failed = [loop("l1", "/", 10, "failed"), loop("l2", "/", 20, "failed")];
  it("runs it once more, then asks, and goes on after a retry", () => {
    expect(next({ loops: failed.slice(0, 1) })).toBe("page / #2");
    expect(next({ loops: failed })).toBe("park run: page /");
    // Parked, the page waits for its answer and the next page starts.
    expect(next({ loops: failed, questions: [q("q-1", "run: page /", 30)] })).toBe("page /b #1");
    const b = [...failed, loop("l3", "/b", 40, "stop", "target")];
    expect(
      next({ plan: closedPlan(["/b"]), loops: b, questions: [q("q-1", "run: page /", 30)] }),
    ).toBe("wait answer [q-1]");
    expect(next({ loops: failed, questions: [q("q-1", "run: page /", 30, "retry")] })).toBe(
      "page / #3",
    );
    // "stop" leaves that page, not the run.
    expect(next({ loops: failed, questions: [q("q-1", "run: page /", 30, "stop")] })).toBe(
      "page /b #1",
    );
  });
});

describe("the candidate's URL", () => {
  it("is what a person answers, recorded by the run loop; anything else is not an address", () => {
    const ask = (answer?: string) =>
      next({ candidate: null, questions: [q("q-1", "run: candidate", 5, answer)] });
    expect(ask()).toBe("wait answer [q-1]");
    expect(ask(" https://preview.example.com/ ")).toBe("candidate https://preview.example.com/");
    expect(ask("http://127.0.0.1:4310")).toBe("candidate http://127.0.0.1:4310/");
    // Recorded by hand: the run goes on, as with any `need`.
    expect(ask("retry")).toBe("park run: candidate");
    expect(ask("stop")).toBe("stop owner");
    // Not an absolute http(s) address, or production itself: never recorded, and asked again.
    const prod = plan().url;
    expect(prod).toMatch(/^https:/);
    for (const said of ["preview.example.com", "ftp://example.com", "https://a b", `${prod}/x`])
      expect(ask(said), said).toBe("park run: candidate");
    // Production by another of its names: www or apex, or the source's address the plan does not carry.
    const host = new URL(prod).host;
    const other = host.startsWith("www.") ? host.slice(4) : `www.${host}`;
    const prodUrls = [prod, "https://shop.example.net"];
    for (const said of [
      `https://${other}/`,
      "https://www.shop.example.net",
      "https://shop.example.net",
    ])
      expect(
        next({ candidate: null, prodUrls, questions: [q("q-1", "run: candidate", 5, said)] }),
        said,
      ).toBe("park run: candidate");
    // Once recorded, the question is history.
    expect(
      next({
        candidate: "https://preview.example.com/",
        questions: [q("q-1", "run: candidate", 5, "https://x.example.com")],
      }),
    ).not.toMatch(/candidate/);
  });
});

describe("what it needs before any page", () => {
  it("the contract, the plan, the candidate, valid routes", () => {
    expect(next({ confirmed: false })).toBe("park run: contract");
    expect(next({ plan: null })).toBe("park run: plan");
    expect(next({ candidate: null })).toBe("park run: candidate");
    const routes = { state: "invalid" as const, reason: "bad", file: "routes.json" };
    expect(next({ routes })).toBe("park run: routes");
    expect(next({ confirmed: false, questions: [q("q-1", "run: contract", 5)] })).toBe(
      "wait answer [q-1]",
    );
    expect(next({ confirmed: false, questions: [q("q-1", "run: contract", 5, "stop")] })).toBe(
      "stop owner",
    );
  });
});

it("decides the same on inputs in any order", () => {
  const s = base({
    plan: closedPlan(["/"]),
    loops: [loop("l2", "/b", 20, "waiting"), loop("l1", "/", 10, "stop", "target")],
    questions: [q("q-2", "page /b: x", 22), q("q-1", "run: phase fix", 1, "x")],
  });
  const d = runRoute(s);
  const r = runRoute({
    ...s,
    loops: [...s.loops].reverse(),
    questions: [...s.questions].reverse(),
  });
  expect(r).toEqual(d);
  expect(line(d)).toBe("wait answer [q-2]");
});

describe("a page at its target", () => {
  it("is written done with the measurement behind it, and the run moves on; the milestone waits for its verification", () => {
    const milestones = [
      { id: "m1", resolved: ["/"] },
      { id: "m2", resolved: ["/b"] },
    ];
    const d = runRoute(
      base({ milestones, activeMilestone: "m1", loops: [loop("l1", "/", 10, "stop", "target")] }),
    );
    expect(d).toMatchObject({
      ...{ do: "step", step: "close", page: "/", next: "/b" },
      closed: { score: 100, target: 95, run: "r-0", measuredAt: iso(0), loop: "l1" },
    });
    expect(d).not.toHaveProperty("milestone");
    // A milestone with a page still open stays active.
    const wide = [{ id: "m1", resolved: ["/", "/b"] }];
    const same = runRoute(
      base({
        milestones: wide,
        activeMilestone: "m1",
        loops: [loop("l1", "/", 10, "stop", "target")],
      }),
    );
    expect(same).toMatchObject({ step: "close", next: "/b" });
    expect(same).not.toHaveProperty("milestone");
  });

  it("is not written done on a loop's word alone: a measurement on record has to show it", () => {
    const loops = [loop("l1", "/", 10, "stop", "target")];
    expect(next({ loops, measured: {} })).toBe("park run: page /");
    const low = { "/": { target: 95, reading: { ...scored(80), runId: "r-0", atMs: min(0) } } };
    expect(next({ loops, measured: low })).toBe("park run: page /");
  });

  it("is reopened when a later run measures it below target, and its loop runs again", () => {
    const fell = { target: 95, reading: { ...scored(82), runId: "r-9", atMs: min(100) } };
    const loops = [loop("l1", "/", 10, "stop", "target")];
    const d = runRoute(
      base({ plan: closedPlan(["/"]), loops, measured: { ...measuredAt100(), "/": fell } }),
    );
    expect(d).toMatchObject({
      ...{ do: "step", step: "reopen", page: "/", to: "code" },
      reading: {
        ...{ run: "r-9", score: 94, target: 95 },
        below: [{ group: "visual", score: 82, target: 95 }],
      },
    });
    expect(d.reason).toMatch(/closed at 100 in r-0.*r-9.*below its target: visual 82 of 95/);
    // Reopened, its last loop's "target" is older than the measurement: the page is worked again.
    expect(next({ loops, measured: { ...measuredAt100(), "/": fell } })).toBe("page / #2");
  });

  it("a page whose average is at target and a group is not is never written done; a hole reopens nothing", () => {
    const loops = [loop("l1", "/", 10, "stop", "target")];
    const at = (r: ReturnType<typeof scored>, m: number) => ({
      ...measuredAt100(),
      "/": { target: 95, reading: { ...r, runId: "r-9", atMs: min(m) } },
    });
    const d = runRoute(base({ loops, measured: at(scored(100, 100, 92), 5) }));
    expect(d.do).toBe("park");
    expect(JSON.stringify(d)).toContain("seo 92 of 100");
    const done = { plan: closedPlan(["/"]), loops };
    expect(next({ ...done, measured: at(scored(100, 100, null), 100) })).toBe("page /b #1");
    expect(runRoute(base({ ...done, measured: at(scored(100, 100, 92), 100) }))).toMatchObject({
      step: "reopen",
    });
  });

  it("stays done on a measurement from before it closed, or at target", () => {
    const loops = [loop("l1", "/", 10, "stop", "target")];
    const old = { target: 95, reading: { ...scored(82), runId: "r-0", atMs: min(0) } };
    const ok = { target: 95, reading: { ...scored(96), runId: "r-9", atMs: min(100) } };
    for (const m of [old, ok])
      expect(
        next({ plan: closedPlan(["/"]), loops, measured: { ...measuredAt100(), "/": m } }),
      ).toBe("page /b #1");
  });

  it("a person's done is not reopened, and its number is said, not counted at target", () => {
    const p = plan();
    (p.pages[0] as (typeof p.pages)[number]).status = "done";
    const low = { target: 95, reading: { ...scored(82), runId: "r-9", atMs: min(100) } };
    const d = runRoute(
      base({
        plan: p,
        loops: [loop("l2", "/b", 20, "stop", "budget")],
        measured: { ...measuredAt100(), "/": low },
      } as Partial<RunState>),
    );
    expect(line(d)).toBe("verification #1");
    expect(d.reason).toContain("0 of 2 at target");
    expect(d.deferred).toContainEqual({
      page: "/",
      reason: expect.stringMatching(/by hand.*r-9.*82/),
    });
  });
});

describe("go-live", () => {
  const live = (g: Partial<RunState["goLive"]>, extra: Partial<RunState> = {}) =>
    base({
      ...{ phase: "go-live", phaseAtMs: min(0), round: 2, plan: closedPlan(["/", "/b"]) },
      goLive: { ...NOT_LIVE, ...g },
      ...extra,
    });
  const go = (g: Partial<RunState["goLive"]>, extra: Partial<RunState> = {}) =>
    line(runRoute(live(g, extra)));
  const sources = (next: NonNullable<RunState["goLive"]["sources"]["next"]>, at = 10) => ({
    sources: { next, atMs: min(at), cards: ["benchmark:mobile:home-to-plp"], tries: [] },
  });
  const tried = (n: number) => ({
    sources: {
      ...NOT_LIVE.sources,
      tries: Array.from({ length: n }, (_, i) => ({
        atMs: min(10 + i),
        end: "inconclusive" as const,
        reason: "go-live is held: benchmark could not judge (not timed: mobile pdp-entry)",
      })),
    },
  });
  const advance = { do: "advance" as const, reason: "every source judged" };
  const perfEnd = (status: string, at = 20) => ({ atMs: min(at), status, reason: status });
  const gate = (
    status: string,
    at: number,
    questions: RunState["goLive"]["ends"][0]["questions"] = [],
  ) => ({
    atMs: min(at),
    status,
    reason: `${status} at ${at}`,
    questions,
  });

  it("waits for the contract, and a candidate on this machine is one question that says what to do", () => {
    expect(go({}, { confirmed: false })).toBe("wait contract [autonomy.confirmedAt]");
    const d = runRoute(live({}, { candidate: "http://localhost:3000" }));
    expect(line(d)).toBe("park run: go-live candidate");
    if (d.do === "park")
      expect(d.question.question).toMatch(/dev server.*Deploy.*parity\.preview.*"retry"/);
    const retried = [q("q-c", "run: go-live candidate", 5, "retry")];
    expect(go({}, { questions: retried })).toBe("go-live-sources #1");
  });

  it("each of its steps waits on the GitHub credential question, and a try before its answer is no failure", () => {
    const open = [q("q-gh", "run: github credential", 15)];
    const answered = [q("q-gh", "run: github credential", 15, "retry")];
    expect(go({}, { questions: open })).toBe("wait answer [q-gh]");
    expect(go(sources(advance), { questions: open })).toBe("wait answer [q-gh]");
    const refused = { ...sources(advance), perf: [perfEnd("flat")], ends: [gate("failed", 12)] };
    expect(go(refused, { questions: open })).toBe("wait answer [q-gh]");
    // Two tries of the sources before the answer, one of the gate: tried again, not held for a person.
    expect(go(tried(2), { questions: answered })).toBe("go-live-sources #1");
    const gates = { ...refused, ends: [gate("failed", 11), gate("failed", 12)] };
    expect(go(gates, { questions: answered })).toBe("go-live #3");
    // Without it, the same records are the two failures they are.
    expect(go(tried(2))).toBe("park run: go-live r2");
    expect(go(gates)).toBe("park run: go-live");
  });

  it("runs the sources, then the one perf optimization, then the gate, and done only on its done", () => {
    expect(go({})).toBe("go-live-sources #1");
    expect(go(sources(advance))).toBe("perf-optimization #1");
    // Once per run: an optimization that ended, even unmeasured, is not run again.
    expect(go({ ...sources(advance), perf: [perfEnd("unmeasured")] })).toBe("go-live #1");
    const done = { ...sources(advance), perf: [perfEnd("flat")], ends: [gate("done", 30)] };
    expect(go(done)).toBe("step phase → done");
  });

  it("sends the sources' cards back to the fix loop in a new round: reopen, round, then the fix phase", () => {
    const round = {
      do: "round" as const,
      round: 3,
      pages: ["/"],
      reason: "the go-live sources filed 1 card(s) on /",
    };
    const d = runRoute(live(sources(round)));
    expect(d).toMatchObject({
      do: "step",
      step: "reopen",
      page: "/",
      cards: ["benchmark:mobile:home-to-plp"],
    });
    const reopened = reopen(closedPlan(["/", "/b"]), "/");
    expect(go(sources(round), { plan: reopened })).toBe("round 3 [/]");
    // The round opened after the phase was entered: back to the fix loop, where the page is worked again.
    const opened = {
      roundStart: { round: 3, atMs: min(12), pages: ["/"] },
      round: 3,
      plan: reopened,
    };
    expect(go({ roundSincePhase: true }, opened)).toBe("step phase → fix");
    expect(next({ ...opened, phase: "fix", phaseAtMs: min(13) })).toBe("page / #1");
  });

  it("a try that ended nothing runs again once, then one question: retry, advance or stop", () => {
    expect(go(tried(1))).toBe("go-live-sources #2");
    const d = runRoute(live(tried(2)));
    expect(line(d)).toBe("park run: go-live r2");
    if (d.do === "park") {
      expect(d.question.options).toEqual(["retry", "advance", "stop"]);
      expect(d.question.question).toContain("not timed: mobile pdp-entry");
    }
    expect(go(tried(2), { questions: [q("q-h", "run: go-live r2", 20)] })).toBe(
      "wait answer [q-h]",
    );
    expect(go(tried(2), { questions: [q("q-h", "run: go-live r2", 20, "retry")] })).toBe(
      "go-live-sources #1",
    );
    expect(go(tried(2), { questions: [q("q-h", "run: go-live r2", 20, "advance")] })).toBe(
      "perf-optimization #1",
    );
    expect(go(tried(2), { questions: [q("q-h", "run: go-live r2", 20, "stop")] })).toBe(
      "stop owner",
    );
  });

  it("a source's own question is waited on, and its answer reads the sources again", () => {
    const ask = {
      do: "ask" as const,
      reason: "go-live is held: drift: README.md",
      questions: ["q-d"],
    };
    expect(go(sources(ask), { questions: [q("q-d", "go-live: drift b", 9)] })).toBe(
      "wait answer [q-d]",
    );
    expect(go(sources(ask), { questions: [q("q-d", "go-live: drift b", 15, "deferred")] })).toBe(
      "go-live-sources #1",
    );
    // No question of its own: the run's.
    expect(go(sources({ ...ask, questions: [] }))).toBe("park run: go-live r2");
  });

  it("two perf tries that did not end it ask a person", () => {
    const g = {
      ...sources(advance),
      perf: [perfEnd("inconclusive", 20), perfEnd("inconclusive", 25)],
    };
    expect(go({ ...g, perf: g.perf.slice(0, 1) })).toBe("perf-optimization #2");
    expect(go(g)).toBe("park run: perf-optimization");
  });

  it("the gate waits on the hand-over, asks for the cutover once it is answered, and a no stops the run", () => {
    const g = { ...sources(advance), perf: [perfEnd("flat")] };
    const hand = [{ item: "deploy", id: "q-1" }];
    expect(
      go(
        { ...g, ends: [gate("waiting", 30, hand)] },
        { questions: [q("q-1", "go-live: deploy", 30)] },
      ),
    ).toBe("wait answer [q-1]");
    // Answered after the gate ran: the gate reads it.
    expect(
      go(
        { ...g, ends: [gate("waiting", 30, hand)] },
        { questions: [q("q-1", "go-live: deploy", 31, "done")] },
      ),
    ).toBe("go-live #2");
    // Every hand-over done, the cutover items not passing: one question that says how to record them.
    const all = [{ item: "deploy", id: "q-1", answer: "done" }];
    const d = runRoute(
      live(
        { ...g, ends: [gate("waiting", 32, all)] },
        { questions: [q("q-1", "go-live: deploy", 31, "done")] },
      ),
    );
    expect(line(d)).toBe("park run: go-live cutover");
    if (d.do === "park") expect(d.question.question).toContain("parity qa checklist record");
    const no = [{ item: "dns", id: "q-3", answer: "stop" }];
    expect(go({ ...g, ends: [gate("failed", 40, no)] })).toBe("stop owner");
  });

  it("a gate that is not ready twice in a row is a person's", () => {
    const g = { ...sources(advance), perf: [perfEnd("flat")] };
    expect(go({ ...g, ends: [gate("not-ready", 30)] })).toBe("go-live #2");
    expect(go({ ...g, ends: [gate("not-ready", 30), gate("inconclusive", 31)] })).toBe(
      "park run: go-live",
    );
    // An end from before the phase was entered again is not this visit's.
    expect(
      go({ ...g, ends: [gate("not-ready", 30), gate("not-ready", 31)] }, { phaseAtMs: min(35) }),
    ).toBe("go-live #1");
  });
});

describe("porting by slices (#1078)", () => {
  const sliced = (): MigrationPlan => {
    const p = plan(["/", "/p/x"]);
    p.pages.forEach((row, i) => {
      row.components = [i ? "Buy" : "Hero"];
    });
    p.components = ["Hero", "Buy"].map((name) => ({
      ...{ name, role: name, scope: "page", origin: "both", status: "pending", file: null },
    }));
    return p;
  };
  const home = () => {
    const p = sliced();
    (p.pages[0] as (typeof p.pages)[number]).status = "done";
    (p.components[0] as (typeof p.components)[number]).status = "done";
    return p;
  };

  it("sends the run back to porting for the next page, once, and never a run that has no slice", () => {
    const d = runRoute(base({ plan: home(), slices: [["/"]] }));
    expect(line(d)).toBe("step phase → porting");
    expect(d).toMatchObject({ slice: ["/p/x"] });
    // A component left pending after its slice (the owner said skip) is no reason to port it again.
    expect(next({ plan: home(), slices: [["/"], ["/p/x"]] })).toBe("page /p/x #1");
    // As recorded before there were slices.
    expect(next({ plan: home(), slices: [] })).toBe("page /p/x #1");
    expect(next({ plan: home() })).toBe("page /p/x #1");
  });

  it("opens the first slice with the active milestone's first page", () => {
    const steps = { transpile: [{ atMs: min(5), status: "done" as const }] };
    const at = { phase: "transpile", plan: sliced(), steps };
    expect(runRoute(base(at))).toMatchObject({ to: "porting", slice: ["/"] });
    const milestones = [{ id: "m", resolved: ["/p/x"] }];
    expect(runRoute(base({ ...at, milestones, activeMilestone: "m" }))).toMatchObject({
      ...{ to: "porting", slice: ["/p/x"] },
    });
  });
});

describe("the inventory (#1066)", () => {
  const end = (
    at: number,
    status: "done" | "failed",
    said = status === "done" ? "complete" : "failed",
  ) => ({
    atMs: min(at),
    status,
    said,
    reason: `${said} at ${at}`,
  });
  const none = { inventory: [] };

  it("is the run's first step once the contract is confirmed, and never before it", () => {
    expect(next({ phase: "discovery", steps: none })).toBe("inventory #1");
    expect(next({ phase: "repo-setup", steps: none })).toBe("inventory #1");
    expect(next({ phase: "discovery", steps: none, confirmed: false })).toMatch(/^wait contract/);
  });

  it("runs beside repo-setup and the template: while it runs, their steps are decided", () => {
    const running: RunState["running"] = ["inventory"];
    expect(next({ phase: "discovery", steps: none, running })).toBe("discovery #1");
    expect(next({ phase: "repo-setup", steps: none, running })).toBe("target-repo #1");
    expect(next({ phase: "template-bootstrap", steps: none, running })).toBe("template #1");
  });

  it("triage and porting wait for it, and go on once it went through, partial included", () => {
    const running: RunState["running"] = ["inventory"];
    for (const phase of ["porting", "triage", "fix"])
      expect(next({ phase, steps: none, running }), phase).toBe("wait step [inventory]");
    expect(next({ phase: "porting", steps: { inventory: [end(5, "done")] } })).toBe("porting #1");
    expect(next({ phase: "porting", steps: { inventory: [end(5, "done", "partial")] } })).toBe(
      "porting #1",
    );
  });

  it("the plan waits for it, and the target repository is set up meanwhile", () => {
    const running: RunState["running"] = ["inventory"];
    const at = { phase: "reconcile", phaseAtMs: min(1) };
    expect(next({ ...at, steps: none, running })).toBe("target-repo #1");
    const ready = { ...none, "target-repo": [end(3, "done")] };
    expect(next({ ...at, steps: ready, running })).toBe("wait step [inventory]");
    expect(next({ ...at, steps: { ...ready, inventory: [end(5, "done")] } })).toBe("plan #1");
    // A repository that waits for a person does not hold the plan up once the inventory is there.
    const parked = [{ ...end(3, "failed"), status: "waiting" as const, question: "q-r" }];
    const steps = { inventory: [end(5, "done")], "target-repo": parked };
    expect(next({ ...at, steps, questions: [q("q-r", "x", 3)] })).toBe("plan #1");
    // Set up already: `repo-setup` does it again only when the run was sent back there after the template.
    const setup = { phase: "repo-setup", phaseAtMs: min(9) };
    const done = { ...ready, inventory: [end(5, "done")], plan: [end(7, "done")] };
    expect(next({ ...setup, steps: done })).toBe("step phase → template-bootstrap");
    expect(next({ ...setup, steps: { ...done, template: [end(8, "done")] } })).toBe(
      "target-repo #1",
    );
  });

  it("two failures stop the plan with the reason; a plan already made waits for nothing", () => {
    const at = { phase: "reconcile", phaseAtMs: min(1) };
    const twice = {
      inventory: [end(5, "failed"), end(8, "failed")],
      "target-repo": [end(3, "done")],
    };
    const d = runRoute(base({ ...at, steps: twice }));
    expect(line(d)).toBe("park run: inventory");
    if (d.do === "park") expect(d.question.question).toContain("failed at 8");
    // A record from before this order: planned with no inventory. Never waited for, never planned again.
    const old = {
      ...{ plan: [end(4, "done")], "target-repo": [end(6, "done")], golden: [end(7, "done")] },
      ...none,
    };
    const running: RunState["running"] = ["inventory"];
    expect(next({ ...at, steps: old, running })).toBe("step phase → repo-setup");
    expect(next({ phase: "template-bootstrap", steps: old, running })).toBe("template #1");
  });

  it("a failure is tried again; twice stops the run before triage with the reason, never during the setup", () => {
    const once = { inventory: [end(5, "failed")] };
    expect(next({ phase: "repo-setup", steps: once })).toBe("inventory #2");
    const twice = { inventory: [end(5, "failed"), end(8, "failed")] };
    // The setup does not need it: it goes on.
    expect(next({ phase: "repo-setup", steps: twice })).toBe("target-repo #1");
    const d = runRoute(base({ phase: "triage", steps: twice }));
    expect(line(d)).toBe("park run: inventory");
    if (d.do === "park") expect(d.question.question).toContain("failed at 8");
    // A person's retry counts from the answer.
    const retried = [q("q-inv", "run: inventory", 9, "retry")];
    expect(next({ phase: "triage", steps: twice, questions: retried })).toBe("inventory #3");
  });
});

/** An optimize run's rounds as `optimizeOf` reads them: none yet, the baseline's lowest page at 60. */
const opt = (
  extra: Partial<NonNullable<RunState["optimize"]>> = {},
): NonNullable<RunState["optimize"]> => ({
  budget: { target: 90, rounds: 5, minutes: 240, usd: 20 },
  pages: ["/p/shoe", "/"],
  rounds: [],
  spentUsd: 0,
  unpriced: 0,
  lowest: { score: 60, at: "/p/shoe (mobile)", measured: 4, notMeasured: 0, from: "baseline" },
  ...extra,
});

describe("an optimize run (#1069)", () => {
  const done = (at: number, said = "done"): RunState["steps"][keyof RunState["steps"]] => [
    { atMs: min(at), status: "done", said },
  ];
  /**
   * The run carried out as the run loop does, from `phase` on: each step ends done, each phase change moves on, and
   * each optimization round ends `flat` on a cause of its own, in the round the router opened.
   */
  function walk(from: string, extra: Partial<RunState>, stop: string) {
    const seq: string[] = [];
    let steps: Partial<RunState["steps"]> = { "target-repo": done(1) };
    let goLive = NOT_LIVE;
    let at = 5;
    let phaseAtMs = min(2);
    let round = 0;
    let optimize = extra.kind === "optimize" ? opt() : undefined;
    const changes: RunDecision[] = [];
    for (let phase = from; seq.length < 20; ) {
      const d = runRoute(
        base({
          ...{ phase, phaseAtMs, steps, goLive, round, now: phaseAtMs + 60_000 },
          ...(optimize ? { optimize } : {}),
          ...extra,
        }),
      );
      seq.push(`${phase}: ${line(d)}`);
      if (d.do === "run" && d.step === "perf-optimization") {
        const atMs = min(at++);
        goLive = {
          ...goLive,
          perf: [...goLive.perf, { atMs, status: "flat", reason: "moved 1.0", round }],
        };
        if (optimize)
          optimize = {
            ...optimize,
            rounds: [
              ...optimize.rounds,
              { round, atMs, status: "flat", kept: false, cause: `c${round}`, pr: null, gain: 1 },
            ],
          };
      } else if (d.do === "step" && d.step === "round") round = d.round;
      else if (d.do === "run") steps = { ...steps, [d.step]: done(at++) };
      else if (d.do === "step" && d.step === "phase") {
        changes.push(d);
        if (d.to === stop) break;
        phase = d.to;
        phaseAtMs = min(at++);
      } else break;
    }
    return { seq, changes };
  }

  it("goes from the repository to the baseline, the optimization and the final measurement, and says what it did not need", () => {
    // No candidate: production is the page before any change.
    const { seq, changes } = walk("repo-setup", { kind: "optimize", candidate: null }, "done");
    expect(seq).toEqual([
      "repo-setup: step phase → baseline",
      "baseline: conventions #1",
      "baseline: baseline #1",
      "baseline: step phase → optimization",
      "optimization: perf-optimization #1",
      // Rounds, in the run's own: a round with no gain is followed by another, a second one stops them.
      "optimization: round 1 [/p/shoe,/]",
      "optimization: perf-optimization #1",
      "optimization: step phase → final-measure",
      "final-measure: final-measure #1",
      "final-measure: step phase → done",
    ]);
    const toFinal = changes.find(
      (c) => c.do === "step" && c.step === "phase" && c.to === "final-measure",
    );
    expect(toFinal && "stop" in toFinal ? toFinal.stop?.kind : null).toBe("no-gain");
    const first = changes[0] as Extract<RunDecision, { step: "phase" }>;
    const skipped = first.notNeeded?.map((n) => n.phase) ?? [];
    expect(skipped.length).toBeGreaterThanOrEqual(10);
    for (const p of [
      "template-bootstrap",
      "porting",
      "content",
      "nav-strategy",
      "catalog",
      "go-live",
    ])
      expect(skipped, p).toContain(p);
    for (const n of first.notNeeded ?? []) expect(n.reason.length, n.phase).toBeGreaterThan(10);
    expect(first.reason).toContain("not needed in this run: template-bootstrap");
    // Only the first change goes past phases: the others skip nothing.
    expect(changes.slice(1).every((c) => !("notNeeded" in c))).toBe(true);
  });

  it("a framework run still bootstraps the template, transpiles and ports, with nothing said not needed", () => {
    const pair = { source: "deco-fresh", target: "tanstack-deco" };
    const { seq, changes } = walk("repo-setup", { kind: "framework", pair }, "build-green");
    expect(seq).toEqual([
      "repo-setup: step phase → template-bootstrap",
      "template-bootstrap: template #1",
      "template-bootstrap: conventions #1",
      "template-bootstrap: step phase → workflows",
      "workflows: step phase → transpile",
      "transpile: step phase → migrate-script",
      "migrate-script: transpile #1",
      "migrate-script: scaffold #1",
      "migrate-script: conventions #1",
      "migrate-script: workflows #1",
      "migrate-script: step phase → build-green",
    ]);
    expect(changes.some((c) => "notNeeded" in c)).toBe(false);
    // And without a transpiler, porting.
    const other = walk(
      "repo-setup",
      { kind: "framework", pair: { source: "vtex-io", target: "tanstack-deco" } },
      "porting",
    );
    expect(other.seq.at(-1)).toBe("transpile: step phase → porting");
  });

  it("waits for the inventory before the baseline, which reads its templates", () => {
    const d = runRoute(
      base({
        phase: "baseline",
        kind: "optimize",
        steps: { inventory: [] },
        running: ["inventory"],
      }),
    );
    expect(line(d)).toBe("wait step [inventory]");
  });

  it("asks a person after two optimizations that ended nothing, and never times one outside an optimize run", () => {
    const tries = [1, 2].map((m) => ({
      atMs: min(m),
      status: "inconclusive",
      reason: "no deploy yet",
    }));
    const held = runRoute(
      base({ phase: "optimization", kind: "optimize", goLive: { ...NOT_LIVE, perf: tries } }),
    );
    expect(line(held)).toBe("park run: perf-optimization");
    const once = runRoute(
      base({
        phase: "optimization",
        kind: "optimize",
        goLive: { ...NOT_LIVE, perf: tries.slice(1) },
      }),
    );
    expect(line(once)).toBe("perf-optimization #2");
    // A migration in this phase (a hand edit) is asked about: no PR is opened on its target for it.
    expect(next({ phase: "optimization", kind: "framework" })).toBe("park run: phase optimization");
    expect(next({ phase: "optimization", kind: "optimize", confirmed: false })).toBe(
      "wait contract [autonomy.confirmedAt]",
    );
  });

  describe("its rounds", () => {
    type Round = NonNullable<RunState["optimize"]>["rounds"][number];
    const ended = (round: number, status: string, more: Partial<Round> = {}): Round => ({
      ...{ round, atMs: min(10 + round), status, kept: status === "improved" },
      ...{ cause: `cause-${round}`, pr: status === "improved" ? 7 + round : null, gain: 0 },
      ...more,
    });
    /** The optimization phase at `round`, with these rounds ended, each also as its `perf-opt-end`. */
    const at = (round: number, rounds: Round[], extra: Partial<RunState> = {}, o = {}) =>
      runRoute(
        base({
          // The phase started ten minutes ago.
          ...{
            phase: "optimization",
            kind: "optimize",
            round,
            candidate: null,
            phaseAtMs: min(590),
          },
          goLive: {
            ...NOT_LIVE,
            perf: rounds.map((r) => ({
              atMs: r.atMs,
              status: r.status,
              reason: `ended ${r.status}`,
              round: r.round,
            })),
          },
          optimize: opt({ rounds, ...o }),
          ...extra,
        }),
      );
    const stopOf = (d: RunDecision) =>
      d.do === "step" && d.step === "phase" && d.to === "final-measure" ? (d.stop ?? null) : null;

    it("does not start a round on a baseline at the target, and says so with its numbers", () => {
      const lowest = { score: 93, at: "/ (mobile)", measured: 4, notMeasured: 0, from: "baseline" };
      const d = at(0, [], {}, { lowest });
      expect(stopOf(d)).toMatchObject({
        kind: "target",
        numbers: { target: 90, lowest: 93, at: "/ (mobile)", notMeasured: 0 },
      });
      // One page not measured: it may be the slow one, so the target is not known to be reached.
      const partly = { ...lowest, measured: 3, notMeasured: 1 };
      expect(line(at(0, [], {}, { lowest: partly }))).toBe("perf-optimization #1");
      // Below it, the first round runs.
      expect(line(at(0, []))).toBe("perf-optimization #1");
    });

    it("a score equal to the target reaches it; a page not measured keeps the other stops", () => {
      const lowest = { score: 90, at: "/ (mobile)", measured: 4, notMeasured: 0, from: "round 0" };
      expect(stopOf(at(0, [], {}, { lowest }))?.kind).toBe("target");
      const partly = { ...lowest, measured: 3, notMeasured: 1, neverMeasured: [] };
      const spent = at(0, [ended(0, "flat")], {}, { lowest: partly, spentUsd: 21 });
      expect(stopOf(spent)?.kind).toBe("money");
    });

    it("with only pages no round can measure missing, it stops as inconclusive, and names them", () => {
      const shoe = ["/p/shoe (mobile)", "/p/shoe (desktop)"];
      const lowest = { score: 95, at: "/ (mobile)", measured: 2, notMeasured: 2, from: "baseline" };
      const stop = stopOf(at(0, [], {}, { lowest: { ...lowest, neverMeasured: shoe } }));
      expect(stop).toMatchObject({ kind: "inconclusive", numbers: { notMeasured: 2, lowest: 95 } });
      expect(stop?.reason).toContain("/p/shoe");
      // One more missing than those: a round can still measure it.
      const more = { ...lowest, measured: 1, notMeasured: 3, neverMeasured: shoe };
      expect(line(at(0, [], {}, { lowest: more }))).toBe("perf-optimization #1");
    });

    it("waits for a kept round's merge before the next round, and a stop ends the rounds", () => {
      const kept = [ended(0, "improved", { gain: 9 })];
      const parked = at(0, kept);
      expect(line(parked)).toBe("park run: optimize merge r0");
      if (parked.do === "park") expect(parked.question.question).toContain("PR 7");
      const merged = [q("q-m", "run: optimize merge r0", 20, "merged")];
      expect(line(at(0, kept, { questions: merged }))).toBe("round 1 [/p/shoe,/]");
      const open = [q("q-m", "run: optimize merge r0", 20)];
      expect(line(at(0, kept, { questions: open }))).toBe("wait answer [q-m]");
      const stopped = at(0, kept, { questions: [q("q-m", "run: optimize merge r0", 20, "stop")] });
      expect(stopOf(stopped)?.kind).toBe("owner");
      // A round with no gain has nothing to merge: the next round follows at once.
      expect(line(at(1, [...kept, ended(1, "worse")], { questions: merged }))).toBe(
        "round 2 [/p/shoe,/]",
      );
    });

    it("stops after two rounds in a row with no gain, and not after one between kept ones", () => {
      const two = at(2, [ended(0, "improved"), ended(1, "flat", { gain: 2 }), ended(2, "changed")]);
      expect(stopOf(two)).toMatchObject({ kind: "no-gain", numbers: { rounds: "1,2" } });
      const merged = [q("q-m", "run: optimize merge r2", 20, "merged")];
      const one = at(2, [ended(0, "flat"), ended(1, "improved"), ended(2, "improved")], {
        questions: merged,
      });
      expect(line(one)).toBe("round 3 [/p/shoe,/]");
    });

    it("two rounds with no result are no word on the gain when the agent failed in one", () => {
      const s = at(1, [ended(0, "flat"), ended(1, "failed", { gain: null })]);
      expect(stopOf(s)).toMatchObject({
        kind: "inconclusive",
        numbers: { rounds: "0,1", failed: 1 },
      });
    });

    it("stops on the contract's rounds, time and money, each with its numbers", () => {
      const rounds = [ended(0, "improved"), ended(1, "flat")];
      const budget = (b: object) => ({ budget: { ...opt().budget, ...b } });
      expect(stopOf(at(1, rounds, {}, budget({ rounds: 2 })))).toMatchObject({
        kind: "rounds",
        numbers: { rounds: 2, limit: 2 },
      });
      expect(stopOf(at(1, rounds, {}, budget({ minutes: 10 })))).toMatchObject({
        kind: "time",
        numbers: { minutes: 10, limit: 10 },
      });
      expect(line(at(1, rounds, {}, budget({ minutes: 11 })))).toBe("round 2 [/p/shoe,/]");
      expect(stopOf(at(1, rounds, {}, { spentUsd: 21, unpriced: 1 }))).toMatchObject({
        kind: "money",
        numbers: { usd: 21, limit: 20, unpriced: 1 },
      });
    });

    it("stops when no cause is left, and a round that measured nothing is inconclusive, never a fact", () => {
      const none = at(1, [ended(0, "improved"), ended(1, "nothing", { cause: null })]);
      expect(stopOf(none)?.kind).toBe("exhausted");
      // Even with every page above the target: nothing measured is not "the target was reached".
      const high = { score: 99, at: "/ (mobile)", measured: 4, notMeasured: 0, from: "round 0" };
      const blind = at(1, [ended(0, "improved"), ended(1, "unmeasured")], {}, { lowest: high });
      expect(stopOf(blind)).toMatchObject({ kind: "inconclusive", numbers: { round: 1 } });
    });

    it("counts only this round's tries that ended nothing", () => {
      const d = at(1, [ended(0, "flat")], {
        goLive: {
          ...NOT_LIVE,
          perf: [
            ...[0, 1].map((m) => ({ atMs: min(m), status: "inconclusive", reason: "x", round: 0 })),
            { atMs: min(3), status: "flat", reason: "flat", round: 0 },
            { atMs: min(4), status: "inconclusive", reason: "no deploy yet", round: 1 },
          ],
        },
      });
      expect(line(d)).toBe("perf-optimization #2");
    });
  });
});

describe("the run's spending ceiling (run-ceiling.ts)", () => {
  const ceiling = {
    question: "The run is at its spending ceiling of $20.00: …",
    why: "at the ceiling",
  };
  const BLOCKS = "run: budget.maxUsd";
  it("absent, the run routes as before", () => {
    expect(next()).not.toMatch(/budget\.maxUsd/);
  });
  it("reached: one question before any step, then a wait on it, whatever the phase", () => {
    for (const phase of ["fix", "discovery", "porting"]) {
      const d = runRoute(base({ phase, ceiling }));
      expect(line(d)).toBe(`park ${BLOCKS}`);
      expect(d.do === "park" && d.question).toMatchObject({ kind: "hard-stop", options: ["stop"] });
    }
    expect(next({ ceiling, questions: [q("q-run-1", BLOCKS, 1)] })).toBe("wait answer [q-run-1]");
  });
  it('"stop" stops; an answer that is still under what was spent asks again', () => {
    expect(next({ ceiling, questions: [q("q-run-1", BLOCKS, 1, "stop")] })).toBe("stop owner");
    expect(next({ ceiling, questions: [q("q-run-1", BLOCKS, 1, "25")] })).toBe(`park ${BLOCKS}`);
  });
});
