/**
 * The hub's run loop taking over a `.parity/` the plugin conducted (#907, Acceptance 1). Each fixture is what
 * `skills/migration-orchestrator/` tells the model to write at one point of a run (the state schema and "Run
 * contract" of SKILL.md, the phase files), synthetic, and each is driven through `runRunLoop` with the rigs'
 * scripted agents and commands: what the hub does next is what a person would see on the screen.
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stateSetCommand } from "../../src/commands/state.ts";
import { emitEvent } from "../../src/events.ts";
import { contractView, runSettings } from "../../src/hub/contract.ts";
import { readJsonl } from "../../src/hub/data.ts";
import { lastPerfOptimization } from "../../src/hub/go-live-perf.ts";
import { setGates } from "../../src/hub/page-loop-record.ts";
import { runPageLoop } from "../../src/hub/page-loop.ts";
import { type RunLoopDeps, runRunLoop } from "../../src/hub/run-loop.ts";
import { runLease } from "../../src/hub/run-router-input.ts";
import {
  answerQuestion,
  parkQuestion,
  readQuestionLines,
  readQuestions,
} from "../../src/questions.ts";
import { site } from "./page-loop.rig.ts";
import { good, store } from "./porting.rig.ts";

vi.unmock("../../src/llm/providers/claude-agent-sdk.ts");

/** The points of the takeover this file holds, each by one test below. */
const POINTS = [
  "discovery confirmed",
  "porting halfway",
  "fix round 2",
  "go-live",
  "optimization not reached",
  "live plugin session",
  "supervised contract",
  "plugin questions",
  "phases saved by an older plugin",
  "fix card in progress",
  "parity question open",
  "state torn",
  "phase lost",
  "questions torn",
];
/** Registered as each test is: the floor below counts what was collected, whatever a filter runs. */
const registered: string[] = [];
const point = (name: (typeof POINTS)[number], title: string, fn: () => Promise<void>) => {
  registered.push(name);
  it(title, fn);
};

/** `autonomy` as the plugin writes it from the owner's reply (SKILL.md, "Run contract"): no navigation, no rendering. */
const AUTONOMY = {
  mode: "autonomous",
  confirmedAt: "2026-01-01T00:00:00.000Z",
  decisions: "delegated",
  onDoubt: "conservative",
  hardStops: ["create-repo", "deploy", "publish-cms-production", "domain", "delete"],
  authorized: [],
  contract: {
    doneWhen: "parity >= 95",
    measuredAt: "PR preview",
    outOfBounds: [],
    huntMinutes: 30,
  },
};
/** SKILL.md, "State schema": the budget block with its documented defaults. */
const BUDGET = {
  ...{ fixRounds: 10, used: 0, tokens: null, stackPrs: false, securityGate: "sensitive" },
  ...{ maxPrFiles: 25, maxPrLines: 800, maxParallel: 5 },
};

/** SKILL.md, "State schema": recorded once by the plugin, and no step of the hub may lose or rewrite them. */
const SNAPSHOT = {
  ...{ sha: "b".repeat(40), branch: "main" },
  ...{ recordedAt: "2026-01-01T00:00:00.000Z", dirty: false },
};
const DECISIONS = [
  {
    ...{ date: "2026-01-02", surface: "Hover", decision: "as-is", why: "prod has no hover state" },
    ...{ delegated: true, reversible: true, page: "/" },
  },
  { date: "2026-01-03", surface: "coverage", decision: "waive", why: "behind a login", page: "/b" },
];

let cleanup: () => void = () => {};
beforeEach(() => vi.stubEnv("PARITY_HUB_URL", ""));
afterEach(() => {
  vi.unstubAllEnvs();
  cleanup();
});

const state = (dir: string) => JSON.parse(readFileSync(join(dir, "migration.json"), "utf8"));
const events = (dir: string, type: string) =>
  readJsonl<Record<string, unknown>>(join(dir, "events.jsonl")).filter((e) => e.type === type);
/** The plugin moves a phase with `parity event phase-change` (SKILL.md, "Events"). */
const phase = (dir: string, to: string) => emitEvent(dir, "phase-change", { phase: to });
/** A step the run must not take on this record. */
const never = (name: string) =>
  vi.fn(async () => {
    throw new Error(`${name} ran again`);
  });

/** What the plugin left that must survive the takeover: its snapshot and decisions written in, then read back. */
function seed(dir: string) {
  const s = state(dir);
  s.source = { ...s.source, snapshot: SNAPSHOT, reconciledTo: null };
  s.decisions = DECISIONS;
  writeFileSync(join(dir, "migration.json"), JSON.stringify(s));
  return recordOf(dir);
}
const recordOf = (dir: string) => ({
  state: state(dir),
  questions: readQuestions(dir),
  plan: JSON.parse(readFileSync(join(dir, "migration-plan.json"), "utf8")) as {
    pages: Array<{ path: string; status?: string }>;
    components: Array<{ name: string; status?: string }>;
  },
});
/**
 * Nothing the plugin recorded was lost or overwritten: the snapshot, every decision, every question as it stood,
 * every page and component (a finished one still finished), every card (a closed or parked one as it was), every
 * gate, and the contract. Work may only move forward.
 */
function kept(dir: string, before: ReturnType<typeof recordOf>) {
  const now = recordOf(dir);
  expect(now.state.source.snapshot).toEqual(SNAPSHOT);
  expect(now.state.decisions).toHaveLength(DECISIONS.length);
  expect(now.state.decisions).toEqual(before.state.decisions);
  expect(now.state.autonomy).toEqual(before.state.autonomy);
  for (const q of before.questions)
    expect(
      now.questions.find((x) => x.id === q.id),
      q.id,
    ).toMatchObject(
      Object.fromEntries(Object.entries(q).filter(([k]) => ["status", "answer"].includes(k))),
    );
  for (const [rows, key] of [
    [before.plan.pages, "path"],
    [before.plan.components, "name"],
  ] as const)
    for (const r of rows as Array<Record<string, string | undefined>>) {
      const same = (now.plan[key === "path" ? "pages" : "components"] as typeof rows).find(
        (x) => (x as Record<string, unknown>)[key] === r[key],
      ) as Record<string, unknown> | undefined;
      expect(same, `${key} ${r[key]}`).toBeDefined();
      if (r.status === "done") expect(same?.status, `${key} ${r[key]}`).toBe("done");
    }
  const cards = (now.state.queue ?? []) as Array<{ id: string; status: string }>;
  for (const c of (before.state.queue ?? []) as Array<{ id: string; status: string }>) {
    const same = cards.find((x) => x.id === c.id);
    expect(same, `card ${c.id}`).toBeDefined();
    if (c.status === "done" || c.status === "deferred") expect(same?.status).toBe(c.status);
  }
  // A PR the hub judged again has the hub's gates and the count of qa's cycles; any other keeps what it had.
  for (const [pr, g] of Object.entries(before.state.gates ?? {}) as Array<
    [string, { qaCycles?: number }]
  >) {
    const after = now.state.gates?.[pr];
    if (Array.isArray(after?.route)) expect(after.qaCycles, `gates of PR ${pr}`).toBe(g.qaCycles);
    else expect(after, `gates of PR ${pr}`).toEqual(g);
  }
}

function pluginSite(over: object, pages = ["/"]) {
  const s = site({ autonomy: AUTONOMY, budget: BUDGET, ...over }, pages);
  cleanup = s.cleanup;
  // These are about what the plugin left; the inventory a taken-over run starts with is `run-loop.test.ts`'s.
  emitEvent(s.dir, "inventory-end", { status: "complete", reason: "the fixture's" });
  return s;
}
const loop = async (
  dir: string,
  deps: Partial<RunLoopDeps> & { steps?: RunLoopDeps["steps"] },
  s?: ReturnType<typeof site>,
) => {
  // What the plugin left was written before the hub starts, in a clock that counts milliseconds: on a fast machine
  // both fall in one, and a question of the plugin's reads as the hub's own.
  await new Promise((next) => setTimeout(next, 5));
  return runRunLoop(
    { dir },
    {
      page: (page, signal) =>
        s ? runPageLoop({ dir, page, signal }, s.deps) : Promise.reject(new Error("no page")),
      preflight: async () => null,
      pollMs: 5,
      paneAlive: () => false,
      ...deps,
      steps: deps.steps ?? {},
    },
  );
};

describe("taking over a run the plugin started", () => {
  it("holds every point, each by one test", () => {
    expect(POINTS.length).toBeGreaterThanOrEqual(8);
    expect([...registered].sort()).toEqual([...POINTS].sort());
  });

  point(
    "discovery confirmed",
    "just confirmed at the end of discovery: no contract asked again, no discovery paid again, its defaults",
    async () => {
      // `phases/discovery.md`, step 5: the contract written, then `phase-change` to reconcile.
      const s = pluginSite({
        ...{ phase: "reconcile", round: 0, queue: [] },
        source: { kind: "deco-fresh", prodUrl: "https://shop.example.com", confirmed: "repo" },
        parity: { lastScore: null, target: 97, reportPath: null },
      });
      phase(s.dir, "reconcile");

      // The contract the plugin confirmed holds, and the settings younger than it are the documented defaults.
      const view = contractView(s.dir);
      expect(view.state).toBe("confirmed");
      const item = (name: string) => view.items.find((i) => i.item === name);
      expect(item("navigation")).toMatchObject({ value: "as-source", from: "default" });
      expect(item("rendering")).toMatchObject({ value: "as-source", from: "default" });
      expect(item("fix-rounds")).toMatchObject({ value: 10, from: "state" });
      expect(runSettings(state(s.dir))).toEqual({
        navigation: "as-source",
        rendering: "as-source",
        // Younger than the plugin's contract and opt-in: no rule about the HTML.
        markup: null,
      });

      const discovery = never("discovery");
      const out = await loop(s.dir, {
        steps: {
          discovery,
          plan: async () => emitEvent(s.dir, "plan-end", { status: "planned" }),
          golden: async () => emitEvent(s.dir, "golden-end", { status: "recorded" }),
          "target-repo": async () => {
            const q = parkQuestion(s.dir, {
              code: "agent",
              ...{
                kind: "hard-stop",
                phase: "repo-setup",
                question: "create it?",
                options: ["create"],
              },
              ...{ applied: "blocked", blocks: "repo-setup: create-repo:acme/store" },
            });
            if (!q.ok) throw new Error(q.error);
            emitEvent(s.dir, "target-repo-end", {
              status: "waiting",
              reason: "no repo",
              questionId: q.value.id,
            });
          },
        },
      });
      expect(out.decisions).toEqual(["plan #1", "golden #1", "phase repo-setup", "target-repo #1"]);
      expect(out).toMatchObject({ end: "waiting", why: "answer" });
      expect(discovery).not.toHaveBeenCalled();
      expect(state(s.dir).autonomy.confirmedAt).toBe(AUTONOMY.confirmedAt);
    },
  );

  point(
    "porting halfway",
    "halfway through porting: ports what is not done, half-wired included, and never a done component",
    async () => {
      const p = store({ autonomy: AUTONOMY, budget: BUDGET });
      cleanup = p.cleanup;
      emitEvent(p.dir, "inventory-end", { status: "complete", reason: "the fixture's" });
      // `phases/porting.md`: each porter that finished is `done` through `parity plan set-status`; Hero was left
      // `partial` (its registration missing); Card's porter started and its session died.
      p.plan(
        {
          pages: [
            {
              ...{
                path: "/",
                kind: "home",
                status: "pending",
                components: ["Shelf", "Hero", "Card"],
              },
              claim: { token: "t", by: "plugin-worker", heartbeatAt: "2026-01-01T00:00:00.000Z" },
            },
          ],
        },
        [
          p.row("Shelf", "page", { status: "done", statusSource: "human" }),
          p.row("Hero", "page", { status: "partial", statusSource: "human" }),
          p.row("Card"),
          p.row("Header", "global", { status: "done", statusSource: "human" }),
        ],
      );
      phase(p.dir, "porting");
      emitEvent(p.dir, "agent-start", { id: "porter-1", agent: "porter", component: "Card" });
      const before = seed(p.dir);

      const out = await loop(p.dir, { steps: { porting: () => p.run(good) } });
      expect(out.decisions).toEqual(["porting #1"]);
      // A done component is not paid for again; a half-wired one is not read as finished.
      expect(p.seen.map((x) => x.component).sort()).toEqual(["Card", "Hero"]);
      expect(p.status()).toEqual({ Shelf: "done", Hero: "done", Card: "done", Header: "done" });
      // The batch's PR is a person's to merge, as the plugin's was.
      expect(out).toMatchObject({ end: "waiting" });
      expect(readQuestions(p.dir).map((q) => q.blocks)).toEqual(["porting: merge PR 1"]);
      kept(p.dir, before);
    },
  );

  point(
    "fix round 2",
    "in round 2 of fix: works the plugin's cards, keeps its gates, done and parked cards, and its golden",
    async () => {
      const s = pluginSite(
        {
          ...{ phase: "fix", round: 2, currentPage: "/" },
          // `phases/triage-fix.md`: the queue's cards, edited in place, and each PR's gates as they were recorded.
          queue: [
            { id: "c1", title: "Shelf order", status: "todo", severity: "high", page: "/" },
            { id: "c2", title: "Hero gap", status: "done", severity: "high", page: "/", pr: 4 },
            {
              id: "c3",
              title: "Footer links",
              status: "in_review",
              severity: "high",
              page: "/",
              pr: 5,
            },
            {
              id: "c4",
              title: "Hover",
              status: "deferred",
              severity: "low",
              page: "/",
              reason: "parked",
            },
          ],
          gates: { "5": { route: "logic", review: "approved", qaCycles: 0 } },
        },
        ["/", "/b"],
      );
      // `/b` was closed by the plugin; production's recording (`parity golden`) sits in `golden/`.
      const plan = JSON.parse(readFileSync(join(s.dir, "migration-plan.json"), "utf8"));
      plan.pages[1].status = "done";
      writeFileSync(join(s.dir, "migration-plan.json"), JSON.stringify(plan));
      mkdirSync(join(s.dir, "golden"));
      writeFileSync(join(s.dir, "golden", "context.json"), "{}");
      phase(s.dir, "fix");
      const before = seed(s.dir);

      const out = await loop(s.dir, {}, s);
      // Only `/`: the page the plugin closed is not run again, and nothing is triaged again.
      expect(out.decisions).toEqual(["page / #1"]);
      const agents = s.tasks.map((t) => ("agent" in t.job ? t.job.agent : "build"));
      expect(agents).not.toContain("triager");
      // PR 5's review is on record: only c1's new PR 7 is reviewed.
      const reviewed = s.tasks.flatMap((t) =>
        "prompt" in t.job && t.job.agent === "reviewer"
          ? [/pr_number\W+(\d+)/.exec(t.job.prompt)?.[1]]
          : [],
      );
      expect(reviewed).toEqual(["7"]);
      const fixer = s.tasks.find((t) => "agent" in t.job && t.job.agent === "fixer");
      expect(fixer && "prompt" in fixer.job ? fixer.job.prompt : "").toContain(
        `golden_dir: ${join(s.dir, "golden")}`,
      );
      const queue = state(s.dir).queue as Array<{ id: string; status: string }>;
      expect(queue.find((c) => c.id === "c2")?.status).toBe("done");
      expect(queue.find((c) => c.id === "c4")?.status).toBe("deferred");
      expect(state(s.dir).round).toBe(2);
      expect(out).toMatchObject({ end: "waiting", why: "answer" });
      // Each PR is asked when its card gets there, in no fixed order: the rig opens c1's as PR 7.
      expect(
        readQuestions(s.dir)
          .map((q) => q.blocks)
          .sort(),
      ).toEqual(["page /: merge of PR 5 (c3)", "page /: merge of PR 7 (c1)"]);
      kept(s.dir, before);
    },
  );

  point(
    "go-live",
    "in go-live: the plugin's one perf optimization is not run again; the sources are measured again",
    async () => {
      // `phases/parity.md`: the optimization ran in round 2 (`perf.optimizeRound`, set once), readiness passed.
      const s = pluginSite({ phase: "go-live", round: 3, perf: { optimizeRound: 2 } });
      emitEvent(s.dir, "round-summary", { round: 2 });
      phase(s.dir, "go-live");
      const perf = never("perf-optimization");
      const sources = vi.fn(async () => {
        emitEvent(s.dir, "golive-sources-start", { key: "g3" });
        const clean = (source: string) => ({
          ...{ source, status: "clean", found: 0 },
          ...{ cards: [], cardPages: [], unfiled: [] },
        });
        emitEvent(s.dir, "golive-sources-end", {
          ...{ key: "g3", round: 3, status: "passed" },
          sources: ["drift", "benchmark", "qa-sweep"].map(clean),
        });
      });
      const goLive = vi.fn(async () =>
        emitEvent(s.dir, "golive-end", {
          ...{ status: "waiting", reason: "waiting for the owner", failing: [], unknown: [] },
          questions: [{ item: "deploy", id: "q-go-live-1" }],
        }),
      );
      parkQuestion(s.dir, {
        code: "agent",
        ...{ id: "q-go-live-1", kind: "hard-stop", phase: "go-live", question: "Deploy" },
        ...{ options: ["done"], applied: "blocked", blocks: "go-live: deploy", step: "deploy" },
      });
      const before = seed(s.dir);
      const out = await loop(s.dir, {
        steps: { "go-live-sources": sources, "perf-optimization": perf, "go-live": goLive },
      });
      expect(out.decisions).toEqual(["go-live-sources #1", "go-live #1"]);
      expect(perf).not.toHaveBeenCalled();
      expect(out).toMatchObject({ end: "waiting", questions: ["q-go-live-1"] });
      kept(s.dir, before);
    },
  );

  point(
    "optimization not reached",
    "the plugin's optimization counts by its cards or its closed round, never by its number alone",
    async () => {
      // `phases/parity.md` sets the number a round ahead; the hub then closes that round itself, without its findings.
      const state = { perf: { optimizeRound: 3 }, queue: [{ id: "triage:visual:/:hero" }] };
      const summary = { type: "round-summary", round: 3 };
      const start = { type: "run-loop-start" };
      expect(lastPerfOptimization([], state)).toBeNull();
      expect(lastPerfOptimization([{ ...summary, round: 2 }], state)).toBeNull();
      // Nothing to optimize adds no round and no card: the round before says so, and that is the one optimization.
      // Two `performance` sources (`phases/parity.md`): perf regression, every round, and the optimization.
      const none = (...found: number[]) => ({
        ...{ ...summary, round: 2 },
        sources: found.map((n) => ({ id: "performance", ran: true, found: n })),
      });
      expect(lastPerfOptimization([none(0, 0), start], state)?.status).toBe("plugin");
      expect(lastPerfOptimization([none(2, 0), start], state)).toBeNull();
      // The regression's zero is not the optimization's: one found something, or only one reported.
      expect(lastPerfOptimization([none(0, 3), start], state)).toBeNull();
      expect(lastPerfOptimization([none(0), start], state)).toBeNull();
      const run = (found: number) => ({
        type: "source-run",
        round: 2,
        source: "performance",
        found,
      });
      expect(lastPerfOptimization([run(0), run(3), none(0, 0), start], state)).toBeNull();
      expect(lastPerfOptimization([run(0), run(0), none(0, 0), start], state)?.status).toBe(
        "plugin",
      );
      expect(lastPerfOptimization([start, none(0, 0)], state)).toBeNull();
      expect(lastPerfOptimization([start, summary], state)).toBeNull();
      expect(lastPerfOptimization([summary, start], state)?.status).toBe("plugin");
      const queue = [{ id: "triage:perf-optimization:/:lcp" }];
      expect(lastPerfOptimization([start], { ...state, queue })?.status).toBe("plugin");

      const s = pluginSite({ phase: "go-live", round: 3, perf: { optimizeRound: 3 } });
      phase(s.dir, "go-live");
      const sources = async () => {
        emitEvent(s.dir, "golive-sources-start", { key: "g3" });
        emitEvent(s.dir, "golive-sources-end", {
          ...{ key: "g3", round: 3, status: "passed" },
          sources: ["drift", "benchmark", "qa-sweep"].map((source) => ({
            ...{ source, status: "clean", found: 0, cards: [], cardPages: [], unfiled: [] },
          })),
        });
      };
      const perf = vi.fn(async () =>
        emitEvent(s.dir, "perf-opt-end", { status: "failed", reason: "scripted", kept: false }),
      );
      const out = await loop(s.dir, {
        steps: { "go-live-sources": sources, "perf-optimization": perf },
      });
      expect(out.decisions.slice(0, 2)).toEqual(["go-live-sources #1", "perf-optimization #1"]);
      expect(perf).toHaveBeenCalled();
    },
  );

  point(
    "live plugin session",
    "refuses to conduct while the plugin's session lives in its pane, from the CLI's door too",
    async () => {
      const s = pluginSite({ phase: "fix" });
      // `hooks/autonomy-loop.mjs` records the pane the plugin's session lives in.
      writeFileSync(
        join(s.dir, "pane.json"),
        JSON.stringify({ pane: "%3", ts: "2026-01-02T00:00:00Z" }),
      );
      const page = vi.fn(async () => ({}) as never);
      const out = await loop(s.dir, { page, paneAlive: (pane) => pane === "%3" });
      expect(out).toMatchObject({ end: "paused", decisions: [] });
      expect(out.reason).toContain("tmux pane %3");
      expect(page).not.toHaveBeenCalled();
      expect(events(s.dir, "run-loop-start")).toEqual([]);
      expect(() => readFileSync(runLease(s.dir))).toThrow();
      // The session ended (its pane gone): the hub takes it.
      const again = await loop(s.dir, { page, paneAlive: () => false });
      expect(again.decisions[0]).toBe("page / #1");
    },
  );

  point(
    "supervised contract",
    "a contract the plugin confirmed as supervised: one question that says how to hand it over",
    async () => {
      const s = pluginSite({ phase: "fix", autonomy: { ...AUTONOMY, mode: "supervised" } });
      const page = vi.fn(async () => ({}) as never);
      const out = await loop(s.dir, { page });
      expect(out).toMatchObject({
        end: "waiting",
        why: "answer",
        decisions: ["park run: contract"],
      });
      const [q] = readQuestions(s.dir);
      expect(q?.question).toContain(`parity state merge autonomy --json '{"mode":"autonomous"}'`);
      // The hub cannot confirm it again: the way out is the one the question names, and it works.
      expect(contractView(s.dir).state).toBe("confirmed");
      const err = vi.spyOn(console, "error").mockImplementation(() => {});
      const set = stateSetCommand({
        ...{ dir: s.dir, key: "autonomy", json: '{"mode":"autonomous"}', merge: true },
      });
      err.mockRestore();
      expect(set).toBe(0);
      expect(state(s.dir).autonomy).toMatchObject({ ...AUTONOMY, mode: "autonomous" });
      expect(answerQuestion(s.dir, q?.id as string, "retry", { by: "owner" }).ok).toBe(true);
      const again = await loop(s.dir, { page });
      expect(again.decisions[0]).toBe("page / #1");
      expect(page).toHaveBeenCalled();
    },
  );

  point(
    "plugin questions",
    "the plugin's open questions, typed by hand or validated: listed once, never answered for it",
    async () => {
      const s = pluginSite({ phase: "fix" });
      // One from `parity question add`, and one a model typed with a heredoc before that writer existed.
      parkQuestion(s.dir, {
        code: "agent",
        ...{ kind: "hard-stop", phase: "workflows", question: "create the site acme?" },
        ...{ options: ["yes", "no"], applied: "blocked", blocks: "create-site:acme" },
      });
      writeFileSync(
        join(s.dir, "questions.jsonl"),
        `${readFileSync(join(s.dir, "questions.jsonl"), "utf8")}{"id":"q-fix-3","ts":"2026-01-01T00:00:00Z","status":"open","question":"hover as-is?"}\n`,
      );
      // The page's loop ends on a question of its own, as a merge would leave it.
      const page = vi.fn(async () => {
        emitEvent(s.dir, "page-loop-start", { id: "l1", page: "/" });
        parkQuestion(s.dir, {
          code: "agent",
          ...{ kind: "hard-stop", phase: "fix", question: "merge PR 7", options: ["done"] },
          ...{ applied: "blocked", blocks: "page /: merge of PR 7", step: "merge" },
        });
        emitEvent(s.dir, "page-loop-end", { id: "l1", end: "waiting", why: "answer" });
        return {} as never;
      });
      const out = await loop(s.dir, { page });
      expect(out.decisions).toEqual(["park run: questions before the hub", "page / #1"]);
      const asked = readQuestions(s.dir).find((q) => q.blocks === "run: questions before the hub");
      expect(asked).toMatchObject({ kind: "judgement", status: "open" });
      expect(asked?.question).toContain("q-workflows-1, q-fix-3");
      // Their answers are a person's: both still open, and a second start does not ask again.
      const left = readQuestions(s.dir).filter((q) => ["q-workflows-1", "q-fix-3"].includes(q.id));
      expect(left.map((q) => q.status)).toEqual(["open", "open"]);
      const again = await loop(s.dir, { page });
      expect(again).toMatchObject({ end: "waiting", decisions: [] });
      expect(readQuestions(s.dir).filter((q) => q.blocks === asked?.blocks)).toHaveLength(1);
    },
  );

  point(
    "phases saved by an older plugin",
    "a phase an older plugin saved: the verification sources fold into the fix loop, an unknown one is asked",
    async () => {
      const s = pluginSite({ phase: "benchmark" });
      const page = vi.fn(async () => ({}) as never);
      expect((await loop(s.dir, { page })).decisions[0]).toBe("page / #1");
      cleanup();
      const t = pluginSite({ phase: "polish" });
      const out = await loop(t.dir, { page });
      expect(out.decisions).toEqual(["park run: phase polish"]);
      expect(readQuestions(t.dir)[0]?.question).toContain('The recorded phase "polish" is none');
    },
  );

  point(
    "fix card in progress",
    "a card the plugin's fixer left in progress with its PR open: worked on that PR, never a second one",
    async () => {
      const s = pluginSite({
        ...{ phase: "fix", round: 2, currentPage: "/" },
        // `phases/triage-fix.md`: the card moved to `in_progress` at dispatch, `pr` set once the fixer pushed;
        // its session died before any gate was recorded.
        queue: [
          { id: "c1", title: "Shelf order", status: "in_progress", severity: "high", page: "/" },
          { id: "c2", title: "Hero gap", status: "done", severity: "high", page: "/", pr: 4 },
        ],
        gates: { "4": { route: "logic", review: "approved", qa: "identical", qaCycles: 1 } },
      });
      const q = JSON.parse(readFileSync(join(s.dir, "migration.json"), "utf8"));
      q.queue[0] = { ...q.queue[0], pr: "6", component: "Shelf", round: 2 };
      writeFileSync(join(s.dir, "migration.json"), JSON.stringify(q));
      phase(s.dir, "fix");
      // Its session died hours ago with the fixer's start on record and no stop: a ghost, not a running agent
      // (`AGENT_STALE_MS`). One younger than that is waited for, as "end that session first" says in hub.md.
      const ago = new Date(Date.now() - 4 * 3600_000).toISOString();
      emitEvent(s.dir, "agent-start", { ts: ago, id: "fixer-1", agent: "fixer", card: "c1" });
      const before = seed(s.dir);

      const out = await loop(s.dir, {}, s);
      expect(out.decisions).toEqual(["page / #1"]);
      const agents = s.tasks.map((t) => ("agent" in t.job ? t.job.agent : "build"));
      expect(agents).not.toContain("triager");
      // The fixer never finished: it goes on, on the branch and PR it left, and that PR is then judged.
      expect(agents).toEqual(["fixer", "build", "reviewer", "qa"]);
      const fixer = s.tasks.find((t) => "agent" in t.job && t.job.agent === "fixer");
      expect(fixer && "prompt" in fixer.job ? fixer.job.prompt : "").toContain(
        "The branch already has PR 6: do not open another one.",
      );
      // Every prompt about c1 names its PR, and the only merge asked is PR 6's: no second PR for one card.
      const prompts = s.tasks.flatMap((t) =>
        "prompt" in t.job && /\bc1\b/.test(t.job.prompt) ? [t.job.prompt] : [],
      );
      expect(prompts.length).toBeGreaterThan(0);
      for (const p of prompts) expect(p).not.toMatch(/pr_number\W+7\b/);
      expect(readQuestions(s.dir).map((x) => x.blocks)).toEqual(["page /: merge of PR 6 (c1)"]);
      const queue = state(s.dir).queue as Array<{ id: string; status: string; pr?: string }>;
      expect(queue.find((c) => c.id === "c1")?.pr).toBe("6");
      expect(out).toMatchObject({ end: "waiting", why: "answer" });
      kept(s.dir, before);
    },
  );

  point(
    "parity question open",
    "in parity with the plugin's question open: asked to a person once, the decision it is about stays",
    async () => {
      const s = pluginSite({
        ...{ phase: "parity", round: 2, currentPage: "/" },
        queue: [
          { id: "c2", title: "Hero gap", status: "done", severity: "high", page: "/", pr: 4 },
        ],
        parity: {
          lastScore: 88,
          target: 95,
          reportPath: null,
          preview: "https://cand.example.com",
        },
      });
      phase(s.dir, "parity");
      emitEvent(s.dir, "round-summary", { round: 1 });
      // `phases/parity.md`, hunt step 4: a `contradicts[]` entry against an as-is decision is parked, and the
      // decision stays in force until the owner changes it.
      parkQuestion(s.dir, {
        code: "agent",
        ...{ kind: "judgement", phase: "parity", options: ["keep", "change"] },
        question:
          "The hunter reports the missing hover on / as a defect; Hover was kept as-is. Keep it?",
        ...{ applied: "the as-is decision stays in force", blocks: "decision: Hover" },
      });
      const before = seed(s.dir);
      // The page's loop ends on a question of its own, as a merge would leave it.
      const page = vi.fn(async () => {
        emitEvent(s.dir, "page-loop-start", { id: "l1", page: "/" });
        parkQuestion(s.dir, {
          code: "agent",
          ...{ kind: "hard-stop", phase: "fix", question: "merge PR 7", options: ["done"] },
          ...{ applied: "blocked", blocks: "page /: merge of PR 7", step: "merge" },
        });
        emitEvent(s.dir, "page-loop-end", { id: "l1", end: "waiting", why: "answer" });
        return {} as never;
      });
      const out = await loop(s.dir, { page });
      expect(out.decisions).toEqual(["park run: questions before the hub", "page / #1"]);
      const asked = readQuestions(s.dir).find((x) => x.blocks === "run: questions before the hub");
      expect(asked?.question).toContain("q-parity-1");
      expect(readQuestions(s.dir).find((x) => x.id === "q-parity-1")?.status).toBe("open");
      expect(state(s.dir).round).toBe(2);
      kept(s.dir, before);
    },
  );

  point(
    "state torn",
    "a migration.json or a plan cut off mid-write: stops with its reason, runs nothing, writes nothing",
    async () => {
      const s = pluginSite({ phase: "fix", round: 2 });
      for (const file of ["migration.json", "migration-plan.json"]) {
        const whole = readFileSync(join(s.dir, file), "utf8");
        const torn = whole.slice(0, whole.length >> 1);
        writeFileSync(join(s.dir, file), torn);
        const page = vi.fn(async () => ({}) as never);
        const steps = { discovery: never("discovery"), plan: never("plan") };
        const out = await loop(s.dir, { page, steps });
        expect(out, file).toMatchObject({ end: "failed", decisions: [] });
        expect(out.reason).toMatch(file === "migration.json" ? /cannot read/ : /JSON/);
        expect(page).not.toHaveBeenCalled();
        expect(readFileSync(join(s.dir, file), "utf8")).toBe(torn);
        writeFileSync(join(s.dir, file), whole);
      }
    },
  );

  point(
    "phase lost",
    "a state with no phase on a run past discovery: asks where it stands, never starts discovery over",
    async () => {
      const s = pluginSite({ phase: "fix", round: 2 });
      phase(s.dir, "fix");
      const before = seed(s.dir);
      const { phase: _, ...rest } = state(s.dir);
      writeFileSync(join(s.dir, "migration.json"), JSON.stringify(rest));
      const steps = { discovery: never("discovery"), plan: never("plan") };
      const out = await loop(s.dir, { steps });
      expect(out.decisions).toEqual(["park run: phase"]);
      expect(out).toMatchObject({ end: "waiting", why: "answer" });
      expect(readQuestions(s.dir).at(-1)?.question).toContain("records no phase");
      // Answered without setting it, it asks again rather than guessing.
      const q = readQuestions(s.dir).at(-1)?.id as string;
      expect(answerQuestion(s.dir, q, "retry", { by: "owner" }).ok).toBe(true);
      const again = await loop(s.dir, { steps });
      expect(again.decisions).toEqual(["park run: phase"]);
      // A record with nothing past discovery in it is a run that has not started: no question.
      kept(s.dir, before);
      cleanup();
      const t = pluginSite({ phase: undefined, round: 0 });
      rmSync(join(t.dir, "migration-plan.json"));
      const fresh = await loop(t.dir, {
        steps: {
          discovery: async () =>
            emitEvent(t.dir, "discovery-end", { status: "waiting", reason: "scripted" }),
        },
      });
      expect(fresh.decisions).toEqual(["discovery #1"]);
    },
  );

  point(
    "questions torn",
    "a questions.jsonl with a line that does not parse: stops and names it, a question is never dropped unseen",
    async () => {
      const s = pluginSite({ phase: "fix", round: 2 });
      parkQuestion(s.dir, {
        code: "agent",
        ...{ kind: "hard-stop", phase: "fix", question: "merge PR 4?", options: ["done"] },
        ...{ applied: "blocked", blocks: "merge PR 4" },
      });
      // A model's heredoc with an unescaped quote, before `parity question add` existed.
      writeFileSync(
        join(s.dir, "questions.jsonl"),
        `${readFileSync(join(s.dir, "questions.jsonl"), "utf8")}{"id":"q-fix-9","status":"open","question":"keep "hover"?"}\n`,
      );
      const page = vi.fn(async () => ({}) as never);
      const out = await loop(s.dir, { page });
      expect(out).toMatchObject({ end: "failed", decisions: [] });
      expect(out.reason).toContain("questions.jsonl");
      expect(out.reason).toContain("1 line");
      expect(page).not.toHaveBeenCalled();
      // It parses, and names no question: nobody would see it either.
      for (const line of [
        '{"question":"ok?","status":"open"}',
        '{"id":7,"question":"x"}',
        "null",
      ]) {
        writeFileSync(join(s.dir, "questions.jsonl"), `${line}\r\n\r\n\n`);
        expect(readQuestionLines(s.dir), line).toEqual({ questions: [], torn: 1 });
      }
      writeFileSync(join(s.dir, "questions.jsonl"), '{"id":"q-1","question":"x"}\r\n\r\n\n');
      expect(readQuestionLines(s.dir)).toMatchObject({ questions: [{ id: "q-1" }], torn: 0 });
    },
  );
});

describe("the gates of a PR the hub judges again", () => {
  it("are the hub's alone: an approval of an earlier version is not one of this diff", () => {
    const old = { security: "approved", steps: { heatmap: "passed" }, qaCycles: 2 };
    const s = pluginSite({ gates: { "5": old, "6": old } });
    setGates(s.dir, 5, ["build"], [], []);
    const { gates } = JSON.parse(readFileSync(join(s.dir, "migration.json"), "utf8"));
    expect(gates["5"]).toEqual({
      pr: 5,
      route: [{ step: "build" }],
      steps: { build: "passed" },
      qaCycles: 2,
    });
    expect(gates["6"]).toEqual(old);
  });
});
