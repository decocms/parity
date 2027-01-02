import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { type CapacityInputs, decideCapacity } from "../../src/commands/capacity.ts";
import { issuesFile } from "../../src/hub/page-loop-steps.ts";
import { loadRouterInput, qaOwed } from "../../src/hub/router-input.ts";
import {
  type Decision,
  type RouterCard,
  type RouterResults,
  type RouterRun,
  type RouterState,
  route,
} from "../../src/hub/router.ts";
import { claimRow } from "../../src/migrate/plan.ts";
import type { MigrationPlan, PlanComponent } from "../../src/migrate/plan.ts";
import { resolveCapabilities } from "../../src/scope/capabilities.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";
import { JUDGED, scored } from "../helpers/page-groups.ts";

const T0 = Date.parse("2026-02-01T10:00:00Z");
const min = (n: number) => T0 + n * 60_000;
const roomy: CapacityInputs = {
  cores: 16,
  load1: 1,
  availableGB: 40,
  swapUsedGB: 0,
  swapTotalGB: 0,
  freeDiskGB: 500,
};

const comp = (name: string, extra: Partial<PlanComponent> = {}): PlanComponent => ({
  name,
  role: "x",
  scope: "page",
  origin: "live-only",
  status: "done",
  file: `src/${name}.tsx`,
  ...extra,
});
const plan = (): MigrationPlan =>
  ({
    url: "https://shop.example.com",
    timestamp: "2026-01-01T00:00:00.000Z",
    source: { kind: "live-only", label: "Live only", dir: null, notes: [] },
    target: { name: "faststore-v4" },
    pages: [
      { path: "/", kind: "home", status: "code", components: ["Hero", "Shelf", "Footer"] },
      { path: "/p", kind: "pdp", status: "pending", components: ["Buy"] },
    ],
    components: [comp("Hero"), comp("Shelf"), comp("Footer", { status: "as-is" }), comp("Buy")],
  }) as unknown as MigrationPlan;

const steps = (...s: string[]) => s.map((step) => ({ step }));
const LIGHT = steps("fixer", "gate", "deterministic", "merge");
const LOGIC = steps("fixer", "build", "reviewer", "qa", "merge");
const card = (id: string, extra: Partial<RouterCard> = {}): RouterCard => ({
  id,
  title: `card ${id}`,
  status: "todo",
  severity: "high",
  page: "/",
  component: "Shelf",
  round: 0,
  route: LOGIC,
  recorded: [],
  ...extra,
});
/** A finished (or, with no outcome, running) step. */
const run = (
  id: string,
  step: string,
  at: number,
  outcome?: RouterRun["outcome"],
  extra: Partial<RouterRun> = {},
): RouterRun => ({
  id,
  step,
  cards: [],
  page: "/",
  round: 0,
  startMs: min(at),
  ...(outcome ? { stopMs: min(at + 1), outcome } : {}),
  ...extra,
});

const OFF = makeTmpDir("router-none-");
afterAll(() => OFF.cleanup());
const base = (extra: Partial<RouterState> = {}): RouterState => ({
  now: min(60),
  page: "/",
  worker: "hub",
  round: 0,
  fixRounds: 3,
  tokenLimit: null,
  maxParallel: 5,
  target: 90,
  confirmed: true,
  delegated: true,
  stackPrs: false,
  fixMode: "plugin",
  optimizeRound: null,
  plan: plan(),
  cards: [],
  runs: [],
  questions: [],
  decisions: [],
  routes: { state: "none" },
  capabilities: resolveCapabilities(OFF.path),
  ...extra,
});
const measured = (extra: Partial<RouterResults> = {}): RouterResults => ({
  reading: { ...scored(71), runId: "run-1", atMs: min(0) },
  stagnation: { verdict: "inconclusive", reason: "no round filed yet", rounds: [] },
  capacity: decideCapacity(roomy),
  tokensUsed: null,
  ...extra,
});
const answered = (blocks: string, answer: string, at: number) => ({
  id: `q-router-${at}`,
  ts: new Date(min(at)).toISOString(),
  status: "answered",
  blocks,
  answer,
});
const parked = (blocks: string) => ({
  id: "q-router-1",
  ts: new Date(min(1)).toISOString(),
  status: "open",
  blocks,
});

/** One line per decision: what is asserted of the sequence. */
function line(d: Decision): string {
  if (d.do === "dispatch")
    return `dispatch ${d.agent} [${d.cards.join(" ")}] r${d.round} #${d.attempt}`;
  if (d.do === "run") return `run ${d.step} [${d.cards.join(" ")}] #${d.attempt}`;
  if (d.do === "wait") return `wait ${d.for} [${d.on.join(" ")}]`;
  if (d.do === "park") return `park ${d.question.blocks}`;
  return `stop ${d.why}`;
}

/** Every unordered array in another order; a card's `route` is the one order that means something. */
function shuffled<T>(value: T, seed: number): T {
  let s = seed;
  const rnd = () => {
    s = (s * 1103515245 + 12345) % 2147483648;
    return s / 2147483648;
  };
  const walk = (v: unknown, name = ""): unknown => {
    if (Array.isArray(v)) {
      const out = v.map((x) => walk(x));
      if (name !== "route")
        for (let i = out.length - 1; i > 0; i--) {
          const j = Math.floor(rnd() * (i + 1));
          [out[i], out[j]] = [out[j], out[i]];
        }
      return out;
    }
    return v && typeof v === "object"
      ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x, k)]))
      : v;
  };
  return walk(value) as T;
}

/**
 * One page, one round, recorded by hand: what the caller had written down before each question, and
 * the answer. The recording never looks at the router's decision, so a wrong one cannot be echoed back.
 */
function recording(): Array<{ state: RouterState; results: RouterResults; expected: string }> {
  const out: Array<{ state: RouterState; results: RouterResults; expected: string }> = [];
  let t = 0;
  let runs: RouterRun[] = [];
  let cards: RouterCard[] = [];
  let reading: RouterResults["reading"] = null;
  const ask = (expected: string) => {
    t += 2;
    out.push({
      state: structuredClone(base({ now: min(t), cards, runs })),
      results: measured({ reading }),
      expected,
    });
  };
  const start = (id: string, step: string, ids: string[] = []) => {
    runs = [...runs, run(id, step, t, undefined, { cards: ids })];
  };
  const end = (
    id: string,
    outcome: RouterRun["outcome"] = "ok",
    extra: Partial<RouterRun> = {},
  ) => {
    runs = runs.map((r) => (r.id === id ? { ...r, stopMs: min(t), outcome, ...extra } : r));
  };
  const did = (
    id: string,
    step: string,
    ids: string[],
    outcome: RouterRun["outcome"] = "ok",
    extra: Partial<RouterRun> = {},
  ) => {
    start(id, step, ids);
    end(id, outcome, extra);
  };
  const set = (ids: string[], patch: Partial<RouterCard>) => {
    cards = cards.map((c) => (ids.includes(c.id as string) ? { ...c, ...patch } : c));
  };

  ask("run measure [] #1");
  start("m1", "measure");
  ask("wait agents [m1]");
  end("m1");
  reading = { ...scored(71), runId: "run-1", atMs: runs[0]?.startMs as number };
  ask("dispatch triager [] r0 #1");
  start("t1", "triager");
  ask("wait agents [t1]");
  end("t1");
  ask("dispatch card-reviewer [] r0 #1");
  did("cr1", "card-reviewer", []);
  ask("run file-findings [] #1");
  did("ff1", "file-findings", []);
  cards = [
    card("A", { component: "Hero", route: LIGHT, severity: "high" }),
    card("B", { component: "Hero", route: LIGHT, severity: "low" }),
    card("C", { severity: "medium" }),
    card("D", { component: "Footer" }),
    card("E", { status: "deferred", reason: "polish, not this stage" }),
  ];
  ask("dispatch fixer [A B] r0 #1");
  start("f1", "fixer", ["A", "B"]);
  ask("dispatch fixer [C] r0 #1");
  start("f2", "fixer", ["C"]);
  ask("wait agents [f1 f2]");
  end("f1");
  set(["A", "B"], { pr: "11", status: "in_review" });
  ask("run gate [A B] #1");
  did("g1", "gate", ["A", "B"]);
  ask("run deterministic [A B] #1");
  did("d1", "deterministic", ["A", "B"]);
  ask("run route-check [A B] #1");
  did("rc1", "route-check", ["A", "B"]);
  ask("run merge [A B] #1");
  did("mg1", "merge", ["A", "B"]);
  set(["A", "B"], { status: "done", mergedAtMs: min(t) });
  end("f2", "failed");
  ask("dispatch fixer [C] r0 #2");
  did("f3", "fixer", ["C"]);
  set(["C"], { pr: "12", status: "in_review" });
  ask("run build [C] #1");
  did("b1", "build", ["C"]);
  ask("dispatch reviewer [C] r0 #1");
  did("rv1", "reviewer", ["C"], "changes");
  ask("dispatch fixer [C] r0 #1");
  did("f4", "fixer", ["C"]);
  ask("run build [C] #1");
  did("b2", "build", ["C"]);
  ask("dispatch reviewer [C] r0 #1");
  did("rv2", "reviewer", ["C"]);
  ask("dispatch qa [C] r0 #1");
  did("qa1", "qa", ["C"]);
  ask("run route-check [C] #1");
  did("rc2", "route-check", ["C"], "changes", { missing: ["security"] });
  ask("dispatch security [C] r0 #1");
  did("s1", "security", ["C"]);
  ask("run route-check [C] #1");
  did("rc3", "route-check", ["C"]);
  ask("run merge [C] #1");
  did("mg2", "merge", ["C"]);
  set(["C"], { status: "done", mergedAtMs: min(t) });
  ask("run measure [] #1");
  start("m2", "measure");
  end("m2", "inconclusive");
  reading = { ...scored(null), runId: "run-2", atMs: min(t) };
  ask("run measure [] #2");
  did("m3", "measure", []);
  reading = { ...scored(93), runId: "run-3", atMs: min(t) };
  ask("stop target");
  return out;
}

describe("replay", () => {
  const log = recording();
  const play = (seed?: number) =>
    log.map((e) =>
      seed === undefined
        ? route(e.state, e.results)
        : route(shuffled(e.state, seed), shuffled(e.results, seed)),
    );

  it("gives exactly the recorded sequence", () => {
    expect(log).toHaveLength(27);
    expect(play().map(line)).toEqual(log.map((e) => e.expected));
  });

  it("gives the same decisions, reasons and facts a second time and with every input array shuffled", () => {
    expect(log).toHaveLength(27);
    const first = play();
    expect(play()).toEqual(first);
    // The shuffle has to move something, or this test proves nothing.
    const moved = log.filter(
      (e) => JSON.stringify(shuffled(e.state, 7)) !== JSON.stringify(e.state),
    );
    expect(moved).toHaveLength(27);
    for (const seed of [1, 7, 42, 99]) expect(play(seed)).toEqual(first);
  });

  it("gives every decision a reason and the facts behind it, and never changes its input", () => {
    expect(log).toHaveLength(27);
    for (const e of log) {
      const before = structuredClone(e);
      const d = route(e.state, e.results);
      expect(d.reason).not.toBe("");
      expect(d.facts).toMatchObject({ page: "/", round: 0, target: 90 });
      expect(e).toEqual(before);
    }
  });

  it("returns what it will not do, up to the end", () => {
    const last = route(log.at(-1)!.state, log.at(-1)!.results);
    expect(last.deferred.filter((d) => d.kind === "card")).toEqual([
      { kind: "card", id: "D", reason: "Footer is as-is in the plan" },
      { kind: "card", id: "E", reason: "polish, not this stage" },
    ]);
    // At target is about the score; the page's unverified rows are still named.
    expect(last.deferred.filter((d) => d.kind === "component").map((d) => d.id)).toEqual([
      "Hero",
      "Shelf",
    ]);
  });
});

describe("a caller that carries every decision out", () => {
  /** Runs the loop to its end with outcomes drawn from `pick`; the decisions, in order. */
  function drive(
    pick: (step: string) => RouterRun["outcome"],
    score: (n: number) => number | null,
  ): string[] {
    const s = base({ fixRounds: 3, cards: [] });
    let reading: RouterResults["reading"] = null;
    const seen: string[] = [];
    for (let t = 1; t < 400; t += 2) {
      s.now = min(t);
      const d = route(structuredClone(s), measured({ reading }));
      seen.push(line(d));
      if (d.do === "stop" || d.do === "wait") return seen;
      if (d.do === "park") {
        s.questions.push({
          ...d.question,
          id: `q-${t}`,
          ts: new Date(min(t)).toISOString(),
          status: "open",
        });
        continue;
      }
      const step = d.do === "dispatch" ? d.agent : d.step;
      const outcome = pick(step);
      s.round = d.round;
      s.runs.push(
        run(`x${t}`, step, t, outcome, {
          cards: d.cards,
          round: d.round,
          ...(outcome === "changes" && step === "route-check" ? { missing: ["qa"] } : {}),
        }),
      );
      const mine = s.cards.filter((c) => d.cards.includes(c.id as string));
      if (outcome !== "ok") continue;
      if (step === "measure") reading = { ...scored(score(seen.length)), runId: `m${t}`, atMs: min(t) };
      if (step === "file-findings")
        for (const n of ["a", "b", "c"])
          s.cards.push(
            card(`${n}${d.round}`, {
              round: d.round,
              component: `Part-${n}`,
              route: n === "a" ? LIGHT : LOGIC,
            }),
          );
      if (step === "fixer") for (const c of mine) c.pr = c.pr ?? String(100 + s.cards.indexOf(c));
      if (step === "merge")
        for (const c of mine) Object.assign(c, { status: "done", mergedAtMs: min(t + 1) });
    }
    return seen;
  }

  it("ends, whatever fails", () => {
    const outcomes = ["changes", "inconclusive", "failed", "lost", "unreported"] as const;
    expect(outcomes).toHaveLength(5);
    // Every step fails the same way: nothing is ever measured, so nothing is ever dispatched.
    for (const o of outcomes)
      expect(
        drive(
          () => o,
          () => 50,
        ),
      ).toEqual([
        "run measure [] #1",
        "run measure [] #2",
        "park page /: measurement",
        "stop nothing-measured",
      ]);
    // Measurement and triage work and one other step never does: the cards are parked.
    const others = [
      "fixer",
      "gate",
      "deterministic",
      "build",
      "reviewer",
      "qa",
      "route-check",
      "merge",
    ];
    expect(others).toHaveLength(8);
    for (const bad of others)
      for (const o of outcomes) {
        const seen = drive(
          (step) => (step === bad ? o : "ok"),
          () => 50,
        );
        // No card gets through these: the page stays as it was, and one triage of it is enough.
        const none = /^(fixer|route-check|merge)$/.test(bad);
        const triages = seen.filter((l) => l.startsWith("dispatch triager")).length;
        const end = seen.at(-1)?.replace(/ \[.*/, "");
        expect([bad, o, end, triages]).toEqual([
          ...[bad, o],
          ...(none ? ["wait answer", 1] : ["stop budget", 3]),
        ]);
      }
    // And with luck: 200 runs of mixed outcomes.
    const ends = new Set<string | undefined>();
    for (let seed = 1; seed <= 200; seed++) {
      let n = seed;
      const rnd = () => {
        n = (n * 1103515245 + 12345) % 2147483648;
        return n / 2147483648;
      };
      const seen = drive(
        () => (rnd() < 0.75 ? "ok" : outcomes[Math.floor(rnd() * outcomes.length)]),
        () => (rnd() < 0.1 ? null : 40 + rnd() * 55),
      );
      expect(seen.length).toBeLessThan(199);
      expect(seen.at(-1)).toMatch(/^(stop|wait answer)/);
      ends.add(seen.at(-1));
    }
    expect([...ends]).toContain("stop target");
    expect([...ends]).toContain("stop budget");
  });

  it("merges every card it fixed when nothing fails", () => {
    const seen = drive(
      () => "ok",
      () => 50,
    );
    expect(seen.filter((l) => l.startsWith("run merge"))).toHaveLength(9);
    expect(seen.filter((l) => l.startsWith("dispatch triager"))).toEqual([
      "dispatch triager [] r0 #1",
      "dispatch triager [] r1 #1",
      "dispatch triager [] r2 #1",
    ]);
    expect(seen.at(-1)).toBe("stop budget");
  });
});

const filed = (round: number, at: number) =>
  run(`ff${round}`, "file-findings", at, "ok", { round });
const stagnant: RouterResults["stagnation"] = {
  verdict: "stagnant",
  reason: "2 rounds without a new finding",
  rounds: [],
};

describe("stop reasons", () => {
  const cases: Array<[string, Partial<RouterState>, Partial<RouterResults>, string]> = [
    [
      "the target is reached",
      {},
      { reading: { ...scored(90), runId: "r", atMs: min(0) } },
      "stop target",
    ],
    [
      "one point under the target goes on",
      {},
      { reading: { ...scored(89), runId: "r", atMs: min(0) } },
      "dispatch triager [] r0 #1",
    ],
    [
      "the last round is spent",
      { fixRounds: 1, round: 2, runs: [filed(2, 1)] },
      { reading: { ...scored(80), runId: "r", atMs: min(5) } },
      "stop budget",
    ],
    [
      "the run is past its rounds on other pages, and this one spent a single one",
      { round: 9, runs: [filed(9, 1)] },
      { reading: { ...scored(80), runId: "r", atMs: min(5) } },
      "dispatch triager [] r10 #1",
    ],
    [
      "a round is left",
      { round: 1, runs: [filed(1, 1)] },
      { reading: { ...scored(80), runId: "r", atMs: min(5) } },
      "dispatch triager [] r2 #1",
    ],
    [
      "the last round is spent and the owner decides",
      { delegated: false, fixRounds: 1, round: 2, runs: [filed(2, 1)] },
      { reading: { ...scored(80), runId: "r", atMs: min(5) } },
      "park page /: budget.fixRounds 1",
    ],
    [
      "…once asked, it stops",
      {
        delegated: false,
        fixRounds: 1,
        round: 2,
        runs: [filed(2, 1)],
        questions: [parked("page /: budget.fixRounds 1")],
      },
      { reading: { ...scored(80), runId: "r", atMs: min(5) } },
      "stop budget",
    ],
    [
      "the tokens are spent: only the owner raises them",
      { tokenLimit: 100 },
      { tokensUsed: 100 },
      "park budget.tokens 100",
    ],
    [
      "…once asked, it stops",
      { tokenLimit: 100, questions: [parked("budget.tokens 100")] },
      { tokensUsed: 100 },
      "stop budget",
    ],
    [
      "…but the work in flight finishes",
      { tokenLimit: 100, runs: [run("f", "fixer", 59)] },
      { tokensUsed: 100 },
      "wait agents [f]",
    ],
    [
      "tokens that were not measured are not spent",
      { tokenLimit: 100 },
      { tokensUsed: null },
      "dispatch triager [] r0 #1",
    ],
    ["the loop is stagnant", {}, { stagnation: stagnant }, "stop stagnant"],
    [
      "stagnant, and the owner said go on",
      { delegated: false, questions: [answered("page /: stagnant at round 0", "retry", 2)] },
      { stagnation: stagnant },
      "dispatch triager [] r0 #1",
    ],
    [
      "two measurements measured nothing",
      { runs: [run("m1", "measure", 1, "inconclusive"), run("m2", "measure", 3, "failed")] },
      { reading: null },
      "park page /: measurement",
    ],
    [
      "…once asked, it stops",
      {
        runs: [run("m1", "measure", 1, "inconclusive"), run("m2", "measure", 3, "failed")],
        questions: [parked("page /: measurement")],
      },
      { reading: null },
      "stop nothing-measured",
    ],
    [
      "…and a retry starts the count again",
      {
        runs: [run("m1", "measure", 1, "inconclusive"), run("m2", "measure", 3, "failed")],
        questions: [answered("page /: measurement", "retry", 9)],
      },
      { reading: null },
      "run measure [] #1",
    ],
    [
      "the owner skipped the page",
      {
        plan: { ...plan(), pages: plan().pages.map((p) => ({ ...p, status: "skipped" as const })) },
      },
      {},
      "stop owner",
    ],
  ];
  it("covers every reason", () => {
    expect(cases).toHaveLength(17);
    const whys = cases.flatMap(([, , , e]) => (e.startsWith("stop") ? [e.slice(5)] : []));
    expect([...new Set(whys)].sort()).toEqual([
      "budget",
      "nothing-measured",
      "owner",
      "stagnant",
      "target",
    ]);
  });
  it.each(cases)("%s", (_, s, r, expected) => {
    expect(line(route(base(s), measured(r)))).toBe(expected);
  });
});

describe("what must hold", () => {
  const go = (s: Partial<RouterState>, r: Partial<RouterResults> = {}) =>
    route(base(s), measured(r));

  it("never reads a measurement that measured nothing as the target reached", () => {
    expect(line(go({ target: 0 }, { reading: { ...scored(null), runId: "r", atMs: min(5) } }))).toBe(
      "run measure [] #2",
    );
    expect(line(go({ target: 0 }, { reading: null }))).toBe("run measure [] #1");
  });

  it("does not judge a page by a score older than the last merge, another page's included", () => {
    const other = card("X", { page: "/p", component: "Buy", status: "done", mergedAtMs: min(10) });
    expect(line(go({ cards: [other] }, { reading: { ...scored(99), runId: "r", atMs: min(5) } }))).toBe(
      "run measure [] #1",
    );
    expect(
      line(go({ cards: [other] }, { reading: { ...scored(99), runId: "r", atMs: min(11) } })),
    ).toBe("stop target");
  });

  it("retries a failed, lost or silent dispatch once, then parks the card and goes on with the rest", () => {
    const one = [run("f1", "fixer", 1, "lost", { cards: ["C"] })];
    const again = go({ cards: [card("C")], runs: one });
    expect(line(again)).toBe("dispatch fixer [C] r0 #2");
    expect(again).toMatchObject({ refs: ["card:C", "dispatch:f1"] });
    const two = [...one, run("f2", "fixer", 3, "unreported", { cards: ["C"] })];
    expect(line(go({ cards: [card("C")], runs: two }))).toBe("park card C");
    const next = go({
      cards: [card("C"), card("H", { component: "Hero" })],
      runs: two,
      questions: [parked("card C")],
    });
    expect(line(next)).toBe("dispatch fixer [H] r0 #1");
    expect(next.deferred).toEqual([
      { kind: "card", id: "C", reason: "waiting for the answer to q-router-1" },
    ]);
    expect(
      line(go({ cards: [card("C")], runs: two, questions: [answered("card C", "retry", 9)] })),
    ).toBe("dispatch fixer [C] r0 #1");
  });

  it("takes a dispatch nobody stopped for lost only past the stale bound", () => {
    const s = { cards: [card("C")], runs: [run("f1", "fixer", 0, undefined, { cards: ["C"] })] };
    expect(line(go({ ...s, now: min(179) }))).toBe("wait agents [f1]");
    expect(line(go({ ...s, now: min(181) }))).toBe("dispatch fixer [C] r0 #2");
  });

  it("retries triage once, then asks and waits", () => {
    const failed = [run("t1", "triager", 1, "failed"), run("t2", "triager", 3, "failed")];
    expect(line(go({ runs: failed.slice(0, 1) }))).toBe("dispatch triager [] r0 #2");
    expect(line(go({ runs: failed }))).toBe("park page /: triage of round 0");
    expect(line(go({ runs: failed, questions: [parked("page /: triage of round 0")] }))).toBe(
      "wait answer [q-router-1]",
    );
  });

  it("never dispatches an accepted finding, however it was accepted", () => {
    const cases: Array<Partial<RouterState>> = [
      { cards: [card("F", { component: "Footer" })] }, // the plan row is as-is
      { cards: [card("C")], decisions: [{ surface: "shelf", decision: "as-is" }] },
      { cards: [card("C")], questions: [answered("card C", "as-is", 2)] },
      // A PR that is still open does not bring it back.
      {
        cards: [card("C", { pr: "9", status: "in_review" })],
        decisions: [{ surface: "C", decision: "as-is: within budget" }],
      },
    ];
    expect(cases).toHaveLength(4);
    for (const s of cases) {
      const d = go(s);
      expect(line(d)).toBe("dispatch triager [] r0 #1");
      expect(d.deferred).toHaveLength(1);
    }
    // Another page's decision, and a coverage waiver, accept nothing here.
    expect(
      line(
        go({
          cards: [card("C")],
          decisions: [
            { surface: "Shelf", decision: "as-is", page: "/p" },
            { surface: "C", decision: "waive" },
          ],
        }),
      ),
    ).toBe("dispatch fixer [C] r0 #1");
  });

  it("does not rework an accepted card because its PR also carries another", () => {
    const cards = [card("C", { pr: "9" }), card("D", { pr: "9" })];
    const runs = [
      run("f", "fixer", 1, "ok", { cards: ["C", "D"] }),
      run("b", "build", 3, "changes", { cards: ["C", "D"] }),
    ];
    expect(line(go({ cards, runs, questions: [answered("card D", "as-is", 4)] }))).toBe(
      "dispatch fixer [C] r0 #1",
    );
  });

  it("never runs two writers on one component, one file or one page-level target", () => {
    const busy = [run("f1", "fixer", 59, undefined, { cards: ["Z"], page: "/p" })];
    const z = card("Z", { page: "/p", component: "shelf" });
    expect(line(go({ cards: [z, card("C")], runs: busy }))).toBe("wait agents [f1]");
    const sameFile = {
      ...plan(),
      components: [
        comp("Hero", { file: "src/All.tsx" }),
        comp("Shelf"),
        comp("Footer"),
        comp("Buy", { file: "src/All.tsx" }),
      ],
    };
    const buy = card("Z", { page: "/p", component: "Buy" });
    expect(
      line(go({ plan: sameFile, cards: [buy, card("H", { component: "Hero" })], runs: busy })),
    ).toBe("wait agents [f1]");
    // Different component and file: they may run together.
    expect(line(go({ cards: [buy, card("H", { component: "Hero" })], runs: busy }))).toBe(
      "dispatch fixer [H] r0 #1",
    );
    // A writer that names no target could be anywhere.
    expect(
      line(go({ cards: [card("C")], runs: [run("f1", "porter", 59, undefined, { page: "/p" })] })),
    ).toBe("wait agents [f1]");
  });

  it("admits a second agent only with room, and the first without asking", () => {
    const full = decideCapacity({ ...roomy, availableGB: 1 });
    const blind = decideCapacity({ ...roomy, load1: null });
    const cards = [card("C"), card("H", { component: "Hero" })];
    const runs = [run("f1", "fixer", 59, undefined, { cards: ["C"] })];
    expect(line(go({ cards }, { capacity: full }))).toBe("dispatch fixer [C] r0 #1");
    expect(line(go({ cards, runs }))).toBe("dispatch fixer [H] r0 #1");
    expect(line(go({ cards, runs }, { capacity: full }))).toBe("wait capacity [f1]");
    expect(line(go({ cards, runs }, { capacity: blind }))).toBe("wait capacity [f1]");
    expect(line(go({ cards, runs, maxParallel: 1 }))).toBe("wait capacity [f1]");
    // Another computer with room takes it, past the hub's own ceiling too; a full or unread one changes nothing.
    const pc = (free: number, placed = { hub: 1, joined: 0 }) => ({
      elsewhere: () => ({ ceiling: 2, free, placed }),
    });
    const next = line(go({ cards, runs }, {}));
    expect(next).toMatch(/^dispatch/);
    expect(line(go({ cards, runs }, { capacity: full, ...pc(1) }))).toBe(next);
    expect(line(go({ cards, runs, maxParallel: 1 }, pc(1)))).toBe(next);
    expect(line(go({ cards, runs }, { capacity: full, ...pc(0) }))).toBe("wait capacity [f1]");
    expect(line(go({ cards, runs }, { capacity: blind, ...pc(0) }))).toBe("wait capacity [f1]");
    // `f1` has no computer yet: the one place is its.
    const coming = pc(1, { hub: 0, joined: 0 });
    expect(line(go({ cards, runs }, { capacity: full, ...coming }))).toBe("wait capacity [f1]");
  });

  it("caps a round at 5 cards, names the rest, and gives them the next round even at target", () => {
    const cards = ["1", "2", "3", "4", "5", "6"].map((n) =>
      card(`K${n}`, { component: `Part${n}`, status: "done", mergedAtMs: min(3) }),
    );
    cards[5] = card("K6", { component: "Part6" });
    const runs = [
      filed(0, 0),
      ...cards
        .slice(0, 5)
        .map((c, i) => run(`f${i}`, "fixer", 1, "ok", { cards: [c.id as string] })),
    ];
    const d = go({ cards, runs }, { reading: { ...scored(95), runId: "r", atMs: min(5) } });
    expect(line(d)).toBe("dispatch triager [] r1 #1");
    expect(d.deferred.map((x) => x.id)).toEqual(["K6"]);
    expect(
      line(go({ cards, runs, round: 1 }, { reading: { ...scored(95), runId: "r", atMs: min(5) } })),
    ).toBe("dispatch fixer [K6] r1 #1");
  });

  it("escalates a card a gate sent back twice", () => {
    const cards = [card("C", { pr: "9" })];
    const runs = [
      run("f1", "fixer", 1, "ok", { cards: ["C"] }),
      run("b1", "build", 3, "changes", { cards: ["C"] }),
      run("f2", "fixer", 5, "ok", { cards: ["C"] }),
      run("b2", "build", 7, "changes", { cards: ["C"] }),
    ];
    expect(line(go({ cards, runs: runs.slice(0, 2) }))).toBe("dispatch fixer [C] r0 #1");
    expect(line(go({ cards, runs }))).toBe("park card C");
  });

  describe("a gate that refuses again", () => {
    const cards = [card("C", { pr: "9" })];
    /** One round per refusal: the fixer writes, the build passes, the reviewer refuses with these findings. */
    const rounds = (...said: Array<string[] | undefined>) =>
      said.flatMap((findings, i) => [
        run(`f${i}`, "fixer", i * 10 + 1, "ok", { cards: ["C"] }),
        run(`b${i}`, "build", i * 10 + 3, "ok", { cards: ["C"] }),
        run(`r${i}`, "reviewer", i * 10 + 5, "changes", {
          cards: ["C"],
          ...(findings ? { findings } : {}),
        }),
      ]);
    const csrf = "src/server/account.ts|csrf";

    it("escalates a second refusal for the same finding, however it was reworded", () => {
      // The keys are what the parser made of `{file, rule}` or `{id}`: the words around them are not compared.
      const same: Array<[string[], string[]]> = [
        [[csrf], [csrf]],
        [["id:SEC-1"], ["id:SEC-1"]],
        [[csrf, "src/a.ts|xss"], [csrf]],
        [[csrf], ["src/b.ts|cache", csrf]],
      ];
      expect(same).toHaveLength(4);
      for (const [a, b] of same) {
        expect(line(go({ cards, runs: rounds(a) }))).toBe("dispatch fixer [C] r0 #1");
        const d = go({ cards, runs: rounds(a, b) });
        expect(line(d)).toBe("park card C");
        expect(d.do === "park" && d.question.question).toContain(
          "reviewer asked for changes 2 times",
        );
      }
    });

    it("reads a refusal in free text, now or before, as the same finding", () => {
      const free: Array<Array<string[] | undefined>> = [
        [undefined, undefined],
        [[csrf], undefined],
        [undefined, [csrf]],
        [[csrf], []],
      ];
      expect(free).toHaveLength(4);
      for (const said of free)
        expect(line(go({ cards, runs: rounds(...said) }))).toBe("park card C");
    });

    it("gives the fixer another round when every finding is new", () => {
      const d = go({ cards, runs: rounds([csrf], ["src/server/order.ts|idor"]) });
      expect(line(d)).toBe("dispatch fixer [C] r0 #1");
      expect(d.facts).toMatchObject({ step: "reviewer", cycles: 2 });
      // A third with new findings too, but one that brings back the first is a repeat.
      expect(line(go({ cards, runs: rounds([csrf], ["x|a"], ["y|b"]) }))).toBe(
        "dispatch fixer [C] r0 #1",
      );
      expect(line(go({ cards, runs: rounds([csrf], ["x|a"], [csrf]) }))).toBe("park card C");
    });

    it("ends at four refusals by one gate, each with new findings", () => {
      const runs = rounds(["a|1"], ["b|2"], ["c|3"], ["d|4"]);
      expect(line(go({ cards, runs: runs.slice(0, -3) }))).toBe("dispatch fixer [C] r0 #1");
      const d = go({ cards, runs });
      expect(line(d)).toBe("park card C");
      expect(d.do === "park" && d.question.question).toContain("4 times, each for a new finding");
      expect(d.facts).toMatchObject({ step: "reviewer", cycles: 4, cap: 4 });
    });
  });

  describe("a writer that left the refused commit as it was", () => {
    const on = { cards: ["C"] };
    const cards = [card("C", { pr: "9" })];
    const refused = [
      run("f1", "fixer", 1, "ok", on),
      run("b1", "build", 3, "ok", on),
      run("r1", "reviewer", 5, "changes", { ...on, why: "the order is wrong" }),
    ];
    const stood = { ...on, stood: true, why: "the order is production's" };

    it("is not judged again: a person is asked once, with both reasons", () => {
      const runs = [...refused, run("f2", "fixer", 7, "ok", stood)];
      const d = go({ cards, runs });
      expect(line(d)).toBe("park card C");
      const said = d.do === "park" ? d.question.question : "";
      expect(said).toContain("the order is wrong");
      expect(said).toContain("the order is production's");
      expect(d.facts).toMatchObject({ step: "reviewer", verdict: "r1", stood: "f2" });
      // Open, it is not asked again; "retry" has the commit judged from the start.
      expect(go({ cards, runs, questions: [parked("card C")] as never }).do).not.toBe("park");
      const again = [answered("card C", "retry", 9)] as never;
      expect(line(go({ cards, runs, questions: again }))).toBe("run build [C] #1");
    });

    it("a commit that moved is judged again (false positive)", () => {
      const runs = [...refused, run("f2", "fixer", 7, "ok", on)];
      expect(line(go({ cards, runs }))).toBe("run build [C] #1");
    });

    it("one that ended with no word changed nothing either: sent once more, then a person", () => {
      const silent = (id: string, at: number) => run(id, "fixer", at, "unreported", { ...on, stood: true });
      expect(line(go({ cards, runs: [...refused, silent("f2", 7)] }))).toBe("dispatch fixer [C] r0 #2");
      const two = [...refused, silent("f2", 7), silent("f3", 9)];
      expect(line(go({ cards, runs: two }))).toBe("park card C");
    });

    it("a conflict its writer left as it was is a person's too", () => {
      const light = [card("C", { pr: "9", route: steps("fixer", "build", "merge") })];
      const runs = [
        ...refused.slice(0, 2),
        run("rc", "route-check", 5, "ok", on),
        run("m1", "merge", 7, "changes", { ...on, why: "it conflicts" }),
      ];
      expect(line(go({ cards: light, runs }))).toBe("dispatch fixer [C] r0 #1");
      expect(line(go({ cards: light, runs: [...runs, run("f2", "fixer", 9, "ok", stood)] }))).toBe(
        "park card C",
      );
    });
  });

  it("a retry of one card of a PR starts the count again for the runs its cards share", () => {
    const both = { cards: ["a", "b"] };
    const cards = [card("a", { pr: "7" }), card("b", { pr: "7" })];
    const runs = [
      run("f1", "fixer", 1, "ok", both),
      run("b1", "build", 3, "ok", both),
      run("r1", "reviewer", 5, "changes", both),
      run("f2", "fixer", 7, "ok", both),
      run("b2", "build", 9, "ok", both),
      run("r2", "reviewer", 11, "changes", both),
    ];
    const retry = answered("card a", "retry", 20);
    expect(line(go({ cards, runs }))).toBe("park card a");
    for (const b of [answered("card b", "defer", 21), parked("card b")])
      expect(line(go({ cards, runs, questions: [retry, b] }))).toBe("run build [a] #1");
    const questions = [retry, answered("card b", "defer", 21)];
    // An approval on record is older than the rework, and the retry does not bring it back.
    const recorded = cards.map((c) => ({ ...c, recorded: ["build", "reviewer", "qa"] }));
    expect(line(go({ cards: recorded, runs, questions }))).toBe("run build [a] #1");
    // The new count is a count: two more refusals and it is asked again.
    const again = [
      run("b3", "build", 22, "changes", { cards: ["a"] }),
      run("f3", "fixer", 24, "ok", { cards: ["a"] }),
      run("b4", "build", 26, "changes", { cards: ["a"] }),
    ];
    expect(line(go({ cards, runs: [...runs, ...again], questions }))).toBe("park card a");
    // What was running when the person answered is still running.
    const busy = [...runs, run("q1", "qa", 19, undefined, both)];
    expect(line(go({ cards, runs: busy, questions }))).toBe("wait agents [q1]");
  });

  it("waits for work on its card that another page's loop started, until that run is dead", () => {
    const shows = (...components: string[]) => ({
      ...plan(),
      pages: plan().pages.map((p) => ({ ...p, components })),
    });
    const S = card("S", { page: undefined });
    const X = card("X", { page: "/p", component: "Buy" });
    const situations: Array<[string, Partial<RouterState>, Partial<RouterResults>, string]> = [
      ["below target", {}, {}, "dispatch triager [] r0 #1"],
      [
        "rounds spent",
        { fixRounds: 1, round: 2, runs: [filed(2, 1)] },
        { reading: { ...scored(80), runId: "r", atMs: min(5) } },
        "stop budget",
      ],
      ["old reading", { runs: [filed(0, 1)] }, {}, "run measure [] #1"],
      ["tokens spent", { tokenLimit: 1 }, { tokensUsed: 1 }, "park budget.tokens 1"],
    ];
    const works: Array<[string, RouterCard[], string]> = [
      ["fixer", [S], "S"],
      ["reviewer", [{ ...S, pr: "7" }], "S"],
      // The run names only the other card of the PR, and that one is not on this page.
      [
        "reviewer",
        [
          { ...S, pr: "7" },
          { ...X, pr: "7" },
        ],
        "X",
      ],
    ];
    expect([situations.length, works.length]).toEqual([4, 3]);
    for (const [name, s, r, without] of situations) {
      expect([name, line(go({ ...s, plan: shows("Shelf") }, r))]).toEqual([name, without]);
      for (const [step, cards, id] of works) {
        const at = (now: number, outcome?: RouterRun["outcome"]) => {
          const x = run("x1", step, 59, outcome, { cards: [id], page: "/p" });
          const runs = [...(s.runs ?? []), x];
          return line(go({ ...s, plan: shows("Shelf"), cards, runs, now: min(now) }, r));
        };
        expect([name, step, id, at(60)]).toEqual([name, step, id, "wait agents [x1]"]);
        // Dead by the log, or past the stale bound: it holds nothing any more.
        expect(at(61, "lost")).not.toMatch(/^wait/);
        expect(at(240)).not.toMatch(/^wait/);
      }
    }
    const from = (id: string) => [run("x1", "fixer", 59, undefined, { cards: [id], page: "/p" })];
    // The page's other cards still start.
    const H = card("H", { component: "Hero" });
    expect(line(go({ plan: shows("Shelf", "Hero"), cards: [S, H], runs: from("S") }))).toBe(
      "dispatch fixer [H] r0 #1",
    );
    // Work on a card of the other page alone holds nothing here.
    expect(line(go({ plan: shows("Shelf"), cards: [X], runs: from("X") }))).toBe(
      "dispatch triager [] r0 #1",
    );
  });

  it("sends an inconclusive deterministic check to qa, and never merges on it", () => {
    const cards = [card("A", { route: LIGHT, pr: "9" })];
    const runs = [
      run("f", "fixer", 1, "ok", { cards: ["A"] }),
      run("g", "gate", 3, "ok", { cards: ["A"] }),
      run("d", "deterministic", 5, "inconclusive", { cards: ["A"] }),
    ];
    expect(line(go({ cards, runs }))).toBe("dispatch qa [A] r0 #1");
  });

  it("runs what the hub's merge will ask for and a light route leaves out", () => {
    const cards = [card("A", { route: LIGHT, pr: "9" })];
    const did = (step: string, at: number) => run(step, step, at, "ok", { cards: ["A"] });
    const runs = [did("fixer", 1), did("gate", 3), did("deterministic", 5)];
    expect(line(go({ cards, runs }))).toBe("run route-check [A] #1");
    const mergeFloor = [["reviewer"], ["qa", "deterministic"], ["build"]];
    expect(line(go({ cards, runs, mergeFloor }))).toBe("run build [A] #1");
    runs.push(did("build", 7));
    expect(line(go({ cards, runs, mergeFloor }))).toBe("dispatch reviewer [A] r0 #1");
    runs.push(did("reviewer", 9));
    expect(line(go({ cards, runs, mergeFloor }))).toBe("run route-check [A] #1");
  });

  it("trusts state.gates for one change, and not after a rework", () => {
    const cards = [card("C", { pr: "9", recorded: ["build", "reviewer", "qa"] })];
    const f1 = run("f1", "fixer", 1, "ok", { cards: ["C"] });
    expect(line(go({ cards, runs: [f1] }))).toBe("run route-check [C] #1");
    expect(line(go({ cards, runs: [f1, run("f2", "fixer", 5, "ok", { cards: ["C"] })] }))).toBe(
      "run build [C] #1",
    );
  });

  it("dispatches nothing to an agent whose capability is off, and says which", () => {
    const capabilities = resolveCapabilities(OFF.path);
    if (capabilities.state === "invalid") throw new Error("fixture");
    capabilities.capabilities.perf = { enabled: false, source: "file", reason: "not this phase" };
    const d = go({
      capabilities,
      cards: [
        card("P", {
          kind: "perf",
          route: steps("perf-optimizer", "benchmark", "reviewer", "merge"),
        }),
      ],
    });
    expect(line(d)).toBe("dispatch triager [] r0 #1");
    expect(d.deferred).toEqual([
      { kind: "card", id: "P", reason: "perf-optimizer is off: capability perf (not this phase)" },
    ]);
  });

  it("names a card no page owns, and leaves another page's to that page", () => {
    const d = go({
      cards: [card("L", { page: undefined, component: "Nowhere" }), card("X", { page: "/p" })],
    });
    expect(d.deferred.map((x) => x.id)).toEqual(["L"]);
  });

  it("refuses to start outside its contract", () => {
    const cases: Array<[Partial<RouterState>, string]> = [
      [{ confirmed: false }, "run contract"],
      [{ stackPrs: true }, "stack mode"],
      [{ fixMode: "board" }, "fix mode"],
      [{ target: null }, "score target"],
      [{ fixRounds: null }, "round budget"],
      [{ routes: { state: "invalid", reason: "x", file: "routes.json" } }, "routes.json"],
      [
        { capabilities: { state: "invalid", reason: "x", file: "capabilities.json" } },
        "capabilities.json",
      ],
      [
        {
          routes: { state: "valid", scope: { allow: ["/blog/**"], deny: [] }, file: "routes.json" },
        },
        "route scope",
      ],
    ];
    expect(cases).toHaveLength(8);
    for (const [s, what] of cases) {
      expect(line(go(s))).toBe(`park page /: ${what}`);
      expect(line(go({ ...s, questions: [parked(`page /: ${what}`)] }))).toBe(
        "wait answer [q-router-1]",
      );
    }
  });

  it("never takes its own running agent for a ghost, however long the laptop slept; a dead loop's it does", () => {
    const fixer = (own?: boolean) =>
      run("f-1", "fixer", 0, undefined, { cards: ["C"], ...(own ? { own } : {}) });
    const slept = min(0) + 10 * 3600_000;
    const s = (own?: boolean) => ({ now: slept, cards: [card("C")], runs: [fixer(own)] });
    expect(line(go(s(true)))).toMatch(/^wait /);
    expect(line(go(s()))).toBe("dispatch fixer [C] r0 #2");
  });

  it("waits for another worker's live lease, not for its own or an expired one", () => {
    const p = plan();
    claimRow(p, "/", "worker-2", min(59));
    expect(line(go({ plan: p }))).toBe("wait lease [worker-2]");
    expect(line(go({ plan: p, worker: "worker-2" }))).toBe("dispatch triager [] r0 #1");
    expect(line(go({ plan: p, now: min(62) }))).toBe("dispatch triager [] r0 #1");
  });
});

describe("a step a person does for the hub", () => {
  const pr = { status: "in_review" as const, pr: "9" };
  const go = (s: Partial<RouterState>) => route(base(s), measured());
  const asked = { ...parked("page /: merge of PR 9 (C)"), step: "merge", cards: ["C"], page: "/" };

  it("holds its card and the page's measurement until the answer, and no other card", () => {
    expect(line(go({ cards: [card("C", pr)], questions: [asked] }))).toBe(
      "wait answer [q-router-1]",
    );
    expect(
      line(go({ cards: [card("C", pr), card("D", { component: "Hero" })], questions: [asked] })),
    ).toBe("dispatch fixer [D] r0 #1");
    // Merged on GitHub before anybody answered: there is nothing left to wait for.
    const merged = card("C", { ...pr, status: "done", mergedAtMs: min(50) });
    expect(line(go({ cards: [merged], questions: [asked] }))).toBe("run measure [] #1");
  });
});

describe("a page worked beside this one", () => {
  const go = (s: Partial<RouterState>, r: Partial<RouterResults> = {}) =>
    line(route(base(s), measured(r)));
  const there = (id: string, step: string, extra: Partial<RouterRun> = {}) =>
    run(id, step, 58, undefined, { page: "/p", own: true, ...extra });
  const ready = card("C-1", { pr: "7", status: "in_review" });
  const passed = ["fixer", "build", "reviewer", "qa", "route-check"].map((x, i) =>
    run(`c${i}`, x, 10 + i * 2, "ok", { cards: ["C-1"] }),
  );

  it("is not merged under while its candidate is read, and is not read while this one merges", () => {
    const cards = [ready];
    expect(go({ cards, runs: passed })).toBe("run merge [C-1] #1");
    for (const step of ["measure", "triager", "card-reviewer", "qa", "merge"])
      expect(go({ cards, runs: [...passed, there("x", step)] })).toBe("wait agents [x]");
    // One a killed hub left open is nobody's: it would hold every merge for hours.
    const ghost = there("x", "measure", { own: undefined });
    expect(go({ cards, runs: [...passed, ghost] })).toBe("run merge [C-1] #1");
    // QA of a card's PR reads that PR's preview, not the candidate.
    const qa = there("x", "qa", { cards: ["C-9"] });
    expect(go({ cards, runs: [...passed, qa] })).toBe("run merge [C-1] #1");

    const stale = { reading: null };
    expect(go({}, stale)).toBe("run measure [] #1");
    expect(go({ runs: [there("x", "measure")] }, stale)).toBe("wait agents [x]");
    expect(go({ runs: [there("x", "merge")] }, stale)).toBe("wait agents [x]");
    expect(go({ runs: [there("x", "merge")] })).toBe("wait agents [x]");
    expect(go({ runs: [there("x", "fixer", { cards: ["C-9"] })] }, stale)).toBe(
      "run measure [] #1",
    );
  });

  it("drives a card both pages carry once: its run there is this page's too", () => {
    const both = card("C-1", { page: "home" });
    const p = plan();
    Object.assign(p.pages[1] as object, { kind: "home" });
    const runs = [there("x", "fixer", { cards: ["C-1"] })];
    for (const page of ["/", "/p"])
      expect(go({ page, plan: p, cards: [both], runs })).toBe("wait agents [x]");
  });

  it("the owner's task goes first and past the round's five cards; a sixth finding waits (false positive)", () => {
    const runs = ["1", "2", "3", "4", "5"].map((n) =>
      run(`f${n}`, "fixer", 1, "ok", { page: "/", cards: [`K${n}`] }),
    );
    const found = card("C-1");
    expect(go({ cards: [found], runs })).not.toContain("dispatch fixer");
    const asked = card("t-1", { from: "owner", severity: "high" });
    expect(go({ cards: [found, asked], runs })).toBe("dispatch fixer [t-1] r0 #1");
  });

  it("does not spend this page's five cards of the round, nor start its triage again by moving the round", () => {
    const runs = ["1", "2", "3", "4", "5"].map((n) =>
      run(`f${n}`, "fixer", 1, "ok", { page: "/p", cards: [`K${n}`] }),
    );
    expect(go({ cards: [card("C-1")], runs })).toBe("dispatch fixer [C-1] r0 #1");

    const triaged = [run("t", "triager", 5, "ok")];
    expect(go({ runs: triaged })).toBe("dispatch card-reviewer [] r0 #1");
    expect(go({ runs: triaged, round: 1 })).toBe("dispatch card-reviewer [] r0 #1");
  });
});

describe("a component another page is already fixing", () => {
  const mine = card("C-1");
  const other = (extra: Partial<RouterCard> = {}) =>
    card("C-2", { page: "/p", pr: "8", status: "in_review", ...extra });
  const next = (extra: Partial<RouterCard> = {}, state: Partial<RouterState> = {}) =>
    route(base({ cards: [mine, other(extra)], ...state }), measured());

  it("waits for that fix, and says whose it is", () => {
    expect(next()).toMatchObject({
      ...{ do: "wait", for: "agents", on: ["pr:8"] },
      reason: "Shelf is being fixed by card C-2 of /p",
    });
  });

  it("goes on with its other cards meanwhile", () => {
    const d = next({}, { cards: [mine, other(), card("C-3", { component: "Hero" })] });
    expect(d).toMatchObject({ do: "dispatch", agent: "fixer", cards: ["C-3"] });
  });

  it("does not wait for one that merged, has not started, waits for a person, or is another component", () => {
    const go = { do: "dispatch", agent: "fixer", cards: ["C-1"] };
    expect(next({ status: "done", mergedAtMs: min(2) })).toMatchObject(go);
    expect(next({ pr: undefined, status: "todo" })).toMatchObject(go);
    expect(next({}, { questions: [parked("card C-2")] as never })).toMatchObject(go);
    expect(next({ component: "Hero" })).toMatchObject(go);
  });
});

describe("a card whose writer found nothing to fix", () => {
  const on = { cards: ["C-1"] };
  const claim = run("f1", "fixer", 1, "ok", { ...on, noChange: true });
  const next = (runs: RouterRun[], extra: Partial<RouterCard> = {}) =>
    route(base({ cards: [card("C-1", { status: "todo", ...extra })], runs }), measured());

  it("goes to QA, and to nothing else of its route: there is no diff to build or review", () => {
    expect(next([claim])).toMatchObject({
      ...{ do: "dispatch", agent: "qa", cards: ["C-1"] },
      facts: { noChange: "f1" },
    });
  });

  it("is closed only after QA did not find the defect either", () => {
    expect(next([claim, run("q1", "qa", 3, "ok", on)])).toMatchObject({
      ...{ do: "run", step: "not-reproduced", cards: ["C-1"] },
    });
  });

  it("goes back to its writer with what QA saw, and a second refusal is a person's", () => {
    const no = run("q1", "qa", 3, "changes", on);
    expect(next([claim, no])).toMatchObject({
      ...{ do: "dispatch", agent: "fixer", refs: expect.arrayContaining(["dispatch:q1"]) },
    });
    const again = run("f2", "fixer", 5, "ok", { ...on, noChange: true });
    expect(next([claim, no, again])).toMatchObject({ do: "dispatch", agent: "qa" });
    expect(next([claim, no, again, run("q2", "qa", 7, "changes", on)])).toMatchObject({
      do: "park",
    });
  });

  it("a QA that judged nothing closes nothing", () => {
    expect(next([claim, run("q1", "qa", 3, "inconclusive", on)])).toMatchObject({
      ...{ do: "dispatch", agent: "qa", attempt: 2 },
    });
  });

  it("opened again after it was closed, it starts over", () => {
    const closed = [claim, run("q1", "qa", 3, "ok", on), run("n1", "not-reproduced", 5, "ok", on)];
    expect(next(closed)).toMatchObject({ do: "dispatch", agent: "fixer", attempt: 1 });
  });

  it("a writer that ended well with no PR and did not say so is still a failed attempt", () => {
    const silent = [run("f1", "fixer", 1, "ok", on), run("f2", "fixer", 3, "ok", on)];
    expect(next(silent)).toMatchObject({ do: "park" });
  });
});

describe("a page whose open cards all wait for a person", () => {
  const go = (s: Partial<RouterState>, r: Partial<RouterResults> = {}) =>
    route(base(s), measured({ reading: { ...scored(71), runId: "r", atMs: min(1) }, ...r }));
  const stuck = { cards: [card("C"), card("D")], runs: [filed(0, 2)] };
  const both = [parked("card C"), { ...parked("card D"), id: "q-router-2" }];

  it("is not measured or triaged again while nothing changed, and the wait names the questions", () => {
    const d = go({ ...stuck, questions: both });
    expect(line(d)).toBe("wait answer [q-router-1 q-router-2]");
    expect(d.reason).toContain("q-router-1, q-router-2");
  });

  it("stops short of the target, and says what was accepted, once every card is decided", () => {
    const answered = (q: (typeof both)[number], answer: string) => ({
      ...q,
      status: "answered",
      answer,
    });
    const [c, d] = both as [(typeof both)[number], (typeof both)[number]];
    const end = go({ ...stuck, questions: [answered(c, "as-is"), answered(d, "defer")] });
    expect(line(end)).toBe("stop owner");
    expect(end.reason).toContain("the target was not reached: the page is at visual 71 of 90");
    expect(end.reason).toContain('C (q-router-1 was answered "as-is")');
    expect(end.reason).toContain('D (q-router-2 was answered "defer")');
    // One is still open: that one is waited for.
    expect(line(go({ ...stuck, questions: [answered(c, "as-is"), d] }))).toBe(
      "wait answer [q-router-2]",
    );
    // One goes back to work.
    const retry = { ...answered(c, "retry"), ts: new Date(min(5)).toISOString() };
    expect(line(go({ ...stuck, questions: [retry, answered(d, "as-is")] }))).toBe(
      "dispatch fixer [C] r0 #1",
    );
    const settled = { ...stuck, questions: [answered(c, "as-is"), answered(d, "as-is")] };
    // The page changed, was never triaged, or had reached its target: it is looked at as always.
    const other = card("X", { page: "/p", component: "Buy", status: "done", mergedAtMs: min(10) });
    expect(line(go({ ...settled, cards: [...stuck.cards, other] }))).toBe("run measure [] #1");
    expect(line(go({ ...settled, runs: [] }))).toBe("dispatch triager [] r0 #1");
    expect(line(go(settled, { reading: { ...scored(95), runId: "r", atMs: min(5) } }))).toBe(
      "stop target",
    );
    // No card at all is not "everything was accepted".
    expect(line(go({ runs: stuck.runs }))).toBe("run measure [] #1");
  });

  it("decides by group: each at its own target, one not measured is measured again and then asked", () => {
    const at = (r: ReturnType<typeof scored>, extra = {}) => ({
      reading: { ...r, runId: "r", atMs: min(8), ...extra },
    });
    expect(line(go({}, at(scored(95))))).toBe("stop target");
    // The average is above the target, and seo is not at its own.
    const short = go({}, at(scored(100, 100, 92)));
    expect(line(short)).toBe("dispatch triager [] r0 #1");
    expect(short.reason).toContain("seo 92 of 100");
    expect(short.reason).not.toContain("visual");
    expect(short.facts.below).toEqual([{ group: "seo", score: 92, target: 100 }]);
    // Never a pass, and never a wait with no end.
    const hole = at(scored(100, 100, null));
    const again = go({}, hole);
    expect(line(again)).toBe("run measure [] #2");
    expect(again.reason).toContain("measured no seo");
    const tried = [run("m1", "measure", 2, "ok"), run("m2", "measure", 4, "ok")];
    expect(line(go({ runs: tried }, hole))).toBe("park page /: measurement");
    // With a defect of its own beside the hole, the defect is worked first.
    expect(line(go({}, at(scored(80, 100, null))))).toBe("dispatch triager [] r0 #1");
    // What only a flow judges is left to the closing verification, out loud.
    const left = go({}, at(scored(95), { left: ["purchase-journey-flow"] }));
    expect(line(left)).toBe("stop target");
    expect(left.reason).toContain("closing verification still has to judge purchase-journey-flow");
  });

  it("triages an unchanged page again only once when nothing was filed, then names what no card does", () => {
    const issue = (id: string, cards: string[] = []) => ({ id, group: "visual" as const, summary: `about ${id}`, cards });
    const at = (n: number, issues = [issue("nav")]) => ({
      reading: { ...scored(71), runId: "r", atMs: min(n), issues },
    });
    const once = { round: 0, runs: [filed(0, 2)] };
    const twice = { round: 1, runs: [filed(0, 2), filed(1, 6)] };
    expect(line(go(once, at(5)))).toBe("dispatch triager [] r1 #1");
    const ask = go(twice, at(5));
    expect(line(ask)).toBe("park page /: empty triage of round 1");
    expect(ask.do === "park" && ask.question.question).toContain("nav (about nav)");
    // An unread list is not an empty one, and neither is a reason to go round again.
    expect(line(go(twice))).toBe(line(ask));
    expect(
      line(go({ ...twice, questions: [parked("page /: empty triage of round 1")] }, at(5))),
    ).toBe("wait answer [q-router-1]");
    const retry = {
      ...twice,
      questions: [answered("page /: empty triage of round 1", "retry", 7)],
    };
    expect(line(go(retry, at(8)))).toBe("dispatch triager [] r2 #1");
    // The page changed since, or it is at its target: neither is an empty round.
    const moved = card("X", { page: "/p", component: "Buy", status: "done", mergedAtMs: min(10) });
    expect(line(go({ ...twice, cards: [moved] }, at(5)))).toBe("run measure [] #1");
    expect(line(go(twice, { reading: { ...scored(95), runId: "r", atMs: min(8) } }))).toBe(
      "stop target",
    );
    // What the triage left to the owner is the question, not "found nothing"; another round's is not.
    const leftToOwner = [
      { round: 1, reason: "the pop-up: port or leave?" },
      { round: 9, reason: "old" },
    ];
    const told = go({ ...twice, leftToOwner }, at(5));
    expect(told.do === "park" && told.question.cause).toMatchObject({ reason: "the pop-up: port or leave?" });
    const many = Array.from({ length: 9 }, (_, i) => ({ round: 1, reason: `choice ${i}` }));
    const long = go({ ...twice, leftToOwner: many }, at(5));
    expect(long.do === "park" && long.question.cause?.reason).toMatch(/choice 4; and more$/);
    // Production was recorded again since: measured against the new recording first, never triaged on the old one.
    expect(line(go({ ...twice, recordingReplacedAt: min(7) }, at(5)))).toBe("run measure [] #1");
    expect(line(go({ ...twice, recordingReplacedAt: min(7) }, at(8)))).toBe(
      "dispatch triager [] r2 #1",
    );
    expect(line(go({ ...twice, recordingReplacedAt: min(1) }, at(5)))).toBe(line(ask));
    // With an accepted card: it answers for the issue it names, and for no other.
    const cards = [card("C")];
    const questions = [answered("card C", "as-is", 3)];
    const named = go({ ...once, cards, questions }, at(5, [issue("nav", ["C"])]));
    expect(line(named)).toBe("stop owner");
    expect(named.reason).not.toContain("no open card names");
    const other = go({ ...once, cards, questions }, at(5));
    expect(line(other)).toBe("stop owner");
    expect(other.reason).toContain("no open card names: nav (about nav)");
    // Round 1 looked again and filed nothing for it.
    const later = [filed(0, 2), filed(1, 6), filed(2, 9)];
    expect(line(go({ ...twice, cards, questions, runs: later }, at(5)))).toBe(
      "park page /: empty triage of round 2",
    );
  });

  it("goes on when there is something new to learn or to do", () => {
    const again = (s: Partial<RouterState>, r: Partial<RouterResults> = {}) =>
      line(go({ ...stuck, questions: both, ...s }, r));
    // A merge since: another page's counts, it can be the shared component.
    const other = card("X", { page: "/p", component: "Buy", status: "done", mergedAtMs: min(10) });
    expect(again({ cards: [...stuck.cards, other] })).toBe("run measure [] #1");
    // Never triaged: what is wrong with the page may be on no card.
    expect(again({ runs: [] })).toBe("dispatch triager [] r0 #1");
    // One of them is not parked.
    expect(again({ questions: both.slice(1) })).toBe("dispatch fixer [C] r0 #1");
    // The page had reached its target already: the cards do not hold its stop back.
    expect(again({}, { reading: { ...scored(95), runId: "r", atMs: min(1) } })).toBe(
      "run measure [] #1",
    );
    expect(again({}, { reading: { ...scored(95), runId: "r", atMs: min(5) } })).toBe("stop target");
    // A card had no room in this round: the next one is how it gets some.
    const cards = ["1", "2", "3", "4", "5", "6"].map((n) =>
      card(`K${n}`, { component: `Part${n}` }),
    );
    const runs = [
      filed(0, 2),
      ...cards
        .slice(0, 5)
        .map((c) => run(`f${c.id}`, "fixer", 3, "ok", { cards: [c.id as string] })),
    ];
    const questions = cards
      .slice(0, 5)
      .map((c, i) => ({ ...parked(`card ${c.id}`), id: `q-${i}` }));
    expect(again({ cards, runs, questions })).toBe("run measure [] #1");
  });
});

describe("a triage answers for the measurement in hand", () => {
  const reading = { ...scored(71), runId: "r", atMs: min(5) };
  const go = (runs: RouterRun[], s: Partial<RouterState> = {}) =>
    route(base({ runs, ...s }), measured({ reading }));
  const ok = (step: string, at: number) => run(`${step}${at}`, step, at, "ok");

  it("one that ended before it is done again, in the same round, and is no failed attempt", () => {
    const d = go([ok("triager", 1), ok("card-reviewer", 3)]);
    expect(line(d)).toBe("dispatch triager [] r0 #1");
    expect(d.facts.startsOver).toBe(true);
    expect(d).toMatchObject({ refs: ["plan:/", "run:r"] });
  });

  it("each step of the chain comes after the one before it", () => {
    const old = [ok("triager", 1), ok("card-reviewer", 3)];
    expect(line(go([...old, ok("triager", 6)]))).toBe("dispatch card-reviewer [] r0 #1");
    expect(line(go([...old, ok("triager", 6), ok("card-reviewer", 8)]))).toBe(
      "run file-findings [] #1",
    );
  });

  it("false positive: a triage of this measurement is not paid for twice", () => {
    expect(line(go([ok("triager", 6)]))).toBe("dispatch card-reviewer [] r0 #1");
    // A page beside this one moved the run's round meanwhile.
    expect(line(go([ok("triager", 6)], { round: 4 }))).toBe("dispatch card-reviewer [] r0 #1");
  });

  it("the attempts that failed still count, and a second one does not start over", () => {
    const one = [ok("triager", 1), run("t6", "triager", 6, "failed")];
    const again = go(one);
    expect(line(again)).toBe("dispatch triager [] r0 #2");
    expect(again.facts.startsOver).toBeUndefined();
    expect(line(go([...one, run("t8", "triager", 8, "failed")]))).toBe(
      "park page /: triage of round 0",
    );
  });

  it("an issue only a merged card names is on no card; one an open card names is", () => {
    const issues = [
      { id: "i-merged", group: "visual" as const, summary: "a", cards: ["M"] },
      { id: "i-held", group: "visual" as const, summary: "b", cards: ["H"] },
    ];
    const cards = [
      card("M", { status: "done", mergedAtMs: min(4) }),
      card("H", { status: "deferred", reason: "later" }),
    ];
    const d = route(base({ cards }), measured({ reading: { ...reading, issues } }));
    expect(line(d)).toBe("dispatch triager [] r0 #1");
    expect((d.facts.issues as Array<{ id: string }>).map((i) => i.id)).toEqual(["i-merged"]);
  });
});

describe("loadRouterInput", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  beforeEach(() => {
    tmp = makeTmpDir("router-");
  });
  afterEach(() => tmp.cleanup());
  const put = (name: string, v: unknown) =>
    writeFileSync(join(tmp.path, name), typeof v === "string" ? v : JSON.stringify(v));
  const iso = (n: number) => new Date(min(n)).toISOString();
  const log = (events: unknown[]) =>
    put("events.jsonl", `${events.map((e) => JSON.stringify(e)).join("\n")}\n`);
  const load = () =>
    loadRouterInput(tmp.path, "/", {
      now: min(60),
      worker: "hub",
      output: join(tmp.path, "out"),
      capacity: decideCapacity(roomy),
    });
  const STATE = {
    phase: "fix",
    round: 1,
    autonomy: { mode: "autonomous", confirmedAt: iso(0), decisions: "delegated" },
    budget: { fixRounds: 4, tokens: 1000, maxParallel: 2 },
    parity: { target: 97 },
    decisions: [{ surface: "Hero", decision: "as-is" }],
    gates: { 9: { steps: { build: "passed" } } },
    queue: [
      {
        id: "C-1",
        title: "shelf order",
        status: "todo",
        severity: "high",
        page: "/",
        component: "Shelf",
        round: 1,
        route: LOGIC,
      },
    ],
  };

  it("a content card is a fixer's where the target has no CMS, and stays cms-writer's where it has one", () => {
    const content = steps("cms-writer", "deterministic", "merge");
    const next = (platform: string) => {
      put("migration-plan.json", plan());
      put("migration.json", {
        ...STATE,
        target: { platform },
        queue: [{ ...STATE.queue[0], route: content }],
      });
      log([{ ts: iso(1), type: "findings-filed", source: "triage", round: 1, created: 1 }]);
      const { state, results } = load();
      return route(state, results);
    };
    expect(next("faststore-deco-file")).toMatchObject({ do: "dispatch", agent: "fixer" });
    expect(next("faststore-v4")).toMatchObject({ do: "dispatch", agent: "cms-writer" });
  });

  it("gives each of two pages that file at once its own filing", () => {
    put("migration-plan.json", plan());
    put("migration.json", STATE);
    const filing = (page: string) => ({
      ...{ type: "findings-filed", source: "triage", round: 1, created: 1 },
      file: issuesFile(tmp.path, page, 1),
    });
    const step = (id: string, page: string) => ({ id, step: "file-findings", page, round: 1 });
    // `/p` files and ends inside the filing of `/`, which files after it.
    log([
      { ts: iso(1), type: "step-start", ...step("a", "/"), cards: [] },
      { ts: iso(2), type: "step-start", ...step("b", "/p"), cards: [] },
      { ts: iso(3), ...filing("/p") },
      { ts: iso(4), type: "step-stop", ...step("b", "/p"), outcome: "ok" },
      { ts: iso(5), ...filing("/") },
      { ts: iso(6), type: "step-stop", ...step("a", "/"), outcome: "ok" },
    ]);
    const runs = load().state.runs.filter((r) => r.step === "file-findings");
    expect(runs.map((r) => [r.id, r.outcome])).toEqual([
      ["a", "ok"],
      ["b", "ok"],
    ]);
  });

  it("reads the recorded state, and a gate's rejection is a verdict, not a dead dispatch", () => {
    put("migration-plan.json", plan());
    put("migration.json", STATE);
    put("queue-sync.json", { cards: { "C-1": { pr: "9", status: "in_review", prState: "open" } } });
    log([
      { ts: iso(1), type: "findings-filed", source: "triage", round: 1, created: 1 },
      {
        ts: iso(2),
        type: "agent-start",
        agent: "parity:fixer",
        id: "f1",
        card: "C-1",
        page: "/",
        round: 1,
      },
      { ts: iso(3), type: "agent-stop", agent: "parity:fixer", id: "f1", ok: true },
      {
        ts: iso(4),
        type: "agent-start",
        agent: "parity:reviewer",
        id: "r1",
        card: "C-1",
        page: "/",
        round: 1,
      },
      { ts: iso(5), type: "agent-stop", agent: "parity:reviewer", id: "r1", ok: false },
      {
        ts: iso(5),
        type: "review-verdict",
        by: "reviewer",
        id: "r1",
        card: "C-1",
        verdict: "changes",
        keys: ["src/a.ts|csrf"],
      },
      { ts: iso(6), type: "budget-usage", used: 400 },
    ]);
    const { state, results } = load();
    expect(state).toMatchObject({
      round: 1,
      fixRounds: 4,
      tokenLimit: 1000,
      maxParallel: 2,
      target: 97,
      confirmed: true,
      delegated: true,
    });
    expect(state.cards).toMatchObject([
      { id: "C-1", pr: "9", status: "in_review", recorded: ["build"] },
    ]);
    expect(state.runs.map((r) => [r.step, r.outcome])).toEqual([
      ["fixer", "ok"],
      ["reviewer", "changes"],
      ["file-findings", "ok"],
    ]);
    // What the refusal named, for telling the next refusal's findings from these.
    expect(state.runs[1]?.findings).toEqual(["src/a.ts|csrf"]);
    expect(state.runs[0]?.findings).toBeUndefined();
    expect(results).toMatchObject({ reading: null, tokensUsed: 400 });
    expect(line(route(state, results))).toBe("dispatch fixer [C-1] r1 #1");
  });

  it("runs a judge that could not judge again, then asks a person, and sends no fixer; old records too", () => {
    put("migration-plan.json", plan());
    put("migration.json", STATE);
    put("queue-sync.json", { cards: { "C-1": { pr: "9", status: "in_review", prState: "open" } } });
    const ran = (agent: string, id: string, at: number, verdict?: object) => {
      const on = { agent: `parity:${agent}`, id, card: "C-1", page: "/", round: 1 };
      return [
        { ts: iso(at), type: "agent-start", ...on },
        { ts: iso(at + 1), type: "agent-stop", ...on, ok: !verdict },
        ...(verdict ? [{ ts: iso(at + 1), type: "review-verdict", ...on, ...verdict }] : []),
      ];
    };
    const now = { verdict: "inconclusive", reasons: ["no preview answered"] };
    const forms = [
      now,
      // As they were written before: `changes`, with the gate's own word, or with nothing to change.
      { verdict: "changes", detail: "inconclusive (mobile)", reasons: ["no preview answered"] },
      { verdict: "changes", detail: "differs", reasons: [] },
    ];
    for (const form of forms) {
      const events = [
        { ts: iso(1), type: "findings-filed", source: "triage", round: 1, created: 1 },
        ...[...ran("fixer", "f1", 2), ...ran("reviewer", "r1", 4, form)],
      ];
      log(events);
      const once = load();
      expect(line(route(once.state, once.results))).toBe("dispatch reviewer [C-1] r1 #2");
      log([...events, ...ran("reviewer", "r2", 6, now)]);
      const twice = load();
      const d = route(twice.state, twice.results);
      expect(line(d)).toMatch(/^park/);
      expect(JSON.stringify(d)).toContain("reviewer gave no verdict in 2 attempts");
    }
  });

  it("leaves off the reading what the run set aside as production's own variation, and says which (#908)", () => {
    put("migration-plan.json", plan());
    put("migration.json", { ...STATE, queue: [] });
    log([{ ts: iso(1), type: "findings-filed", source: "triage", round: 1, created: 0 }]);
    const pages = ["prod", "cand"].map((side) => ({
      side,
      viewport: "desktop",
      pages: [{ url: `https://${side}.example.com/`, status: 200 }],
    }));
    const issue = (n: number, summary: string, inconclusive?: boolean) => ({
      ...{
        id: `visual:heatmap:/::desktop:${n}`,
        severity: "high",
        category: "visual",
        page: "/::desktop",
      },
      ...{
        check: "visual-regression-keyframes",
        summary,
        ...(inconclusive ? { inconclusive } : {}),
      },
    });
    mkdirSync(join(tmp.path, "runs", "r-1"), { recursive: true });
    put("runs/r-1/report.json", {
      ...{
        timestamp: iso(5),
        prodUrl: "https://shop.example.com",
        candUrl: "https://cand.example.com",
      },
      ...{ viewports: ["desktop"], flowCaptures: pages, verdict: { status: "warn", score: 80 }, checks: JUDGED },
      // False positive: the banner's other image, set aside by the run. Real defect: a wrong size in the same
      // region, which the run kept.
      issues: [issue(0, "[image-source] banner", true), issue(1, "[size] banner height")],
      prodVaries: {
        ...{
          measured: true,
          varying: 1,
          regions: 1,
          unsteady: 0,
          unchecked: 0,
          steady: 0,
          setAside: 1,
        },
        pages: [
          {
            page: "/::desktop",
            state: "varies",
            regions: 1,
            setAside: ["visual:heatmap:/::desktop:0"],
          },
        ],
      },
    });
    const { reading } = load().results;
    expect(reading?.issues?.map((i) => i.id)).toEqual(["visual:heatmap:/::desktop:1"]);
    expect(reading?.setAside).toEqual(["visual:heatmap:/::desktop:0"]);
  });

  it("leaves off the reading a link that waits for a page, until it is built; names one the plan lacks", () => {
    const withSale = (status: string) =>
      put("migration-plan.json", {
        ...plan(),
        pages: [...plan().pages, { path: "/sale", kind: "plp", status }],
      });
    put("migration.json", { ...STATE, queue: [] });
    const link = (to: string) => ({
      ...{ id: `nav:broken:${to}`, severity: "high", category: "functional", page: "/::desktop" },
      ...{ check: "nav-links-health", summary: `nav link ${to} 404`, waitsFor: to },
      rootCause: `link:${to}`,
    });
    const side = (s: string) => ({
      ...{ side: s, viewport: "desktop" },
      pages: [{ url: `https://${s}.example.com/`, status: 200 }],
    });
    mkdirSync(join(tmp.path, "runs", "r-1"), { recursive: true });
    put("runs/r-1/report.json", {
      ...{ timestamp: iso(5), viewports: ["desktop"] },
      ...{ prodUrl: "https://shop.example.com", candUrl: "https://cand.example.com" },
      ...{ flowCaptures: [side("prod"), side("cand")], verdict: { status: "warn", score: 80 }, checks: JUDGED },
      issues: [link("/sale"), link("/typo")],
    });
    withSale("pending");
    const before = load().results.reading;
    expect(before?.waiting).toEqual([{ id: "nav:broken:/sale", waitsFor: "/sale" }]);
    expect(before?.issues).toMatchObject([{ id: "nav:broken:/typo", missingFromPlan: "/typo" }]);
    withSale("code");
    const after = load().results.reading;
    expect(after).not.toHaveProperty("waiting");
    expect(after?.issues?.map((i) => i.id).sort()).toEqual(["nav:broken:/sale", "nav:broken:/typo"]);
    expect(after?.score as number).toBeLessThan(before?.score as number);
  });

  it("takes the page's score from the newest run that compared it", () => {
    put("migration-plan.json", plan());
    put("migration.json", { ...STATE, queue: [] });
    log([{ ts: iso(1), type: "findings-filed", source: "triage", round: 1, created: 0 }]);
    const pages = ["prod", "cand"].map((side) => ({
      side,
      viewport: "mobile",
      pages: [{ url: `https://${side}.example.com/`, status: 200 }],
    }));
    const report = (status: string) => ({
      timestamp: iso(5),
      prodUrl: "https://shop.example.com",
      candUrl: "https://cand.example.com",
      viewports: ["mobile"],
      flowCaptures: pages,
      issues: [],
      verdict: { status, score: 100 }, checks: JUDGED,
    });
    mkdirSync(join(tmp.path, "runs", "r-1"), { recursive: true });
    put("runs/r-1/report.json", report("pass"));
    const ok = load();
    expect(ok.results.reading).toEqual({ ...scored(100), runId: "r-1", atMs: min(5), issues: [] });
    expect(line(route(ok.state, ok.results))).toBe("stop target");
    // The same 100 on a run that could not judge is not a score.
    put("runs/r-1/report.json", report("inconclusive"));
    const none = load();
    expect(none.results.reading).toMatchObject({ score: null });
    expect(line(route(none.state, none.results))).toBe("run measure [] #2");
  });

  it("throws on what it cannot read", () => {
    expect(load).toThrow(/migration\.json/);
    put("migration.json", STATE);
    expect(load).toThrow(/migration-plan/);
    put("migration-plan.json", { ...plan(), pages: [] });
    expect(load).toThrow(/no page/);
  });

  it("does not fall back from a milestone target that is not a score", () => {
    put("migration-plan.json", plan());
    put("migration.json", {
      ...STATE,
      milestones: [{ id: "m", name: "M", pages: ["/"], flows: [], target: "97" }],
    });
    expect(load().state.target).toBeNull();
  });
});

describe("QA follows on the page after porting's merge (#1078)", () => {
  const at = { reading: { ...scored(95), runId: "r", atMs: min(5) } };
  const owed = { qaOwedSince: min(2) };
  const pageQa = (id: string, t: number, outcome?: RouterRun["outcome"]) =>
    run(id, "qa", t, outcome);

  it("a page at target is not done before QA judged it", () => {
    expect(line(route(base(owed), measured(at)))).toBe("dispatch qa [] r0 #1");
    expect(route(base(owed), measured(at)).reason).toMatch(/QA follows on the page/);
  });

  it("a QA that passed after the merge lets it stop; one from before the merge does not count", () => {
    expect(line(route(base({ ...owed, runs: [pageQa("q1", 6, "ok")] }), measured(at)))).toBe(
      "stop target",
    );
    expect(line(route(base({ ...owed, runs: [pageQa("q0", 1, "ok")] }), measured(at)))).toBe(
      "dispatch qa [] r0 #1",
    );
    // A card's QA is about its PR, not the page.
    const cardQa = run("q2", "qa", 6, "ok", { cards: ["C-1"] });
    expect(line(route(base({ ...owed, runs: [cardQa] }), measured(at)))).toBe(
      "dispatch qa [] r0 #1",
    );
  });

  it("a new recording of production does not ask for the site's QA again", () => {
    const state = { ...owed, runs: [pageQa("q1", 6, "ok")], recordingReplacedAt: min(7) };
    const later = { reading: { ...at.reading, atMs: min(8) } };
    expect(line(route(base(state), measured(at)))).toBe("run measure [] #1");
    expect(line(route(base(state), measured(later)))).toBe("stop target");
  });

  it("waits for a QA in flight; a refusal or two without a verdict are a person's", () => {
    expect(line(route(base({ ...owed, runs: [pageQa("q1", 58)] }), measured(at)))).toBe(
      "wait agents [q1]",
    );
    expect(line(route(base({ ...owed, runs: [pageQa("q1", 6, "changes")] }), measured(at)))).toBe(
      "park page /: QA after porting",
    );
    const silent = [pageQa("q1", 6, "inconclusive"), pageQa("q2", 8, "lost")];
    expect(line(route(base({ ...owed, runs: silent }), measured(at)))).toBe(
      "park page /: QA after porting",
    );
  });

  it("nothing owed: a page at target stops as before", () => {
    expect(line(route(base(), measured(at)))).toBe("stop target");
    expect(line(route(base({ qaOwedSince: null }), measured(at)))).toBe("stop target");
  });
});

describe("qaOwed", () => {
  const ev = (ts: string, extra: object) =>
    ({ type: "hub-merged", ts, seq: 1, ...extra }) as unknown as Parameters<
      typeof qaOwed
    >[0][number];
  it("reads the last porting merge that left QA to this page, and nothing else", () => {
    const events = [
      ev("2026-02-01T10:00:00Z", { qa: "QA follows on the page", pages: ["/", "/p"] }),
      ev("2026-02-01T11:00:00Z", { qa: "QA follows on the page", pages: ["/p/"] }),
      // A page loop's merge stood on QA: it owes nothing.
      ev("2026-02-01T12:00:00Z", { what: "page /: C-1" }),
    ];
    expect(events).toHaveLength(3);
    expect(qaOwed(events, "/")).toBe(Date.parse("2026-02-01T10:00:00Z"));
    expect(qaOwed(events, "/p")).toBe(Date.parse("2026-02-01T11:00:00Z"));
    expect(qaOwed(events, "/c")).toBeNull();
  });
});
