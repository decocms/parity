import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { defaultOutput } from "../../src/hub/data.ts";
import {
  type GoLiveSourcesDeps,
  nextAfterGoLiveSources,
  runGoLiveSources,
} from "../../src/hub/go-live-sources.ts";
import { automatedScenarios, readingsDir } from "../../src/hub/measure-now.ts";
import { answerQuestion, readQuestions } from "../../src/questions.ts";
import { discoverRuns } from "../../src/storage/fs.ts";
import { writeScenarioPass } from "../helpers/scenario-pass.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

let tmp: ReturnType<typeof makeTmpDir>;
let dir: string;
const put = (name: string, v: unknown) => {
  mkdirSync(dirname(join(dir, name)), { recursive: true });
  writeFileSync(join(dir, name), JSON.stringify(v));
};
const state = () => JSON.parse(readFileSync(join(dir, "migration.json"), "utf8"));
/** The target's regression suite, as the fixes of sweep cards commit it. */
const suite = () => mkdirSync(join(tmp.path, "tests", "qa"), { recursive: true });
/** Every card closed, as the fix loop leaves them before the next round's sources. */
const closeCards = () =>
  put("migration.json", {
    ...state(),
    queue: state().queue.map((c: object) => ({ ...c, status: "done" })),
  });
const SNAPSHOT = { sha: "aaaaaaa1111111", at: "2026-01-01T00:00:00.000Z" };

beforeEach(() => {
  tmp = makeTmpDir();
  dir = join(tmp.path, ".parity");
  put("migration-plan.json", {
    url: "https://shop.example.com",
    timestamp: "2026-01-01T00:00:00.000Z",
    source: { kind: "deco-fresh", label: "Fresh", dir: null, notes: [] },
    target: { name: "tanstack-deco" },
    pages: [
      { path: "/", kind: "home", status: "done", components: ["Hero"] },
      { path: "/c", kind: "plp", status: "done", components: ["Shelf"] },
    ],
    components: [
      {
        name: "Hero",
        role: "x",
        scope: "page",
        origin: "x",
        status: "done",
        file: "sections/Hero.tsx",
      },
      {
        name: "Shelf",
        role: "x",
        scope: "page",
        origin: "x",
        status: "done",
        file: "sections/Shelf.tsx",
      },
    ],
  });
  put("migration.json", {
    ...{ phase: "go-live", round: 4, siteProfile: "commerce" },
    source: { prodUrl: "https://shop.example.com", repo: "/src/acme", snapshot: SNAPSHOT },
    target: { repo: "acme/store" },
    parity: { preview: "https://cand.example.com" },
    queue: [],
  });
});
afterEach(() => tmp.cleanup());

const drift = (over: object = {}) =>
  JSON.stringify({
    ...{ source: "/src/acme", base: SNAPSHOT.sha, baseFrom: "snapshot" },
    ...{
      head: { ref: "origin/main", sha: "bbbbbbb2222222" },
      commits: 0,
      commitList: [],
      files: [],
    },
    ...over,
  });
let n = 0;
const run = (report: object) =>
  put(`runs/x-${++n}/report.json`, { timestamp: new Date().toISOString(), ...report });
const step = (step: string, ms: number, o: object = {}) => ({
  ...{ step, ms, ok: true, spread: { minMs: ms - 10, maxMs: ms + 10, samples: 3 } },
  ...o,
});
const bench = (cand: object[], prod: object[] = cand.map(() => step("home-to-plp", 1000))) =>
  run({
    viewports: ["mobile"],
    sides: [
      { side: "prod", viewport: "mobile", steps: prod },
      { side: "cand", viewport: "mobile", steps: cand },
    ],
  });

/** `writes` leaves the command's files; what it returns, if a string, is what it printed. */
type Say = { exit: number; out?: string; writes?: (args: string[]) => unknown };
/** Scripted commands, by verb; every call is recorded. */
function deps(say: Record<string, Say | Say[]>) {
  const called: string[][] = [];
  const d: GoLiveSourcesDeps = {
    parity: async (args) => {
      called.push(args);
      const verb =
        args[0] === "sweep" && args[1] === "regress"
          ? "regress"
          : args.slice(0, 2).join(" ") === "qa file"
            ? "qa"
            : (args[0] as string);
      const list = say[verb];
      const s = Array.isArray(list) ? (list.shift() ?? { exit: 2 }) : (list ?? { exit: 2 });
      const printed = s.writes?.(args);
      return { exit: s.exit, out: s.out ?? (typeof printed === "string" ? printed : "") };
    },
  };
  return {
    d,
    called,
    verbs: () => called.map((a) => (a[0] === "sweep" && a[1] === "regress" ? "regress" : a[0])),
  };
}
const scenarioPass =
  (issues: object[] = [], over?: (c: Record<string, unknown>) => Record<string, unknown>) =>
  (args: string[]) =>
    writeScenarioPass(args, issues, over);
const CLEAN = {
  drift: { exit: 0, out: drift() },
  run: { exit: 0, writes: scenarioPass() },
  benchmark: { exit: 0, writes: () => bench([step("home-to-plp", 1000)]) },
  sweep: { exit: 0, writes: () => run({ mode: "sweep", issues: [] }) },
  qa: { exit: 0, out: "{}" },
};

describe("the go-live sources", () => {
  it("pass when each one judged and found nothing, and move reconciledTo, never the snapshot", async () => {
    const x = deps(CLEAN);
    const r = await runGoLiveSources({ dir }, x.d);
    expect(r.sources.map((s) => [s.source, s.status])).toEqual([
      ["drift", "clean"],
      ["benchmark", "clean"],
      ["qa-sweep", "clean"],
      ["scenarios", "clean"],
    ]);
    expect(r.status).toBe("passed");
    expect(nextAfterGoLiveSources(r).do).toBe("advance");
    expect(state().source.snapshot).toEqual(SNAPSHOT);
    expect(state().source.reconciledTo.sha).toBe("bbbbbbb2222222");
  });

  it("holds the go-live when drift cannot tell, and leaves the source's record as it was", async () => {
    const x = deps({
      ...CLEAN,
      drift: {
        exit: 2,
        out: JSON.stringify({ error: { code: "fetch_failed", message: "git fetch failed" } }),
      },
    });
    const r = await runGoLiveSources({ dir }, x.d);
    expect(r.status).toBe("inconclusive");
    expect(r.sources[0]).toMatchObject({
      source: "drift",
      status: "inconclusive",
      reason: "git fetch failed",
    });
    const next = nextAfterGoLiveSources(r);
    expect(next.do).toBe("ask");
    expect(next.reason).toContain("git fetch failed");
    expect(state().source).toEqual({
      prodUrl: "https://shop.example.com",
      repo: "/src/acme",
      snapshot: SNAPSHOT,
    });
  });

  it("turns a changed file into a card on the page its component is on; a file nobody built from holds", async () => {
    const x = deps({
      ...CLEAN,
      drift: {
        exit: 1,
        out: drift({
          commits: 2,
          files: [
            { path: "sections/Shelf.tsx", status: "M", group: "sections" },
            { path: "static/robots.txt", status: "M", group: "static" },
          ],
        }),
      },
    });
    const r = await runGoLiveSources({ dir }, x.d);
    const d = r.sources[0];
    expect(d).toMatchObject({
      status: "findings",
      found: 2,
      cards: ["drift:bbbbbbb:shelf"],
      cardPages: ["/c"],
    });
    expect(d?.unfiled).toEqual([
      { what: "static/robots.txt", reason: "no component of the plan is built from it" },
    ]);
    expect(state().queue).toHaveLength(1);
    expect(state().queue[0]).toMatchObject({
      id: "drift:bbbbbbb:shelf",
      page: "/c",
      from: "drift",
    });
    // One file is not accounted for: the next reading must still see it.
    expect(state().source.reconciledTo).toBeUndefined();
    expect(state().source.snapshot).toEqual(SNAPSHOT);
    expect(nextAfterGoLiveSources(r)).toMatchObject({ do: "ask" });
  });

  it("files a benchmark step slower beyond its noise, on the page of its kind", async () => {
    const x = deps({
      ...CLEAN,
      benchmark: { exit: 0, writes: () => bench([step("home-to-plp", 1500)]) },
    });
    const r = await runGoLiveSources({ dir }, x.d);
    expect(r.sources[1]).toMatchObject({ status: "findings", found: 1, cardPages: ["/c"] });
    expect(nextAfterGoLiveSources(r)).toMatchObject({ do: "round", round: 5, pages: ["/c"] });
  });

  it("a record that read no source holds, never advances", () => {
    expect(
      nextAfterGoLiveSources({ key: "g4", round: 4, status: "passed", sources: [] }),
    ).toMatchObject({ do: "ask", reason: expect.stringContaining("no go-live source was read") });
  });

  it("does not call a delta inside the passes' own spread a regression (false positive)", async () => {
    const noisy = step("home-to-plp", 1200, { spread: { minMs: 700, maxMs: 1600, samples: 3 } });
    const x = deps({ ...CLEAN, benchmark: { exit: 0, writes: () => bench([noisy]) } });
    const r = await runGoLiveSources({ dir }, x.d);
    expect(r.sources[1]).toMatchObject({ status: "clean", found: 0 });
  });

  it("a benchmark that timed nothing is not a clean one", async () => {
    const x = deps({
      ...CLEAN,
      benchmark: { exit: 0, writes: () => bench([step("home-to-plp", 900, { ok: false })]) },
    });
    const r = await runGoLiveSources({ dir }, x.d);
    expect(r.sources[1]).toMatchObject({ status: "inconclusive" });
    expect(r.sources[1]?.reason).toContain("not timed: mobile home-to-plp");
    expect(r.status).toBe("inconclusive");
  });

  it("does not time a dev server", async () => {
    put("migration.json", { ...state(), parity: { preview: "http://localhost:3000" } });
    const x = deps(CLEAN);
    const r = await runGoLiveSources({ dir }, x.d);
    expect(r.sources[1]?.reason).toContain("dev server");
    expect(x.verbs()).not.toContain("benchmark");
  });

  it("a sweep that did not finish holds; a killed run goes on from its record, and the next round runs the suite", async () => {
    const first = deps({
      ...CLEAN,
      sweep: { exit: 2, writes: () => run({ mode: "sweep", issues: [] }) },
    });
    const a = await runGoLiveSources({ dir }, first.d);
    expect(a.sources[2]).toMatchObject({ status: "inconclusive" });
    // Tried again in the round: drift and the benchmark read already, only the sweep runs.
    const again = deps(CLEAN);
    const b = await runGoLiveSources({ dir }, again.d);
    expect(again.verbs()).toEqual(["sweep"]);
    expect(b.status).toBe("passed");
    // Passed is final for the round.
    const third = deps(CLEAN);
    expect((await runGoLiveSources({ dir }, third.d)).status).toBe("passed");
    expect(third.verbs()).toEqual([]);
    // The next round: the suite, not a second full sweep.
    suite();
    put("migration.json", { ...state(), round: 5 });
    const next = deps({
      ...CLEAN,
      regress: {
        exit: 1,
        out: JSON.stringify({
          issues: [
            {
              id: "spec:cart",
              severity: "high",
              category: "functional",
              check: "regression",
              summary: "cart is back",
              page: "/c",
              verify: "npx playwright test cart",
            },
          ],
        }),
      },
    });
    const c = await runGoLiveSources({ dir }, next.d);
    expect(next.verbs()).toEqual(["drift", "benchmark", "regress", "qa", "run"]);
    expect(c.sources[2]).toMatchObject({ status: "findings", cards: ["spec:cart"] });
    expect(state().queue.find((q: { id: string }) => q.id === "spec:cart")).toMatchObject({
      from: "sweep",
    });
  });

  it("a sweep finding on no plan page is said and holds, not dropped", async () => {
    const x = deps({
      ...CLEAN,
      sweep: {
        exit: 1,
        writes: () =>
          run({
            mode: "sweep",
            issues: [
              {
                id: "s1",
                severity: "high",
                category: "functional",
                check: "x",
                summary: "broken",
                page: "https://cand.example.com/elsewhere",
              },
            ],
          }),
      },
    });
    const r = await runGoLiveSources({ dir }, x.d);
    expect(r.sources[2]?.unfiled).toEqual([
      { what: "s1", reason: "on no plan page (https://cand.example.com/elsewhere)" },
    ]);
    expect(nextAfterGoLiveSources(r).do).toBe("ask");
  });

  it("after a clean sweep, a target with no regression suite is swept again, not held for ever", async () => {
    // Round 4: the sweep finds nothing; the benchmark files one card.
    const four = await runGoLiveSources(
      { dir },
      deps({ ...CLEAN, benchmark: { exit: 0, writes: () => bench([step("home-to-plp", 1500)]) } })
        .d,
    );
    expect(four.sources[2]).toMatchObject({ status: "clean" });
    expect(nextAfterGoLiveSources(four)).toMatchObject({ do: "round", round: 5 });
    // Round 5, the card closed, nothing in tests/qa: `sweep regress` would exit 2 every round.
    closeCards();
    put("migration.json", { ...state(), round: 5 });
    const x = deps(CLEAN);
    const five = await runGoLiveSources({ dir }, x.d);
    expect(x.verbs()).toEqual(["drift", "benchmark", "sweep", "run"]);
    expect(five.status).toBe("passed");
  });

  it("with a suite in the target, a regression run that ran nothing still holds", async () => {
    await runGoLiveSources({ dir }, deps(CLEAN).d);
    suite();
    put("migration.json", { ...state(), round: 5 });
    const x = deps({
      ...CLEAN,
      regress: {
        exit: 2,
        out: JSON.stringify({ issues: [{ id: "sweep:regression:none-ran", inconclusive: true }] }),
      },
    });
    const r = await runGoLiveSources({ dir }, x.d);
    expect(x.verbs()).toContain("regress");
    expect(r.sources[2]).toMatchObject({ status: "inconclusive" });
    expect(r.status).toBe("inconclusive");
  });

  it("a file outside the plan is one question: its component's card is not filed again, and the answer moves the base", async () => {
    const changed = drift({
      commits: 1,
      files: [
        { path: "sections/Hero.tsx", status: "M", group: "sections" },
        { path: "README.md", status: "M", group: "(root)" },
      ],
    });
    const four = await runGoLiveSources(
      { dir },
      deps({ ...CLEAN, drift: { exit: 1, out: changed } }).d,
    );
    expect(four.sources[0]).toMatchObject({
      cards: ["drift:bbbbbbb:hero"],
      cardedTo: "bbbbbbb2222222",
    });
    const asked = readQuestions(dir);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ blocks: "go-live: drift bbbbbbb2222222", status: "open" });
    expect(asked[0]?.question).toContain("README.md");
    expect(nextAfterGoLiveSources(four)).toMatchObject({ do: "ask", questions: [asked[0]?.id] });
    // Rounds 5 and 6, the Hero card closed, the question still open: the same commits file nothing again.
    for (const round of [5, 6]) {
      closeCards();
      put("migration.json", { ...state(), round });
      const x = deps({ ...CLEAN, drift: { exit: 1, out: changed } });
      const r = await runGoLiveSources({ dir }, x.d);
      expect(x.verbs(), `round ${round}`).not.toContain("drift");
      expect(r.sources[0]?.cards, `round ${round}`).toEqual([]);
      expect(nextAfterGoLiveSources(r).do, `round ${round}`).toBe("ask");
    }
    expect(state().queue.map((c: { id: string }) => c.id)).toEqual(["drift:bbbbbbb:hero"]);
    expect(readQuestions(dir)).toHaveLength(1);
    expect(state().source.reconciledTo).toBeUndefined();
    // Answered: read again in the same round, from the head everything was accounted to.
    expect(answerQuestion(dir, String(asked[0]?.id), "deferred").ok).toBe(true);
    const x = deps({ ...CLEAN, drift: { exit: 0, out: drift() } });
    const r = await runGoLiveSources({ dir }, x.d);
    expect(x.verbs()).toEqual(["drift"]);
    expect(r.sources[0]).toMatchObject({ status: "clean" });
    expect(r.status).toBe("passed");
    expect(state().source.reconciledTo.sha).toBe("bbbbbbb2222222");
    expect(state().source.snapshot).toEqual(SNAPSHOT);
  });
});

describe("the go-live scenarios", () => {
  const scen = (r: Awaited<ReturnType<typeof runGoLiveSources>>) =>
    r.sources.find((s) => s.source === "scenarios");

  it("runs every automated scenario on live production, into the readings, never into the output", async () => {
    const x = deps(CLEAN);
    const r = await runGoLiveSources({ dir }, x.d);
    const args = x.called.find((a) => a[0] === "run") as string[];
    const at = (f: string) => args[args.indexOf(f) + 1];
    expect(at("--scenario")?.split(",")).toEqual(automatedScenarios());
    expect(automatedScenarios().length).toBeGreaterThan(5);
    // No check judges these yet: in the pass, a cell that only opened would count as judged.
    expect(at("--scenario")?.split(",")).not.toContain("keyboard");
    expect(at("--scenario")?.split(",")).not.toContain("a11y-tree");
    // No milestone: the pages the plan closed. Production from the record, never a recording.
    expect(at("--pages")).toBe("/,/c");
    expect(at("--prod")).toBe("https://shop.example.com");
    expect(args).not.toContain("--golden");
    expect(at("--output")).toBe(readingsDir(dir));
    expect(scen(r)).toMatchObject({ status: "clean", found: 0 });
    // A `parity run` with a verdict in the output would be read as the loop's own measurement.
    expect(discoverRuns(dir, defaultOutput(dir)).some((d) => d.id.startsWith("sc-"))).toBe(false);
  });

  it("files a scenario finding on its plan page, and leaves a base check's finding and an inconclusive one alone", async () => {
    const issues = [
      {
        ...{ id: "inapp-arrival:landed-elsewhere:inapp-instagram:/c::mobile", severity: "high" },
        ...{ category: "functional", check: "inapp-arrival", page: "/c::mobile::inapp-instagram" },
        summary:
          'Link aberto em "Link aberto no navegador do Instagram": a prod fica em /c, a candidata vai para /',
      },
      // False positives: a finding of a base check in the same report, and a "both sides fail" note.
      {
        id: "web-vitals:x",
        severity: "high",
        category: "performance",
        check: "web-vitals-mobile",
        page: "/c::mobile",
        summary: "x",
      },
      {
        ...{
          id: "scenario-page-health:both:slow-3g",
          severity: "medium",
          check: "scenario-page-health",
        },
        ...{ page: "/::mobile::slow-3g", summary: "both fail", inconclusive: true },
      },
    ];
    const x = deps({ ...CLEAN, run: { exit: 1, writes: scenarioPass(issues) } });
    const r = await runGoLiveSources({ dir }, x.d);
    const filed = JSON.parse(
      readFileSync(join(dir, "qa", "golive-r4-scenarios", "findings.json"), "utf8"),
    ).issues;
    expect(filed).toHaveLength(1);
    expect(filed[0]).toMatchObject({ page: "/c", check: "inapp-arrival" });
    expect(filed[0].verify).toContain("--scenario inapp-instagram --pages /c");
    expect(x.called.find((a) => a[0] === "qa")).toContain("scenarios");
    expect(scen(r)).toMatchObject({ status: "findings", found: 1 });
    // A card: the next round works it.
    expect(nextAfterGoLiveSources(r)).toMatchObject({ do: "round", pages: ["/c"] });
  });

  it("tests five pages across page kinds, names the ones left out, and does not hold for them", async () => {
    const plan = JSON.parse(readFileSync(join(dir, "migration-plan.json"), "utf8"));
    const page = (path: string, kind: string) => ({ path, kind, status: "done", components: [] });
    put("migration-plan.json", {
      ...plan,
      pages: [
        ...[page("/c", "plp"), page("/c2", "plp"), page("/c3", "plp"), page("/c4", "plp")],
        ...[page("/", "home"), page("/p1", "pdp"), page("/p2", "pdp")],
      ],
    });
    const x = deps(CLEAN);
    const r = await runGoLiveSources({ dir }, x.d);
    const args = x.called.find((a) => a[0] === "run") as string[];
    // Not the first five in plan order (four listings and the home): a page of each kind first.
    expect(args[args.indexOf("--pages") + 1]).toBe("/c,/c2,/,/p1,/p2");
    expect(scen(r)).toMatchObject({ status: "clean" });
    expect(scen(r)?.reason).toBe(
      "2 of 7 pages not opened (the pass takes 5, across page kinds): /c3, /c4",
    );
    expect(r.status).toBe("passed");
  });

  it("a pass that could not judge a cell holds the go-live, and never reads as clean", async () => {
    const torn = scenarioPass([], (c) =>
      c.scenario === "slow-3g" && c.side === "prod"
        ? { ...c, status: 0, error: "Timeout 120000ms exceeded" }
        : c,
    );
    const r = await runGoLiveSources({ dir }, deps({ ...CLEAN, run: { exit: 0, writes: torn } }).d);
    expect(scen(r)?.status).toBe("inconclusive");
    expect(scen(r)?.reason).toContain("/::mobile slow-3g");
    expect(r.status).toBe("inconclusive");
    expect(nextAfterGoLiveSources(r).do).toBe("ask");
  });

  it("reads its own pass, never a test asked by hand that lands in the same folder meanwhile", async () => {
    // Its own pass could not judge a cell; a one-scenario test asked by hand during it ends first, with a higher id,
    // clean. Taking "the first new folder" read that one and advanced the go-live on a pass it never read.
    const torn = scenarioPass([], (c) =>
      c.scenario === "slow-3g" && c.side === "prod" ? { ...c, status: 0, error: "Timeout" } : c,
    );
    const own = (args: string[]) => {
      const printed = torn(args);
      writeScenarioPass(
        ["--scenario", "inapp-whatsapp", "--pages", "/", "--output", readingsDir(dir)],
        [],
        undefined,
        "zz-testar-agora",
      );
      return printed;
    };
    const r = await runGoLiveSources({ dir }, deps({ ...CLEAN, run: { exit: 0, writes: own } }).d);
    expect(scen(r)).toMatchObject({ status: "inconclusive", ref: expect.stringMatching(/^sc-/) });
    expect(scen(r)?.reason).toContain("/::mobile slow-3g");
    expect(r.status).toBe("inconclusive");
  });

  it("a pass that left no report, or one the golden skipped, is inconclusive with why", async () => {
    const none = await runGoLiveSources(
      { dir },
      deps({ ...CLEAN, run: { exit: 2, out: "boom" } }).d,
    );
    expect(scen(none)).toMatchObject({ status: "inconclusive" });
    expect(scen(none)?.reason).toContain("left no report");
    // The run's own `skippedReason` (a golden run skips the pass): said, never clean.
    const skipping = (args: string[]) => {
      const printed = writeScenarioPass(args);
      const id = JSON.parse(printed).runId;
      const file = join(readingsDir(dir), "runs", id, "report.json");
      const r = JSON.parse(readFileSync(file, "utf8"));
      writeFileSync(
        file,
        JSON.stringify({ ...r, scenarioRun: { ...r.scenarioRun, skippedReason: "golden run" } }),
      );
      return printed;
    };
    const skipped = await runGoLiveSources(
      { dir },
      deps({ ...CLEAN, run: { exit: 0, writes: skipping } }).d,
    );
    expect(scen(skipped)).toMatchObject({
      status: "inconclusive",
      reason: "scenarios skipped: golden run",
    });
    expect(skipped.status).toBe("inconclusive");
  });

  it("tests the current milestone's pages when there is one, not every closed page", async () => {
    put("migration.json", {
      ...state(),
      milestones: [{ id: "m1", name: "Listagem", pages: ["/c"] }],
      activeMilestone: "m1",
    });
    const x = deps(CLEAN);
    await runGoLiveSources({ dir }, x.d);
    const args = x.called.find((a) => a[0] === "run") as string[];
    expect(args[args.indexOf("--pages") + 1]).toBe("/c");
  });

  it("a finding on no plan page is said as unfiled and counted, never dropped", async () => {
    const stray = {
      ...{ id: "inapp-arrival:landed-elsewhere:inapp-facebook:/x::mobile", severity: "high" },
      ...{ check: "inapp-arrival", page: "/x::mobile::inapp-facebook", summary: "x" },
    };
    const x = deps({ ...CLEAN, run: { exit: 1, writes: scenarioPass([stray]) } });
    const r = await runGoLiveSources({ dir }, x.d);
    expect(scen(r)).toMatchObject({ status: "findings", found: 1, cards: [] });
    expect(scen(r)?.unfiled).toEqual([
      { what: stray.id, reason: "on no plan page (/x::mobile::inapp-facebook)" },
    ]);
    // Nothing to file: no `qa file` was run for it.
    expect(x.called.some((a) => a[0] === "qa")).toBe(false);
  });

  it("with no candidate recorded, it judges nothing and says so", async () => {
    put("migration.json", { ...state(), parity: {} });
    const x = deps(CLEAN);
    const r = await runGoLiveSources({ dir }, x.d);
    expect(scen(r)).toMatchObject({
      status: "inconclusive",
      reason: "no candidate URL is recorded",
    });
    expect(x.verbs()).not.toContain("run");
  });
});
