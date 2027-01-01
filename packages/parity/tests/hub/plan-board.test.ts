import { describe, expect, it } from "vitest";
import { type PlanCard, planBoard } from "../../src/hub/plan-board.ts";
import type { PortingInput } from "../../src/hub/porting-input.ts";
import type { PortRun } from "../../src/hub/porting-router.ts";
import { type RunState, pageOrderOf, runRoute } from "../../src/hub/run-router.ts";
import type { MigrationPlan } from "../../src/migrate/plan.ts";
import { scored } from "../helpers/page-groups.ts";

const T0 = Date.parse("2027-01-01T10:00:00Z");
const min = (n: number) => T0 + n * 60_000;

type Row = {
  name: string;
  role: string;
  scope: "global" | "page";
  status?: string;
  verified?: "pass";
};
const plan = (
  rows: Row[],
  pages: Array<{ path: string; kind: string; components: string[]; status?: string }>,
): MigrationPlan =>
  ({
    url: "https://www.example.com",
    timestamp: "2027-01-01T00:00:00.000Z",
    source: { kind: "live-only", label: "Live only", dir: null },
    target: { name: "faststore-v4" },
    pages: pages.map((p) => ({ status: "pending", ...p })),
    components: rows.map((r) => ({
      ...{
        name: r.name,
        role: r.role,
        scope: r.scope,
        status: r.status ?? "pending",
        file: `${r.name}.tsx`,
      },
      verified: r.verified
        ? { at: "2027-01-01T00:00:00.000Z", verdict: r.verified, against: "prod" }
        : null,
    })),
  }) as unknown as MigrationPlan;

const NOT_LIVE: RunState["goLive"] = {
  sources: { next: null, atMs: null, cards: [], tries: [] },
  perf: [],
  ends: [],
  roundSincePhase: false,
};
const done = (at: number, said = "done") => [{ atMs: min(at), status: "done" as const, said }];
/** Every setup step before porting went through; the run is in `phase`. */
const run = (p: MigrationPlan | null, extra: Partial<RunState> = {}): RunState => ({
  now: min(600),
  phase: "porting",
  phaseAtMs: min(10),
  confirmed: true,
  plan: p,
  candidate: null,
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
  pair: { source: "vtex-io", target: "faststore-v4" },
  measured: {},
  leaseHeldBy: null,
  goLive: NOT_LIVE,
  ...extra,
  steps: {
    discovery: done(1, "discovered"),
    inventory: done(2, "complete"),
    "target-repo": done(3, "ready"),
    plan: done(4, "planned"),
    golden: done(5, "recorded"),
    template: done(6, "bootstrapped"),
    conventions: done(7, "recorded"),
    workflows: done(8),
    transpile: done(9, "none"),
    ...extra.steps,
  },
});
let clock = 0;
const ran = (
  component: string,
  step: PortRun["step"],
  outcome?: string,
  batch?: string,
): PortRun => ({
  ...{ id: `d-${++clock}`, step, component, slot: 0, startMs: clock },
  ...(outcome ? { outcome } : {}),
  ...(batch ? { batch } : {}),
});
const porting = (
  p: MigrationPlan,
  runs: PortRun[],
  batch: PortingInput["batch"] = null,
): PortingInput =>
  ({
    // The scope order porting picks from: the global ones first, then in the pages' order.
    components: [...p.components]
      .sort((a, b) => Number(b.scope === "global") - Number(a.scope === "global"))
      .map((c) => ({
        name: c.name,
        global: c.scope === "global",
        todo: c.status === "pending",
        files: [`${c.name}.tsx`],
      })),
    runs,
    questions: [],
    batch,
    maxParallel: 1,
    admits: () => true,
    limits: { usd: 80, turns: 2400, dispatches: 60 },
    tokens: { limit: null, used: 0 },
    ceiling: { usd: 6, turns: 120 },
    review: false,
  }) as unknown as PortingInput;

const ROWS: Row[] = [
  { name: "Hero", role: "hero", scope: "page" },
  { name: "Header", role: "header", scope: "global", status: "done", verified: "pass" },
  { name: "Nav", role: "nav", scope: "global", status: "done" },
  { name: "Footer", role: "footer", scope: "global" },
  { name: "Shelf", role: "product-shelf", scope: "page" },
  { name: "Old", role: "banner", scope: "page", status: "skipped" },
];
const PAGES = [
  { path: "/p/shoe", kind: "pdp", components: ["Shelf"] },
  { path: "/", kind: "home", components: ["Hero", "Header"] },
  { path: "/shoes", kind: "plp", components: ["Shelf"] },
];
const ids = (cs: PlanCard[]) => cs.map((c) => c.id);

describe("the board lists the whole plan in the run's order", () => {
  const p = plan(ROWS, PAGES);
  const runs = [
    ran("Nav", "land", "ok", "b1"),
    ran("Footer", "port", "failed"),
    ran("Footer", "port"),
  ];
  const b = planBoard({
    run: run(p),
    porting: porting(p, runs, { id: "b1", branch: "porting/b1", landed: ["Nav"], pr: 7 }),
    live: true,
  });

  it("setup, each component in porting's order, the batch, the build, then every page's steps, then go-live", () => {
    expect(b.cards.length).toBe(9 + 6 + 1 + 4 + 3 * 4 + 4);
    expect(ids(b.cards)).toEqual([
      ...[
        "discovery",
        "inventory",
        "plan",
        "golden",
        "target-repo",
        "template",
        "conventions",
        "workflows",
        "transpile",
      ].map((s) => `step:${s}`),
      ...["Header", "Nav", "Footer", "Hero", "Shelf", "Old"].map((n) => `component:${n}`),
      "step:merge",
      ...["build", "content", "catalog", "nav-strategy"].map((s) => `step:${s}`),
      // pageOrderOf: by kind, home, plp, pdp.
      ...["/", "/shoes", "/p/shoe"].flatMap((pg) =>
        ["measure", "qa", "fix", "gate"].map((s) => `page:${pg}:${s}`),
      ),
      ...["verification", "go-live-sources", "perf-optimization", "go-live"].map(
        (s) => `step:${s}`,
      ),
    ]);
    expect(pageOrderOf(run(p)).map((x) => x.path)).toEqual(["/", "/shoes", "/p/shoe"]);
    expect(b.cards.map((c) => c.order)).toEqual(b.cards.map((_, i) => i));
  });

  it("puts each component in its lane, and says what a landed one misses", () => {
    const at = (id: string) => b.cards.find((c) => c.id === id) as PlanCard;
    expect(at("component:Header")).toMatchObject({ lane: "done" });
    // Landed on the batch, whose PR is not merged: in review, never gone.
    expect(at("component:Nav")).toMatchObject({ lane: "in_review", missing: "merge", pr: 7 });
    expect(at("component:Footer")).toMatchObject({ lane: "doing", working: true, agent: "porter" });
    // A page component waits for the shared ones still to port.
    expect(at("component:Hero")).toMatchObject({
      lane: "todo",
      waits: ["component:Footer"],
      agent: "porter",
    });
    expect(at("component:Old")).toMatchObject({ hidden: true });
    expect(at("step:merge")).toMatchObject({ lane: "in_review", pr: 7 });
  });

  it("a page waits for the build and its components, and no fix round is invented", () => {
    const measure = b.cards.find((c) => c.id === "page:/:measure") as PlanCard;
    expect(measure).toMatchObject({ lane: "todo", waits: ["step:build", "component:Hero"] });
    const fix = b.cards.find((c) => c.id === "page:/:fix") as PlanCard;
    expect(fix).toMatchObject({ kind: "fix", lane: "todo", agent: "fixer" });
    expect(b.cards.filter((c) => c.id.startsWith("page:/:fix"))).toHaveLength(1);
  });

  it("counts porting: written of in scope, and which is written now", () => {
    expect(b.porting).toEqual({ done: 2, total: 5, writing: ["Footer"] });
  });

  it("a failed port that is not running again says it failed", () => {
    const quiet = planBoard({ run: run(p), porting: porting(p, runs.slice(0, 2)), live: true });
    expect(quiet.cards.find((c) => c.id === "component:Footer")).toMatchObject({
      lane: "todo",
      status: "failed",
    });
  });

  it("a started step is not 'doing' when no run loop holds the lease", () => {
    const dead = planBoard({ run: run(p), porting: porting(p, runs), live: false });
    expect(dead.cards.filter((c) => c.lane === "doing")).toEqual([]);
  });
});

describe("next is the router's answer", () => {
  it("in setup: the step runRoute runs", () => {
    const p = plan(ROWS, PAGES);
    const r = run(p, {
      phase: "template-bootstrap",
      steps: { template: [], conventions: [] } as never,
    });
    const d = runRoute(r);
    expect(d).toMatchObject({ do: "run", step: "template" });
    const b = planBoard({ run: r, porting: null, live: true });
    expect(b.cards.filter((c) => c.next).map((c) => c.id)).toEqual(["step:template"]);
    expect(b.decision).toMatchObject({ do: "run", step: "template" });
  });

  it("in porting: the component routePorting ports", () => {
    const p = plan(ROWS, PAGES);
    const b = planBoard({ run: run(p), porting: porting(p, []), live: true });
    expect(b.decision).toMatchObject({ do: "run", step: "porting", component: "Footer" });
    expect(b.cards.filter((c) => c.next).map((c) => c.id)).toEqual(["component:Footer"]);
  });

  it("on the pages: the page runRoute opens, at its first card", () => {
    const rows = ROWS.map((r) => ({ ...r, status: "done", verified: "pass" as const }));
    const p = plan(rows, PAGES);
    const r = run(p, { phase: "fix", candidate: "https://preview.example.com" });
    expect(runRoute(r)).toMatchObject({ do: "page", page: "/" });
    const b = planBoard({ run: r, porting: null, live: true });
    expect(b.cards.filter((c) => c.next).map((c) => c.id)).toEqual(["page:/:measure"]);
    // Past the setup, everything before the pages is done.
    expect(
      b.cards
        .filter((c) => c.kind === "setup" || c.kind === "component")
        .every((c) => c.lane === "done"),
    ).toBe(true);
  });
});

describe("a finished run, an empty plan, no plan", () => {
  it("a page below its target is being fixed: QA has not judged it, so its card never says done", () => {
    const p = plan([], [{ path: "/", kind: "home", components: [] }]);
    let said: string | undefined;
    const lanes = (score: number) => {
      const r = run(p, {
        phase: "fix",
        loops: [{ page: "/", startMs: min(20) }] as never,
        measured: { "/": { target: 90, reading: scored(score) } } as never,
      });
      const cards = planBoard({ run: r, porting: null, live: true }).cards;
      said = cards.find((c) => c.id === "page:/:gate")?.said;
      return ["measure", "qa", "fix", "gate"].map(
        (x) => cards.find((c) => c.id === `page:/:${x}`)?.lane,
      );
    };
    expect(lanes(60)).toEqual(["done", "todo", "doing", "todo"]);
    expect(said).toBe("Visual 60 de 90 · Funcionamento 100 · SEO 100");
    expect(lanes(95)).toEqual(["done", "doing", "todo", "todo"]);
  });

  it("done: every card is done, none is next", () => {
    const rows = ROWS.map((r) => ({ ...r, status: "done", verified: "pass" as const }));
    const p = plan(
      rows,
      PAGES.map((x) => ({ ...x, status: "done" })),
    );
    const b = planBoard({ run: run(p, { phase: "done" }), porting: null, live: false });
    expect(b.cards.length).toBeGreaterThan(20);
    expect(b.cards.filter((c) => c.lane !== "done")).toEqual([]);
    expect(b.cards.filter((c) => c.next)).toEqual([]);
  });

  it("an empty plan says it is empty: no component or page card, and no batch", () => {
    const b = planBoard({ run: run(plan([], [])), porting: null, live: true });
    expect(b.plan).toBe("empty");
    expect(b.cards.length).toBeGreaterThan(0); // the setup and go-live steps are still known
    expect(
      b.cards.filter((c) => c.kind === "component" || c.kind === "page" || c.kind === "fix"),
    ).toEqual([]);
  });

  it("no plan yet: 'none', and the setup still listed", () => {
    const b = planBoard({
      run: run(null, { phase: "reconcile", steps: { plan: [], golden: [] } as never }),
      porting: null,
      live: true,
    });
    expect(b.plan).toBe("none");
    expect(ids(b.cards)).toContain("step:plan");
  });
});

describe("a big plan", () => {
  it("300 cards and more, each once, in a few milliseconds", () => {
    const rows: Row[] = Array.from({ length: 40 }, (_, i) => ({
      name: `C${i}`,
      role: `part-${i}`,
      scope: i < 4 ? "global" : "page",
    }));
    const pages = Array.from({ length: 70 }, (_, i) => ({
      path: `/p-${i}`,
      kind: i ? "pdp" : "home",
      components: [`C${4 + (i % 36)}`],
    }));
    const p = plan(rows, pages);
    const t = performance.now();
    const b = planBoard({ run: run(p), porting: porting(p, []), live: true });
    const ms = performance.now() - t;
    expect(b.cards.length).toBeGreaterThanOrEqual(300);
    expect(new Set(ids(b.cards)).size).toBe(b.cards.length);
    expect(ms).toBeLessThan(500);
  });
});
