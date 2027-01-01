import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readEvents } from "../../src/hub/data.ts";
import { sourceModes } from "../../src/hub/nav-source.ts";
import { captureArgs, captureOut, lastPlan, runPlan } from "../../src/hub/plan-step.ts";
import { answerQuestion, readQuestions } from "../../src/questions.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

let tmp: ReturnType<typeof makeTmpDir>;
let dir: string;
let source: string;
const CONFIRMED = { mode: "autonomous", confirmedAt: "2026-12-30T10:00:00.000Z" };
const URL_ = "https://www.example.com";

beforeEach(() => {
  tmp = makeTmpDir();
  dir = join(tmp.path, ".parity");
  source = join(tmp.path, "source-store");
  mkdirSync(dir);
  mkdirSync(source);
  setState();
});
afterEach(() => tmp.cleanup());

function setState(over: Record<string, unknown> = {}) {
  writeFileSync(
    join(dir, "migration.json"),
    JSON.stringify({
      phase: "reconcile",
      autonomy: { ...CONFIRMED, contract: { navigation: "decide" } },
      source: { prodUrl: URL_, kind: "deco-fresh", repo: source, confirmed: "repo" },
      target: { platform: "tanstack-deco" },
      ...over,
    }),
  );
}
const plan = (
  pages: Array<Record<string, unknown>>,
  components: Array<Record<string, unknown>> = [],
) => ({
  url: URL_,
  timestamp: "2026-12-30T10:00:00.000Z",
  source: { kind: "deco-fresh", label: "Deco", dir: source, notes: [] },
  target: { name: "tanstack-deco" },
  pages,
  components,
});
const canonical = () => JSON.parse(readFileSync(join(dir, "migration-plan.json"), "utf8"));
/** A `parity` that writes `captured` where the real capture would, and records what it was asked. */
function capture(captured: unknown, exit = 0, nav: unknown = {}) {
  const calls: string[][] = [];
  const parity = async (args: string[]) => {
    calls.push(args);
    if (args[0] === "nav-modes") return { exit: 0, out: JSON.stringify(nav), err: "" };
    const run = join(captureOut(dir), "www.example.com");
    mkdirSync(run, { recursive: true });
    if (captured !== null)
      writeFileSync(join(run, "migration-plan.json"), JSON.stringify(captured));
    return { exit, out: "", err: exit ? "browser crashed\nat page /" : "" };
  };
  return { calls, parity };
}

describe("the plan as a step of the run", () => {
  it("captures with the recorded source and the route scope, and writes the plan", async () => {
    writeFileSync(join(dir, "routes.json"), JSON.stringify({ allow: ["/", "/p/**"], deny: [] }));
    const c = capture(
      plan([
        { path: "/", kind: "home" },
        { path: "/p/shoe", kind: "pdp" },
        { path: "/blog", kind: "other" },
      ]),
    );
    const out = await runPlan({ dir }, { parity: c.parity });
    expect(out).toEqual({
      status: "planned",
      pages: { inScope: 2, total: 3 },
      carried: 0,
      keptUncaptured: [],
    });
    expect(c.calls).toHaveLength(1);
    expect(c.calls[0]).toEqual([
      "capture",
      "--url",
      URL_,
      "--out",
      captureOut(dir),
      "--download-component-assets",
      "--target",
      "tanstack-deco",
      "--routes",
      join(dir, "routes.json"),
      "--source",
      source,
      "--source-kind",
      "deco-fresh",
    ]);
    expect(canonical().pages).toHaveLength(3);
    expect(lastPlan(readEvents(dir))).toEqual({ status: "planned", reason: undefined });
  });

  describe("with an inventory", () => {
    const template = (id: string, kind: string, ...examples: string[]) => ({
      ...{ id, kind, examples, members: examples, sections: ["a"], viewportOnly: [], count: 1 },
      of: { routes: 1, read: 1 },
    });
    const inventory = (...templates: unknown[]) =>
      writeFileSync(join(dir, "inventory.json"), JSON.stringify({ templates, sections: [] }));
    const pagesOf = (args: string[] | undefined) => args?.[(args.indexOf("--pages") + 1) as number];

    it("asks for one page of every template, and says the one no page stands for", async () => {
      inventory(
        ...[template("home-1", "home", "/"), template("pdp-1", "pdp", "/shoe/p", "/hat/p")],
        ...[
          template("other-1", "other", "/about"),
          template("other-2", "other", "/a,b", "/stores/"),
        ],
      );
      const c = capture(
        plan([
          ...[
            { path: "/", kind: "home" },
            { path: "/shoe/p", kind: "pdp" },
          ],
          ...[{ path: "/about", kind: "other" }],
        ]),
      );
      const out = await runPlan({ dir }, { parity: c.parity });
      // The listing the inventory read none of is still the capture's to find.
      expect(pagesOf(c.calls[0])).toBe("/,category-auto,/shoe/p,/about,/stores/");
      expect(out).toMatchObject({
        status: "planned",
        uncovered: [{ template: "other-2", page: "/stores/" }],
      });
      expect(readEvents(dir).at(-1)).toMatchObject({
        type: "plan-end",
        uncovered: [{ template: "other-2" }],
      });
    });

    it("asks for no template out of the route scope, and says none of them as missing", async () => {
      writeFileSync(join(dir, "routes.json"), JSON.stringify({ allow: ["/", "/p/**"], deny: [] }));
      inventory(
        ...[
          template("pdp-1", "pdp", "/other/p", "/p/shoe"),
          template("other-1", "other", "/about"),
        ],
      );
      const c = capture(
        plan([
          { path: "/", kind: "home" },
          { path: "/p/shoe", kind: "pdp" },
        ]),
      );
      const out = await runPlan({ dir }, { parity: c.parity });
      expect(pagesOf(c.calls[0])).toBe("/,/p/shoe");
      expect(out).not.toHaveProperty("uncovered");
    });
  });

  it("merges, never overwrites: decisions, claim and closed survive, also on rows the capture lost", async () => {
    const closed = {
      score: 92,
      target: 90,
      run: "r1",
      measuredAt: "t",
      loop: "l",
      by: "run-loop",
      at: "t",
      from: "pending",
    };
    const claim = { token: "k", by: "worker-1", heartbeatAt: "2026-12-30T10:00:00.000Z" };
    writeFileSync(
      join(dir, "migration-plan.json"),
      JSON.stringify(
        plan(
          [
            { path: "/", kind: "home", status: "done", closed },
            { path: "/c/shoes", kind: "plp", status: "pending", claim },
            {
              path: "/p/old",
              kind: "pdp",
              status: "pending",
              closed: {
                ...closed,
                reopened: { run: "r2", score: 70, target: 90, at: "t", to: "pending" },
              },
            },
          ],
          [
            { name: "Header", status: "done", statusSource: "person" },
            { name: "Gone", status: "as-is", reference: "why" },
          ],
        ),
      ),
    );
    const c = capture(plan([{ path: "/", kind: "home" }], [{ name: "Header", status: "pending" }]));
    const out = await runPlan({ dir }, { parity: c.parity });
    expect(out.status).toBe("planned");
    const p = canonical();
    const page = (path: string) => p.pages.find((x: { path: string }) => x.path === path);
    expect(page("/")).toMatchObject({ status: "done", closed });
    expect(page("/c/shoes")).toMatchObject({ claim });
    expect(page("/p/old").closed.reopened.run).toBe("r2");
    expect(p.components.find((x: { name: string }) => x.name === "Header").status).toBe("done");
    expect(p.components.find((x: { name: string }) => x.name === "Gone").status).toBe("as-is");
  });

  it("is repeated after a kill with the same result: the merge is idempotent", async () => {
    const c = capture(plan([{ path: "/", kind: "home" }]));
    await runPlan({ dir }, { parity: c.parity });
    const first = canonical();
    const again = await runPlan({ dir }, { parity: c.parity });
    expect(again.status).toBe("planned");
    expect(canonical()).toEqual(first);
  });

  it("a capture with no page in scope is a failure and writes nothing", async () => {
    writeFileSync(join(dir, "routes.json"), JSON.stringify({ allow: ["/p/**"], deny: [] }));
    writeFileSync(
      join(dir, "migration-plan.json"),
      JSON.stringify(plan([{ path: "/p/a", kind: "pdp", status: "done" }])),
    );
    const before = readFileSync(join(dir, "migration-plan.json"), "utf8");
    const out = await runPlan(
      { dir },
      { parity: capture(plan([{ path: "/", kind: "home" }])).parity },
    );
    expect(out).toMatchObject({
      status: "failed",
      reason: expect.stringContaining("no page in scope (1 captured"),
    });
    expect(readFileSync(join(dir, "migration-plan.json"), "utf8")).toBe(before);
    const empty = await runPlan({ dir }, { parity: capture(plan([])).parity });
    expect(empty).toMatchObject({
      status: "failed",
      reason: expect.stringContaining("0 captured"),
    });
    expect(lastPlan(readEvents(dir))?.status).toBe("failed");
  });

  it("a capture that fails is a failure with its reason", async () => {
    expect(
      await runPlan({ dir }, { parity: capture(plan([{ path: "/", kind: "home" }]), 1).parity }),
    ).toMatchObject({
      status: "failed",
      reason: expect.stringContaining("exited 1: browser crashed / at page /"),
    });
  });

  it("a capture that ends well and writes no plan is a failure", async () => {
    expect(await runPlan({ dir }, { parity: capture(null).parity })).toMatchObject({
      status: "failed",
      reason: expect.stringContaining("wrote no migration-plan.json"),
    });
  });

  it("does not start without a confirmed contract or a settled source gate, and captures nothing", async () => {
    const c = capture(plan([{ path: "/", kind: "home" }]));
    setState({ autonomy: {} });
    expect((await runPlan({ dir }, { parity: c.parity })).status).toBe("failed");
    setState({ source: { prodUrl: URL_, kind: "unknown" } });
    expect(await runPlan({ dir }, { parity: c.parity })).toMatchObject({
      reason: expect.stringContaining("source gate is not settled"),
    });
    setState({ source: { prodUrl: URL_, confirmed: "design" } });
    expect(await runPlan({ dir }, { parity: c.parity })).toMatchObject({
      reason: expect.stringContaining("parity design"),
    });
    expect(c.calls).toEqual([]);
  });

  it("live-only captures with no source and no hunt on disk", () => {
    const r = captureArgs(dir, { source: { prodUrl: URL_, confirmed: "live-only" } });
    expect(r).toEqual({
      args: [
        "capture",
        "--url",
        URL_,
        "--out",
        captureOut(dir),
        "--download-component-assets",
        "--source-kind",
        "live-only",
        "--no-source-hunt",
      ],
    });
  });
});

describe("production's navigation, measured with the plan", () => {
  const PAGES = [
    { path: "/", kind: "home" },
    { path: "/p/shoe", kind: "pdp" },
    { path: "/blog", kind: "other" },
  ];
  const reading = (path: string, mode: string | null) => ({
    path,
    kind: "x",
    mode,
    reason: "click",
  });
  const nav = () =>
    canonical().pages.map((p: { navigation?: { mode: string } }) => p.navigation?.mode);
  beforeEach(() => {
    setState({ autonomy: CONFIRMED });
    writeFileSync(join(dir, "routes.json"), JSON.stringify({ allow: ["/", "/p/**"], deny: [] }));
  });

  it("records what was measured, says what is left, and never clicks a route twice", async () => {
    const c = capture(plan(PAGES), 0, { routes: [reading("/", "spa"), reading("/p/shoe", null)] });
    const out = await runPlan({ dir }, { parity: c.parity });
    expect(out).toMatchObject({
      status: "planned",
      navigation: { recorded: 1, left: ["/p/shoe"] },
    });
    expect(nav()).toEqual(["spa", undefined, undefined]);
    expect(c.calls[1]).toEqual([
      ...["nav-modes", "--url", URL_, "--dir", dir, "--only", "/,/p/shoe", "--json"],
    ]);
    // Run again, and then asked by nav-strategy: both read the record.
    await runPlan({ dir }, { parity: c.parity });
    const asked = await sourceModes(
      { dir, pages: canonical().pages.slice(0, 2), prodUrl: URL_, signal: AbortSignal.any([]) },
      { parity: c.parity },
    );
    expect(asked).toMatchObject({ waiting: expect.any(String) });
    expect(c.calls.map((a) => a[0])).toEqual(["capture", "nav-modes", "capture"]);
    // A page that is new in the plan is measured alone.
    const more = capture(plan([...PAGES, { path: "/p/hat", kind: "pdp" }]), 0, {
      routes: [reading("/p/hat", "reload")],
    });
    await runPlan({ dir }, { parity: more.parity });
    expect(more.calls[1]).toContain("/p/hat");
    expect(nav()).toEqual(["spa", undefined, undefined, "reload"]);
  });

  it("keeps the plan when the measurement fails, says why, and leaves it to be measured again", async () => {
    const c = capture(plan(PAGES), 0, { error: "no page could be opened" });
    const out = await runPlan({ dir }, { parity: c.parity });
    expect(out).toMatchObject({
      status: "planned",
      navigation: {
        ...{ recorded: 0, left: ["/", "/p/shoe"] },
        reason: expect.stringContaining("no page could be opened"),
      },
    });
    expect(nav()).toEqual([undefined, undefined, undefined]);
    await runPlan({ dir }, { parity: c.parity });
    expect(c.calls.filter((a) => a[0] === "nav-modes")).toHaveLength(2);
  });
});

it("the capture's time limit follows the pages asked for, and is never under the usual one", async () => {
  const limits: Array<number | undefined> = [];
  const parity = async (_a: string[], _s: AbortSignal, o?: { timeoutMs?: number }) => {
    limits.push(o?.timeoutMs);
    return { exit: 1, out: "", err: "stopped here" };
  };
  await runPlan({ dir }, { parity });
  const templates = Array.from({ length: 42 }, (_, i) => ({
    ...{ id: `other-${i}`, kind: "other", page: `/t-${i}`, examples: [`/t-${i}`], members: [] },
  }));
  writeFileSync(join(dir, "inventory.json"), JSON.stringify({ templates, sections: [] }));
  await runPlan({ dir }, { parity });
  expect(limits[0]).toBe(30 * 60_000);
  expect(limits[1]).toBeGreaterThanOrEqual(42 * 2 * 60_000);
});

describe("a thin plan does not go through as if fine", () => {
  const thinHome = {
    path: "/",
    kind: "home",
    components: ["submenu", "product-carousel"],
    coverage: {
      sections: { visual: 11, inRows: 2 },
      height: { mobile: 0.33, desktop: 0.28 },
      missing: ["flex-layout.row#hero", "shelf#best-sellers"],
    },
  };
  const fullPdp = {
    path: "/p/shoe",
    kind: "pdp",
    coverage: { sections: { visual: 5, inRows: 5 }, height: { mobile: 1, desktop: 1 } },
  };

  it("asks the owner, naming the pages and what is missing, instead of passing", async () => {
    const out = await runPlan({ dir }, { parity: capture(plan([thinHome, fullPdp])).parity });
    expect(out.status).toBe("waiting");
    if (out.status !== "waiting") return;
    expect(out.thin.map((t) => t.path)).toEqual(["/"]);
    const qs = readQuestions(dir);
    expect(qs).toHaveLength(1);
    expect(qs[0]).toMatchObject({
      id: out.questionId,
      code: "plan-thin",
      blocks: "plan: thin",
      status: "open",
    });
    expect(qs[0]?.question).toContain(
      "\n- /: 2/11 sections: 33% of the height on mobile: 28% of the height on desktop: missing flex-layout.row#hero, shelf#best-sellers",
    );
    expect(qs[0]?.question).not.toContain("/p/shoe");
    // The run router reads the end: not a plan that went through.
    expect(lastPlan(readEvents(dir) as never)).toEqual({ status: "waiting", reason: out.reason });
  });

  it("goes through once the owner answers continue, and says which pages were let through thin", async () => {
    const first = await runPlan({ dir }, { parity: capture(plan([thinHome, fullPdp])).parity });
    if (first.status !== "waiting") throw new Error(first.status);
    expect(answerQuestion(dir, first.questionId, "continue").ok).toBe(true);
    const out = await runPlan({ dir }, { parity: capture(plan([thinHome, fullPdp])).parity });
    expect(out).toMatchObject({ status: "planned", thin: [{ path: "/" }] });
    expect(readQuestions(dir)).toHaveLength(1);
  });

  it("asks again about a page the answer did not cover", async () => {
    const first = await runPlan({ dir }, { parity: capture(plan([thinHome, fullPdp])).parity });
    if (first.status !== "waiting") throw new Error(first.status);
    answerQuestion(dir, first.questionId, "continue");
    const thinPdp = {
      ...fullPdp,
      coverage: { sections: { visual: 5, inRows: 1 }, missing: ["flex-layout.row#product-main"] },
    };
    const out = await runPlan({ dir }, { parity: capture(plan([thinHome, thinPdp])).parity });
    expect(out.status).toBe("waiting");
    expect(readQuestions(dir)).toHaveLength(2);
  });

  it("offers a redo only when something on disk can redo it, and not again after it could not", async () => {
    const out = await runPlan({ dir }, { parity: capture(plan([thinHome])).parity });
    if (out.status !== "waiting") throw new Error(out.status);
    // No recording, and a capture that read no declared section: nothing to redo from.
    expect(readQuestions(dir)[0]?.options).toEqual(["continue", "stop"]);
    mkdirSync(join(dir, "golden"));
    writeFileSync(join(dir, "golden", "context.json"), "{}");
    answerQuestion(dir, out.questionId, "stop");
    const again = await runPlan({ dir }, { parity: capture(plan([thinHome])).parity });
    if (again.status !== "waiting") throw new Error(again.status);
    expect(readQuestions(dir)[1]?.options).toEqual(["redo", "continue", "stop"]);
    // A recording that cannot be read: the redo is tried, says it cannot, and is not offered again.
    answerQuestion(dir, again.questionId, "redo");
    const c = capture(plan([thinHome]));
    const third = await runPlan({ dir }, { parity: c.parity });
    // The redo runs as its own process, never in the hub's.
    expect(c.calls).toContainEqual(["plan", "redo", "--apply", "--json", "--dir", dir]);
    expect(third.status).toBe("waiting");
    expect(readQuestions(dir)[2]?.options).toEqual(["continue", "stop"]);
  });

  it("leaves a plan no page of which was measured as it was: a store with no declared sections is not judged", async () => {
    const out = await runPlan(
      { dir },
      { parity: capture(plan([{ path: "/", kind: "home", components: ["hero"] }])).parity },
    );
    expect(out.status).toBe("planned");
    expect(readQuestions(dir)).toHaveLength(0);
  });
});
