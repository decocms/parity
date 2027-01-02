import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadPorting, sourceClosure, targetFile } from "../../src/hub/porting-input.ts";
import {
  type PortComponent,
  type PortRun,
  type PortingState,
  benchRouteIn,
  routePorting,
  spentOf,
} from "../../src/hub/porting-router.ts";
import type { PlanComponent } from "../../src/migrate/plan.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const comp = (name: string, files: string[] = [], over: Partial<PortComponent> = {}) => ({
  ...{ name, global: false, todo: true, files: [`${name}.tsx`, ...files] },
  ...over,
});
let clock = 0;
const ran = (component: string, outcome?: string, over: Partial<PortRun> = {}): PortRun => ({
  ...{
    id: `d-${++clock}`,
    step: "port",
    component,
    slot: 0,
    startMs: clock,
    costUsd: 1,
    turns: 10,
  },
  ...{ outcome, ...over },
});
const state = (over: Partial<PortingState> = {}): PortingState => ({
  ...{ components: [], runs: [], questions: [], batch: null, maxParallel: 3 },
  ...{ admits: () => true, limits: { usd: 80, turns: 2400, dispatches: 60 } },
  ...{ tokens: { limit: null, used: 0 }, ceiling: { usd: 6, turns: 120 } },
  ...over,
});

describe("what may run beside what", () => {
  const next = (components: PortComponent[], runs: PortRun[]) =>
    routePorting(state({ components, runs }));

  it("nothing beside a global one", () => {
    const all = [comp("Header", [], { global: true }), comp("Hero")];
    expect(next(all, [])).toMatchObject({ do: "port", component: "Header" });
    expect(next(all, [ran("Header")])).toMatchObject({ do: "wait", for: "running" });
  });

  it("not what brings the same shared file over, until that file is there", () => {
    const all = [comp("A", ["ui.tsx"]), comp("B", ["ui.tsx"]), comp("C")];
    expect(next(all, [ran("A")])).toMatchObject({ component: "C", slot: 1 });
    const done = { ...all[0], todo: false } as PortComponent;
    const fourth = comp("D", ["ui.tsx"]);
    expect(next([done, all[1] as PortComponent, fourth], [ran("B")])).toMatchObject({
      component: "D",
    });
  });

  it("one of two that import each other goes first", () => {
    const all = [comp("A", ["B.tsx"]), comp("B", ["A.tsx"])];
    expect(next(all, [])).toMatchObject({ component: "A" });
    expect(next(all, [ran("A")])).toMatchObject({ do: "wait" });
  });

  it("a port starts beside a landing, a second landing does not", () => {
    const all = [comp("A"), comp("B"), comp("C")];
    const landing = [ran("A", "ok"), ran("A", undefined, { step: "land", slot: undefined })];
    expect(next(all, landing)).toMatchObject({ do: "port", component: "B" });
    // A ceiling of one: each starts from what the last one landed.
    const inTurn = state({ components: all, runs: landing, maxParallel: 1 });
    expect(routePorting(inTurn)).toMatchObject({ do: "wait", for: "running" });
    // B is ported too: it waits its turn, and C starts.
    expect(next(all, [...landing, ran("B", "ok")])).toMatchObject({ do: "port", component: "C" });
    const two = [comp("A"), comp("B")];
    expect(next(two, [...landing, ran("B", "ok")])).toMatchObject({ do: "wait", for: "running" });
    // Nothing starts beside a build: it judges the whole batch.
    expect(next(all, [ran("", undefined, { step: "build", component: undefined })])).toMatchObject({ do: "wait" });
    // The one that takes the others' work in waits for the landing that moves the batch.
    const conflict = [ran("B", "ok"), ran("B", "conflict", { step: "land" })];
    expect(next(two, [...conflict, ran("A", "ok"), ran("A", undefined, { step: "land" })])).toMatchObject({ do: "wait" });
  });

  it("no room in the machine holds a second one, never the first: nothing would end and free it", () => {
    const full = { components: [comp("A"), comp("B")], admits: () => false };
    expect(routePorting(state({ ...full, runs: [] }))).toMatchObject({ do: "port" });
    expect(routePorting(state({ ...full, runs: [ran("A")] }))).toMatchObject({ for: "machine" });
  });

  it("no preview's place holds a second porter before its dispatch, never the first, and never a landing", () => {
    const held = { components: [comp("A"), comp("B")], previewRoom: () => false };
    expect(routePorting(state({ ...held, runs: [] }))).toMatchObject({ do: "port" });
    expect(routePorting(state({ ...held, runs: [ran("A")] }))).toMatchObject({
      do: "wait",
      for: "machine",
      reason: expect.stringMatching(/preview/),
    });
    const landing = [ran("A", "ok")];
    expect(routePorting(state({ ...held, runs: landing }))).toMatchObject({ do: "land" });
    // A run whose porters get no preview does not ask.
    expect(routePorting(state({ components: held.components, runs: [ran("A")] }))).toMatchObject({
      do: "port",
      component: "B",
    });
  });

  it("a component keeps its checkout, and waits for it", () => {
    const all = [comp("A"), comp("B")];
    expect(next(all, [ran("A", "failed"), ran("B")])).toMatchObject({ do: "wait" });
    expect(next(all, [ran("A", "failed", { slot: 2 }), ran("B")])).toMatchObject({ slot: 2 });
    // Another agent has it: the others start and land meanwhile, also when it is a conflict to solve.
    const more = [...all, comp("C"), comp("D")];
    expect(next(more, [ran("A", "failed"), ran("B")])).toMatchObject({ component: "C", slot: 1 });
    const conflict = [ran("A", "ok"), ran("A", "conflict", { step: "land" }), ran("B")];
    expect(next(more, conflict)).toMatchObject({ do: "port", component: "C" });
    const ported = [...conflict, ran("C", "ok", { slot: 1 })];
    expect(next(more, ported)).toMatchObject({ do: "land", component: "C" });
    // Its checkout is free again: it goes first, and the batch stands still for it.
    const freed = [...ported.slice(0, 2), ran("B", "ok"), ran("C", "ok", { slot: 1 })];
    expect(next(more, freed)).toMatchObject({ do: "port", component: "A", slot: 0 });
  });
});

describe("limits across components", () => {
  const all = [comp("A"), comp("B")];
  it("charges what nobody can price at the whole ceiling, a running one too", () => {
    const runs = [ran("A", "lost", { costUsd: null, turns: null }), ran("B"), ran("A", "ok")];
    (runs[1] as PortRun).costUsd = undefined;
    expect(spentOf(state({ runs }))).toEqual({ usd: 13, turns: 140, dispatches: 3 });
  });
  it.each([
    ["dollars", { usd: 6.5, turns: 999, dispatches: 9 }],
    ["turns", { usd: 99, turns: 125, dispatches: 9 }],
    ["dispatches", { usd: 99, turns: 999, dispatches: 1 }],
  ])("asks before %s are passed, not after", (_, limits) => {
    const spent = state({ components: all, runs: [ran("A", "failed")], limits });
    expect(routePorting(spent)).toMatchObject({ question: { blocks: "porting: budget" } });
    expect(routePorting({ ...spent, runs: [] })).toMatchObject({ do: "port" });
  });
  it("holds the contract's token budget over the whole migration", () => {
    const s = state({ components: all, tokens: { limit: 100, used: 100 } });
    expect(routePorting(s)).toMatchObject({ question: { blocks: "porting: tokens" } });
  });
  it("a stop stays a stop, with a way back", () => {
    const q = { id: "q-1", status: "answered", answer: "stop", blocks: "porting: budget" };
    const limits = { usd: 1, turns: 1, dispatches: 1 };
    expect(routePorting(state({ components: all, limits, questions: [q] }))).toMatchObject({
      ...{ do: "stop", why: "owner", again: { blocks: "porting: budget" } },
    });
  });
});

it("lost and stopped dispatches are no attempts", () => {
  const runs = [ran("A", "lost"), ran("A", "aborted"), ran("A", "lost"), ran("A", "failed")];
  expect(routePorting(state({ components: [comp("A")], runs }))).toMatchObject({ attempt: 2 });
});

describe("the input", () => {
  const tmp = makeTmpDir();
  afterEach(() => tmp.cleanup());
  const put = (name: string, v: unknown) => {
    mkdirSync(dirname(join(tmp.path, name)), { recursive: true });
    writeFileSync(join(tmp.path, name), typeof v === "string" ? v : JSON.stringify(v));
  };
  const row = (over: object) =>
    ({
      name: "Hero",
      scope: "page",
      origin: "both",
      status: "pending",
      file: null,
      ...over,
    }) as PlanComponent;

  it("has no limit of its own under the contract's total, and keeps one somebody set", () => {
    put("migration-plan.json", {
      ...{ url: "https://shop.example.com", timestamp: "x", target: { name: null }, pages: [] },
      ...{ source: { kind: "deco-fresh", label: "", dir: null, notes: [] }, components: [] },
    });
    const limits = (budget: object) => {
      put("migration.json", { budget });
      return loadPorting(tmp.path, () => true).limits;
    };
    const preset = limits({});
    expect(preset).toEqual({ usd: 80, turns: 2400, dispatches: 60 });
    const none = Number.POSITIVE_INFINITY;
    expect(limits({ maxUsd: 270 })).toEqual({ usd: none, turns: none, dispatches: none });
    expect(limits({ maxUsd: 270, porting: { turns: 10 } }).turns).toBe(10);
    // A total that is not a number lifts nothing.
    expect(limits({ maxUsd: "270 dollars" })).toEqual(preset);
  });

  it("reads the scope, the sources, and says why it cannot", () => {
    put(
      "src/sections/Hero.tsx",
      'import x from "$store/src/lib/a.ts";\nimport "../sections/Hero.tsx"',
    );
    put("src/lib/a.ts", 'import "react"; import { b } from "./gone.ts"');
    expect(sourceClosure(tmp.path, "src/sections/Hero.tsx")).toEqual([
      "src/sections/Hero.tsx",
      "src/lib/a.ts",
    ]);
    expect(sourceClosure(tmp.path, "../outside.ts")).toEqual([]);

    const base = { source: { repo: tmp.path, confirmed: "repo" }, activeMilestone: "m" };
    const milestone = (pages: string[]) =>
      put("migration.json", { ...base, milestones: [{ id: "m", name: "m", pages, flows: [] }] });
    const plan = (pages: object[], components: object[]) =>
      put("migration-plan.json", {
        ...{ url: "https://shop.example.com", timestamp: "x", target: { name: null }, pages },
        ...{ source: { kind: "deco-fresh", label: "", dir: null, notes: [] }, components },
      });
    const hero = row({ file: "src/sections/Hero.tsx" });
    const home = { path: "/", kind: "home", components: ["Hero"] };
    const scope = () => loadPorting(tmp.path, () => true);
    milestone(["/"]);
    plan(
      [home, { path: "/b", kind: "other", components: ["Other"] }],
      [hero, row({ name: "Other" }), row({ name: "Footer", scope: "global", file: "gone.tsx" })],
    );
    // Not in the milestone's pages: not ported.
    expect(scope().components.map((c) => c.name)).toEqual(["Footer", "Hero"]);
    expect(scope().components[0]?.unknown).toMatch(/gone\.tsx is not in the source repo/);
    expect(scope().scope).toBeUndefined();
    // Seen on the page and in no repo, while the owner said there is one: a question, not a guess.
    plan([home], [row({ selector: ".hero" })]);
    expect(scope().components[0]?.unknown).toMatch(/no source file is recorded/);
    plan([home], [row({ selector: ".hero", origin: "live-only" })]);
    expect(scope().components[0]?.unknown).toBeUndefined();
    // A side menu is nowhere on the page as it loads: recorded open, it has a source. With neither, a question.
    plan([home], [row({ selector: null, opens: [{ id: "menu-menu", as: "row" }] })]);
    expect(scope().components[0]?.unknown).toBeUndefined();
    plan([home], [row({ selector: null })]);
    expect(scope().components[0]?.unknown).toMatch(/nor a place on the live page/);
    // On every page, but only an opening: it holds nobody back. One that also shows at load does.
    const opens = (as: string) => [{ id: "menu-menu", as }];
    plan(
      [home],
      [
        row({ name: "Footer", scope: "global", selector: "footer", opens: opens("part") }),
        row({ name: "menu-open", scope: "global", selector: null, opens: opens("row") }),
        row({ name: "cart-open", scope: "global", selector: null, opens: opens("row") }),
        row({ selector: ".hero", origin: "live-only" }),
      ],
    );
    const { components } = scope();
    expect(components.map((c) => [c.name, c.global])).toEqual([
      ["Footer", true],
      ["menu-open", false],
      ["cart-open", false],
      ["Hero", false],
    ]);
    const left = components.map((c) => ({ ...c, todo: c.name !== "Footer" }));
    expect(routePorting(state({ components: left, runs: [ran("menu-open")] }))).toMatchObject({
      ...{ do: "port", component: "cart-open", slot: 1 },
    });
    // None of these is "nothing to port".
    plan([{ path: "/", kind: "home" }], [hero]);
    expect(scope().scope).toMatch(/no component list for \//);
    plan([home], []);
    expect(scope().scope).toMatch(/no row for hero/);
    milestone(["/nowhere"]);
    expect(scope().scope).toMatch(/not in the plan: \/nowhere/);
    expect(routePorting(scope())).toMatchObject({ question: { blocks: "porting: scope" } });
  });

  it.each([
    ["tanstack-deco", { file: "sections/Hero/Main.tsx" }, "src/sections/Hero/Main.tsx"],
    ["tanstack-deco", { file: "islands/Cart.tsx" }, "src/components/Cart.tsx"],
    ["tanstack-deco", { liveType: "site/sections/Hero.tsx" }, "src/sections/Hero.tsx"],
    ["tanstack-deco", { name: "hero-banner" }, "src/sections/HeroBanner.tsx"],
    ["faststore-v4", { file: "sections/Hero.tsx" }, "src/components/sections/Hero/Hero.tsx"],
    ["unheard-of", { file: "sections/Hero.tsx" }, null],
    // The template keeps its sections flat (`src/components/sections/Hero.tsx`, keyed `site/sections/Hero.tsx`),
    // under the canonical id and the alias the CLI still accepts.
    ["faststore-deco-file", { name: "hero-banner" }, "src/components/sections/HeroBanner.tsx"],
    [
      "faststore-next",
      { file: "store/blocks/home.jsonc", name: "shelf" },
      "src/components/sections/Shelf.tsx",
    ],
    [
      "faststore-deco-file",
      { file: "sections/Product/Shelf.tsx" },
      "src/components/sections/Product/Shelf.tsx",
    ],
    // A VTEX IO row's file is its page's block tree, shared by every block on it: named after the block.
    ...(["flex-layout.row", "shelf"] as const).map((name) => [
      "faststore-v4",
      { name, file: "store/blocks/home.jsonc" },
      `src/components/sections/${name === "shelf" ? "Shelf/Shelf" : "FlexLayoutRow/FlexLayoutRow"}.tsx`,
    ]),
    [
      "faststore-v4",
      { file: "react/components/Hero/index.tsx" },
      "src/components/sections/Hero/Hero.tsx",
    ],
  ] as Array<[string, object, string | null]>)("%s keeps %o in %s", (target, over, want) => {
    expect(targetFile(tmp.path, target, row(over))).toBe(want);
  });
});

describe("the target's bench route", () => {
  it("is found whatever the router's spelling, and not in a file that is no route", () => {
    const routes = [
      "src/app/%5F%5Fparity/bench/page.tsx",
      "src/routes/[__parity].bench.tsx",
      "routes/__parity/bench.tsx",
    ];
    expect(routes).toHaveLength(3);
    for (const r of routes) expect(benchRouteIn(["package.json", r])).toBe(r);
    // False positives: a note about it, a helper outside the routes, a route of another name.
    expect(
      benchRouteIn([
        "docs/__parity/bench.md",
        "src/lib/__parity.bench.ts",
        "src/routes/parity-bench.tsx",
      ]),
    ).toBeUndefined();
    expect(benchRouteIn([])).toBeUndefined();
  });

  it("is added before the first port, once, and never beside a running one", () => {
    const all = [comp("A"), comp("B")];
    const none = { components: all, bench: { at: null } };
    expect(routePorting(state(none))).toEqual({ do: "bench" });
    expect(routePorting(state({ ...none, runs: [ran("", undefined, { step: "bench" })] }))).toMatchObject({ do: "wait" });
    expect(routePorting(state({ ...none, runs: [ran("", "failed", { step: "bench" })] }))).toMatchObject({ do: "port" });
    // A stopped hub's attempt judged nothing: it is tried again, twice at most.
    const lost = ran("", "lost", { step: "bench" });
    expect(routePorting(state({ ...none, runs: [lost] }))).toEqual({ do: "bench" });
    expect(routePorting(state({ ...none, runs: [lost, { ...lost, id: "x" }] }))).toMatchObject({ do: "port" });
    expect(routePorting(state({ ...none, runs: [ran("A")] }))).toMatchObject({ do: "port", component: "B" });
    expect(routePorting(state({ components: all, bench: { at: "src/routes/x.tsx" } }))).toMatchObject({ do: "port" });
  });
});
