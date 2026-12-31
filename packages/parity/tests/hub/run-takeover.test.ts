/**
 * The hub's run loop taking over a `.parity/` the plugin conducted (#907, Acceptance 1). Each fixture is what
 * `skills/migration-orchestrator/` tells the model to write at one point of a run (the state schema and "Run
 * contract" of SKILL.md, the phase files), synthetic, and each is driven through `runRunLoop` with the rigs'
 * scripted agents and commands: what the hub does next is what a person would see on the screen.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stateSetCommand } from "../../src/commands/state.ts";
import { emitEvent } from "../../src/events.ts";
import { contractView, runSettings } from "../../src/hub/contract.ts";
import { readJsonl } from "../../src/hub/data.ts";
import { lastPerfOptimization } from "../../src/hub/go-live-perf.ts";
import { runPageLoop } from "../../src/hub/page-loop.ts";
import { type RunLoopDeps, runRunLoop } from "../../src/hub/run-loop.ts";
import { runLease } from "../../src/hub/run-router-input.ts";
import { answerQuestion, parkQuestion, readQuestions } from "../../src/questions.ts";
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

function pluginSite(over: object, pages = ["/"]) {
  const s = site({ autonomy: AUTONOMY, budget: BUDGET, ...over }, pages);
  cleanup = s.cleanup;
  // These are about what the plugin left; the inventory a taken-over run starts with is `run-loop.test.ts`'s.
  emitEvent(s.dir, "inventory-end", { status: "complete", reason: "the fixture's" });
  return s;
}
const loop = (
  dir: string,
  deps: Partial<RunLoopDeps> & { steps?: RunLoopDeps["steps"] },
  s?: ReturnType<typeof site>,
) =>
  runRunLoop(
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
      });

      const discovery = never("discovery");
      const out = await loop(s.dir, {
        steps: {
          discovery,
          plan: async () => emitEvent(s.dir, "plan-end", { status: "planned" }),
          "target-repo": async () => {
            const q = parkQuestion(s.dir, {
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
      expect(out.decisions).toEqual(["plan #1", "phase repo-setup", "target-repo #1"]);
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

      const out = await loop(p.dir, { steps: { porting: () => p.run(good) } });
      expect(out.decisions).toEqual(["porting #1"]);
      // A done component is not paid for again; a half-wired one is not read as finished.
      expect(p.seen.map((x) => x.component).sort()).toEqual(["Card", "Hero"]);
      expect(p.status()).toEqual({ Shelf: "done", Hero: "done", Card: "done", Header: "done" });
      // The batch's PR is a person's to merge, as the plugin's was.
      expect(out).toMatchObject({ end: "waiting" });
      expect(readQuestions(p.dir).map((q) => q.blocks)).toEqual(["porting: merge PR 1"]);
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
        ...{ id: "q-go-live-1", kind: "hard-stop", phase: "go-live", question: "Deploy" },
        ...{ options: ["done"], applied: "blocked", blocks: "go-live: deploy", step: "deploy" },
      });
      const out = await loop(s.dir, {
        steps: { "go-live-sources": sources, "perf-optimization": perf, "go-live": goLive },
      });
      expect(out.decisions).toEqual(["go-live-sources #1", "go-live #1"]);
      expect(perf).not.toHaveBeenCalled();
      expect(out).toMatchObject({ end: "waiting", questions: ["q-go-live-1"] });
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
});
