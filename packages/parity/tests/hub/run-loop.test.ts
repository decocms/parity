import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type CapacityInputs, decideCapacity } from "../../src/commands/capacity.ts";
import { emitEvent } from "../../src/events.ts";
import { runOwnerTasks } from "../../src/hub/owner-tasks.ts";
import { appendTask, readTasks } from "../../src/task/inbox.ts";
import { readJsonl } from "../../src/hub/data.ts";
import { claimLock, newRec } from "../../src/hub/dir-lock.ts";
import { runPerfOptimization } from "../../src/hub/go-live-perf.ts";
import { runGoLiveSources } from "../../src/hub/go-live-sources.ts";
import { runGoLive } from "../../src/hub/go-live.ts";
import { type PageLoopDeps, runPageLoop } from "../../src/hub/page-loop.ts";
import { loadPorting } from "../../src/hub/porting-input.ts";
import { verifyKey } from "../../src/hub/round-verify.ts";
import { type RunLoopDeps, runNameOf, runRunLoop } from "../../src/hub/run-loop.ts";
import { loadRunInput, runLease } from "../../src/hub/run-router-input.ts";
import { MAX_LIMIT_TRIES, runRoute } from "../../src/hub/run-router.ts";
import type { Run } from "../../src/hub/target-repo.ts";
import { answerQuestion, parkQuestion, readQuestions } from "../../src/questions.ts";
import { isScenarioPass, writeScenarioPass } from "../helpers/scenario-pass.ts";
import { card, site as rig } from "./page-loop.rig.ts";
import { JUDGED } from "../helpers/page-groups.ts";

/** The rig's site with the inventory on record: these tests are about the run after it (its own are at the end). */
const site = (...a: Parameters<typeof rig>) => {
  const r = rig(...a);
  emitEvent(r.dir, "inventory-end", { status: "complete", reason: "the fixture's" });
  return r;
};

vi.unmock("../../src/llm/providers/claude-agent-sdk.ts");

/** Every input the run router was given, as it would come back from a file. */
const asked = vi.hoisted(() => [] as string[]);
vi.mock("../../src/hub/run-router.ts", async (real) => {
  const router = await real<typeof import("../../src/hub/run-router.ts")>();
  const runRoute: typeof router.runRoute = (state) => {
    asked.push(JSON.stringify(state));
    return router.runRoute(state);
  };
  return { ...router, runRoute };
});

/** Makes opening the step ledger throw, once. */
const ledger = vi.hoisted(() => ({ broken: false }));
vi.mock("../../src/steps/ledger.ts", async (real) => {
  const steps = await real<typeof import("../../src/steps/ledger.ts")>();
  const openSteps: typeof steps.openSteps = (...a) => {
    if (ledger.broken) {
      ledger.broken = false;
      throw new Error("no ledger");
    }
    return steps.openSteps(...a);
  };
  return { ...steps, openSteps };
});

/** A machine with room for several more, and one with none: its memory is taken. */
const ROOMY: CapacityInputs = {
  ...{ cores: 12, load1: 1, availableGB: 12, swapUsedGB: 0, swapTotalGB: 0, freeDiskGB: 100 },
};
const FULL: CapacityInputs = { ...ROOMY, availableGB: 0.5 };

let s: ReturnType<typeof site>;
beforeEach(() => {
  vi.stubEnv("PARITY_HUB_URL", "");
  asked.length = 0;
});
afterEach(() => {
  vi.unstubAllEnvs();
  s.cleanup();
});

/** Two pages: each measurement is a report of the page it was asked for, at the rig's next score. */
function twoPages(state: object = {}) {
  s = site(state, ["/", "/b"]);
  let n = 0;
  s.commands.run = [
    (args) => {
      const page = args[args.indexOf("--pages") + 1] ?? "/";
      measure(`p-${++n}`, page, (s.scores.length > 1 ? s.scores.shift() : s.scores[0]) as number);
      return { exit: 1 };
    },
  ];
  return s;
}

/** A run that compared `page`: none of its findings below 95, eight high ones under it. */
function measure(id: string, page: string, score: number) {
  const side = (at: string) => ({
    ...{ side: at, viewport: "mobile" },
    pages: [{ url: `https://${at}.example.com${page}`, status: 200 }],
  });
  const issues = Array.from({ length: score >= 95 ? 0 : 8 }, (_, i) => ({
    ...{ id: `i${i}`, severity: "high", category: "visual", page, check: "dom" },
    summary: `finding ${i}`,
  }));
  s.put(`runs/${id}/report.json`, {
    ...{ timestamp: new Date().toISOString(), viewports: ["mobile"], issues },
    ...{ prodUrl: "https://shop.example.com", candUrl: "https://cand.example.com" },
    ...{
      flowCaptures: [side("prod"), side("cand")],
      verdict: { status: "warn", score },
      checks: JUDGED,
    },
  });
}

/** The real page loop, in process, on the rig's scripted worker, GitHub and commands. */
const pages: RunLoopDeps["page"] = (page, signal) =>
  runPageLoop({ dir: s.dir, page, signal }, s.deps);
/**
 * As `verifyRound` records a verification of the round and milestone the state names, that ended with its hunt
 * and its summary: its start, `verify-end` (`over`), `hunt-end` (`hunt`) and `round-summary`.
 */
const verifies =
  (over: Record<string, unknown> = {}, hunt: Record<string, unknown> = {}) =>
  async () => {
    const st = state();
    const round = Number(st.round) || 0;
    const key = verifyKey(round, st.activeMilestone ?? null);
    emitEvent(s.dir, "verify-round-start", { key });
    emitEvent(s.dir, "verify-end", {
      ...{ status: "passed", key, round, milestone: st.activeMilestone ?? null, pages: [] },
      ...{ fell: [], failing: [], cards: [], cardPages: [], unfiled: [], unmeasured: [] },
      ...{ excluded: [], budget: { fixRounds: 3, left: true } },
      ...over,
    });
    emitEvent(s.dir, "hunt-end", {
      ...{ key: `r${round}`, round, status: "ran", cards: [], cardPages: [], unfiled: [] },
      ...hunt,
    });
    emitEvent(s.dir, "round-summary", { round });
  };
/**
 * The go-live's three steps as they record themselves when nothing holds it: every source clean, nothing worth
 * optimizing, and the hand-over waiting on one question, `go-live: deploy`, until it is answered "done".
 */
const goLive = (): RunLoopDeps["steps"] => ({
  "go-live-sources": async () => {
    const round = Number(state().round) || 0;
    const key = `g${round}`;
    const clean = (source: string) => ({
      ...{ source, status: "clean", found: 0 },
      ...{ cards: [], cardPages: [], unfiled: [] },
    });
    emitEvent(s.dir, "golive-sources-start", { key });
    emitEvent(s.dir, "golive-sources-end", {
      ...{ key, round, status: "passed" },
      sources: ["drift", "benchmark", "qa-sweep"].map(clean),
    });
  },
  "perf-optimization": async () =>
    emitEvent(s.dir, "perf-opt-end", {
      ...{ status: "nothing", reason: "no opportunity", kept: false },
      branch: "parity/perf-optimization",
    }),
  "go-live": async () => {
    const asked = readQuestions(s.dir).find((x) => x.blocks === "go-live: deploy");
    const q =
      asked ??
      (
        parkQuestion(s.dir, {
          code: "agent",
          ...{ kind: "hard-stop", phase: "go-live", question: "Deploy the go-live." },
          ...{ options: ["done", "stop"], applied: "blocked", blocks: "go-live: deploy" },
        }) as { value: { id: string } }
      ).value;
    const done = asked?.answer === "done";
    emitEvent(s.dir, "golive-end", {
      ...{ status: done ? "done" : "waiting", reason: done ? "handed over" : "waiting" },
      ...{ failing: [], unknown: [] },
      questions: [{ item: "deploy", id: q.id, ...(done ? { answer: "done" } : {}) }],
    });
  },
});
const run = (over: Partial<RunLoopDeps> = {}, signal?: AbortSignal) =>
  runRunLoop(
    { dir: s.dir, signal },
    {
      ...{ page: pages, preflight: async () => null, pollMs: 5, ...over },
      steps: { verification: verifies(), ...goLive(), ...over.steps },
    },
  );
/** What the run decides from go-live on when nothing holds it: up to the hand-over's question. */
const GO_LIVE = ["phase go-live", "go-live-sources #1", "perf-optimization #1", "go-live #1"];
const answer = (id: string, text: string) =>
  expect(answerQuestion(s.dir, id, text, { by: "user" }).ok).toBe(true);
const state = () => JSON.parse(readFileSync(join(s.dir, "migration.json"), "utf8"));

/** Each recorded input, routed again, gives the decisions that were carried out. */
function same(decisions: string[]) {
  const again = asked.map((line) => runNameOf(runRoute(JSON.parse(line))));
  expect(again.length).toBeGreaterThanOrEqual(decisions.length);
  expect(again.filter((d) => !/^(wait|stop) /.test(d))).toEqual(decisions);
}

describe("replay", () => {
  it("takes a run of two pages to done, a person answering in between, and its record gives the same decisions", async () => {
    twoPages();
    // `/` is measured below target, triaged and fixed; `/b` is at target at once; `/` again after the merge.
    s.scores.splice(0, 1, 71, 100, 100);

    const first = await run();
    expect(first.decisions).toEqual(["page / #1", "page /b #1", "close /b"]);
    same(first.decisions);
    // The hub merges nothing: `/` waits for a person, `/b` was closed meanwhile, and the run waits.
    expect(first).toMatchObject({ end: "waiting", why: "answer", questions: ["q-router-1"] });
    expect(readQuestions(s.dir)[0]).toMatchObject({ step: "merge", page: "/" });
    // `/b` was closed last, and the run stands on the page still open.
    expect(state().currentPage).toBe("/");

    s.github.merged();
    answer("q-router-1", "done");
    asked.length = 0;
    const second = await run();
    // Every page closed: the round's verification, and its pass moves the run to go-live, up to the hand-over.
    expect(second.decisions).toEqual([...["page / #2", "close /", "verification #1"], ...GO_LIVE]);
    same(second.decisions);
    expect(second).toMatchObject({ end: "waiting", questions: ["q-go-live-2"] });

    answer("q-go-live-2", "done");
    const last = await run();
    expect(last.decisions).toEqual(["go-live #2", "phase done"]);
    expect(last).toMatchObject({ end: "stop", why: "done" });
    expect(state().phase).toBe("done");

    // Every decision is on record with its reason, and the lease is free again.
    const ledger = readJsonl<{ type: string; reason?: string }>(
      join(s.dir, "steps", `${first.runId}.jsonl`),
    ).filter((l) => l.type === "router-decision");
    expect(ledger.length).toBeGreaterThanOrEqual(first.decisions.length);
    expect(ledger.every((l) => l.reason)).toBe(true);
    expect(() => readFileSync(runLease(s.dir))).toThrow();
  });
});

describe("the go-live list", () => {
  it("is written at the run's next step, and the tag manager's card is on the queue before the first page", async () => {
    twoPages();
    s.scores.splice(0, 1, 71, 100, 100);
    writeFileSync(
      join(s.dir, "inventory.json"),
      JSON.stringify({
        ...{
          version: 1,
          finishedAt: "2027-01-01T00:00:00Z",
          status: "complete",
          kinds: { home: { read: 1 } },
        },
        ...{ routes: [], sections: [], attention: [] },
        apps: [
          {
            vendor: "gtm",
            hosts: [
              {
                host: "www.googletagmanager.com",
                kind: "script",
                url: "https://www.googletagmanager.com/gtm.js?id=GTM-ABC123",
              },
            ],
          },
        ],
      }),
    );
    const first = await run();
    // No decision of its own: the run goes as it did.
    expect(first.decisions).toEqual(["page / #1", "page /b #1", "close /b"]);
    const items = JSON.parse(readFileSync(join(s.dir, "qa", "checklist.json"), "utf8")).items;
    expect(items.map((i: { id: string }) => i.id)).toEqual([
      "golive-tag-manager",
      "golive-indexing",
      "golive-speed",
      "golive-deco-analytics",
    ]);
    expect(
      state().queue.filter((c: { id: string }) => c.id === "golive-tag-manager"),
    ).toMatchObject([{ page: "/", from: "go-live-list" }]);
  });
});

describe("the candidate's URL", () => {
  it("parks for it when nothing recorded it, and records the address a person answers", async () => {
    twoPages({ parity: { target: 95 } });
    s.scores.splice(0, 1, 100, 100);
    const first = await run();
    expect(first.decisions).toEqual(["park run: candidate"]);
    expect(first).toMatchObject({ end: "waiting", why: "answer" });
    const [q] = readQuestions(s.dir);
    expect(q).toMatchObject({ blocks: "run: candidate", status: "open" });

    answer(q?.id as string, "https://cand.example.com");
    const second = await run();
    expect(second.decisions.slice(0, 2)).toEqual([
      "candidate https://cand.example.com/",
      "page / #1",
    ]);
    expect(state().parity).toEqual({ target: 95, preview: "https://cand.example.com/" });
  });
});

describe("the owner's task, from the inbox to the agents that do and judge it", () => {
  const START = [
    ...["page / #1", "close /", "page /b #1", "close /b"],
    ...["owner-tasks #1", "reopen /b", "round 1 [/b]", "page /b #1"],
  ];
  /** Both pages at target, one task sent; what the run decided, and the agents it sent. */
  async function sent() {
    s.scores.splice(0, 1, 100);
    const text = "Deixe o botão da vitrine verde";
    const { id } = appendTask(s.dir, text, "web", { page: "/b" });
    const out = await run({
      steps: {
        "owner-tasks": (signal) => runOwnerTasks({ dir: s.dir, signal }, { parity: s.deps.parity }),
      },
    });
    const jobs = s.tasks.flatMap((t) => ("agent" in t.job ? [t.job] : []));
    for (const j of jobs) expect(j.prompt).toContain("## The owner asked for this");
    const task = readTasks(s.dir).tasks.find((t) => t.id === id);
    return { out, task, agents: jobs.map((j) => j.agent) };
  }

  it("already as asked: QA says so, and the task ends with that reason", async () => {
    twoPages();
    s.github.find = async () => null;
    s.agents.fixer = [() => 'PARITY_RESULT: {"ok": true, "files_changed": []}'];
    const { out, task, agents } = await sent();
    expect(out.decisions).toEqual([...START, "close /b", "verification #1", ...GO_LIVE]);
    expect(agents).toEqual(["fixer", "qa"]);
    expect(task).toMatchObject({ status: "done", reason: expect.stringContaining("já está") });
  });

  it("a change: the reviewer and QA judge it, and a page at its target does not close over it", async () => {
    twoPages();
    const { out, task, agents } = await sent();
    // The merge waits for a person here: the page stays open, whatever it measures, and so does the task.
    expect(out.decisions).toEqual(START);
    expect(out.end).toBe("waiting");
    expect(agents).toEqual(["fixer", "reviewer", "qa"]);
    expect(s.called.map((a) => a[0])).not.toContain("heatmap");
    expect(task?.status).toBe("queued");
  });
});

describe("pages in sequence", () => {
  const planNow = () => JSON.parse(readFileSync(join(s.dir, "migration-plan.json"), "utf8"));
  const events = (type: string) =>
    readJsonl<Record<string, unknown>>(join(s.dir, "events.jsonl")).filter((e) => e.type === type);

  it("a page a measurement shows production has and the plan lacks is added, and worked in the same run", async () => {
    twoPages();
    s.scores.splice(0, s.scores.length, 100);
    const measuring = s.commands.run?.[0] as (a: string[]) => { exit: number };
    let first = true;
    s.commands.run = [
      (args) => {
        const r = measuring(args);
        if (!first) return r;
        first = false;
        const file = "runs/p-1/report.json";
        const report = JSON.parse(readFileSync(join(s.dir, file), "utf8"));
        const gone = {
          ...{ id: "nav:broken:/stores", severity: "high", category: "functional", page: "/::mobile" },
          ...{ check: "nav-links-health", waitsFor: "/stores" },
          summary: 'Link de nav "/stores" retornou HTTP 404 no candidato (prod: 200) — regressão',
        };
        s.put(file, { ...report, issues: [gone] });
        return r;
      },
    ];
    const before = planNow().pages.map((p: { path: string }) => p.path);
    const out = await run();
    expect(events("plan-page-added")).toMatchObject([{ page: "/stores", runId: "p-1" }]);
    expect(planNow().pages.map((p: { path: string }) => p.path)).toEqual([...before, "/stores"]);
    expect(out.decisions).toContain("page /stores #1");
    expect(out.decisions.indexOf("page /stores #1")).toBeLessThan(
      out.decisions.indexOf("verification #1"),
    );
  });

  it("writes a page done with its measurement, moves the milestone on once it is verified, and reopens a page a later run has below target", async () => {
    twoPages({
      activeMilestone: "first",
      milestones: [
        { id: "first", name: "First", pages: ["/b"], flows: [] },
        { id: "second", name: "Second", pages: ["/"], flows: [] },
      ],
    });
    s.scores.splice(0, 1, 100, 100);
    const before = planNow();
    const out = await run();
    expect(out.decisions).toEqual([
      ...["page /b #1", "close /b", "verification #1", "advance second"],
      ...["page / #1", "close /", "verification #1"],
      ...GO_LIVE,
    ]);

    // Only the rows' status and `closed`, and the component's measurement, changed: merged into, not written anew.
    const after = planNow();
    const verified = expect.objectContaining({ verdict: "pass", page: "/b" });
    const components = before.components.map((c: object) => ({ ...c, verified }));
    expect(components).toHaveLength(1);
    expect({ ...after, pages: [] }).toEqual({ ...before, pages: [], components });
    expect(after.pages).toHaveLength(2);
    for (const [i, row] of after.pages.entries()) {
      const { status, closed, ...rest } = row;
      const { status: was, ...kept } = before.pages[i];
      expect([was, rest]).toEqual(["code", kept]);
      expect(status).toBe("done");
      expect(closed).toMatchObject({ score: 100, target: 95, by: out.runId, from: "code" });
      expect(closed.run).toMatch(/^p-/);
    }
    const closes = events("page-closed");
    expect(closes.map((e) => [e.page, e.next])).toEqual([
      ["/b", "/"],
      ["/", null],
    ]);
    // The milestone moves on its verification, never on its last page closing, and the round with it.
    expect(events("milestone-change").map((e) => [e.from, e.to, e.reason])).toEqual([
      ["first", "second", "verified"],
    ]);
    expect(events("verify-round-start").map((e) => e.key)).toEqual(["r0:first", "r1:second"]);
    expect(
      events("status")
        .filter((e) => e.kind === "page")
        .map((e) => [e.name, e.to]),
    ).toEqual([
      ["/b", "done"],
      ["/", "done"],
    ]);
    expect(state()).toMatchObject({ currentPage: null, activeMilestone: "second", round: 1 });

    // Back in the fix loop in a later round, a later run measures `/` below its target: the page is reopened,
    // said, and worked again.
    const st = state();
    s.put("migration.json", { ...st, phase: "fix", round: 2 });
    emitEvent(s.dir, "phase-change", { phase: "fix" });
    measure("z-later", "/", 70);
    s.scores.splice(0, s.scores.length, 100);
    const again = await run();
    // Its loop takes that measurement as the page's: triaged, fixed, and its merge waits for a person.
    expect(again.decisions).toEqual(["reopen /", "page / #2"]);
    expect(again.questions).toContain("q-router-2");
    expect(events("page-reopened")).toEqual([
      expect.objectContaining({ page: "/", run: "z-later", score: expect.any(Number), target: 95 }),
    ]);
    const row = planNow().pages.find((p: { path: string }) => p.path === "/");
    expect(row).toMatchObject({
      status: "code",
      closed: { reopened: { run: "z-later", to: "code" } },
    });
    expect(state().currentPage).toBe("/");
  });
});

describe("pages side by side", () => {
  const PATHS = ["/", "/b", "/c"];
  const HUB_MERGES = {
    ...{ mode: "autonomous", confirmedAt: "2026-01-01T00:00:00.000Z", decisions: "delegated" },
    contract: { merge: { by: "hub", repo: "acme/store", base: "trunk" } },
  };
  const log = (type: string) =>
    readJsonl<Record<string, unknown>>(join(s.dir, "events.jsonl")).filter((e) => e.type === type);

  /** `n` pages with two cards each, every card on a component and a PR of its own, merged by the hub. */
  function busy(n: number, maxParallel: number) {
    const paths = PATHS.slice(0, n);
    const ids = paths.flatMap((_, i) => [`C-${i}a`, `C-${i}b`]);
    s = site(
      {
        ...{ budget: { fixRounds: 3, maxParallel }, autonomy: HUB_MERGES },
        queue: ids.map((id) => card(id, { page: paths[Number(id[2])], component: `Part-${id}` })),
      },
      paths,
    );
    const plan = JSON.parse(readFileSync(join(s.dir, "migration-plan.json"), "utf8"));
    const [shelf] = plan.components;
    plan.components = ids.map((id) => ({ ...shelf, name: `Part-${id}`, file: `src/${id}.tsx` }));
    s.put("migration-plan.json", plan);

    const now = { agents: 0, merges: 0, measures: 0 };
    const seen = { agents: 0, merges: 0, measures: 0, mergeUnderMeasure: 0, together: new Set() };
    /** What is counted while it runs, for as long as a real one is seen by the other loop. */
    const during = async <T>(what: keyof typeof now, f: () => Promise<T>): Promise<T> => {
      now[what]++;
      seen[what] = Math.max(seen[what], now[what]);
      if (now.merges && now.measures) seen.mergeUnderMeasure++;
      await delay(25);
      return f().finally(() => now[what]--);
    };
    const branches: string[] = [];
    const pr = (branch: string) => {
      if (!branches.includes(branch)) branches.push(branch);
      return branches.indexOf(branch) + 1;
    };
    const sha = (i: number) => String(i).repeat(40);
    const real = s.deps;
    const working = new Map<string, string>();
    const written = new Set<string>();
    const reads = { m: 0 };
    const deps: PageLoopDeps = {
      ...real,
      worker: {
        ...real.worker,
        run: (t, o) => {
          if ("argv" in t.job) return real.worker.run(t, o);
          working.set(t.id, t.job.task?.page ?? "");
          if (t.branch) written.add(t.branch);
          const on = new Set(working.values());
          if (on.size > 1) for (const x of on) seen.together.add(x);
          return during("agents", () =>
            o.signal.aborted
              ? Promise.resolve({ status: "aborted" as const, reason: "stopped" })
              : real.worker.run(t, o),
          ).finally(() => working.delete(t.id));
        },
      },
      github: {
        ...s.github,
        find: async (branch) => (written.has(branch) ? pr(branch) : null),
        head: async (n) => ({ branch: branches[n - 1] as string, sha: sha(n) }),
      },
      merger: {
        read: async (_, n) => ({
          ...{ repo: "acme/store", base: "trunk", head: sha(n), state: "open" as const },
          ...{ mergeable: true, defaultBranch: "main", checks: [] },
        }),
        merge: (_, n) => during("merges", async () => void n),
      },
      parity: (args, signal, o) =>
        args[0] !== "run"
          ? real.parity(args, signal, o)
          : during("measures", async () => {
              measure(`p-${++reads.m}`, args[args.indexOf("--pages") + 1] as string, 100);
              return { exit: 1, out: "{}" };
            }),
    };
    return {
      seen,
      go: (signal?: AbortSignal) =>
        run(
          {
            page: (page, sig) => runPageLoop({ dir: s.dir, page, signal: sig }, deps),
            input: (dir, o) => loadRunInput(dir, { ...o, capacity: () => decideCapacity(ROOMY) }),
          },
          signal,
        ),
    };
  }
  /** The most page loops open at once, in the order the log has them. */
  const openAtOnce = () => {
    let open = 0;
    return readJsonl<{ type: string }>(join(s.dir, "events.jsonl")).reduce((most, e) => {
      if (e.type === "page-loop-start") open++;
      if (e.type === "page-loop-end") open--;
      return Math.max(most, open);
    }, 0);
  };

  it("works two pages at once, merges one at a time and never under a measurement, and closes both", async () => {
    const { go, seen } = busy(2, 4);
    const out = await go();
    expect(out.decisions.slice(0, 2)).toEqual(["page / #1", "page /b #1"]);
    expect(openAtOnce()).toBe(2);
    expect([...seen.together].sort()).toEqual(["/", "/b"]);
    expect(seen).toMatchObject({ merges: 1, measures: 1, mergeUnderMeasure: 0 });
    expect(log("hub-merged")).toHaveLength(4);
    // The verification came once both were closed, after the last page loop's end.
    expect(log("page-closed").map((e) => e.page)).toHaveLength(2);
    expect(out.decisions.indexOf("verification #1")).toBeGreaterThan(
      Math.max(out.decisions.indexOf("close /"), out.decisions.indexOf("close /b")),
    );
    same(out.decisions);
    expect(readQuestions(s.dir).filter((q) => q.phase === "router")).toEqual([]);
  });

  it("holds the run's agents to their limit over every page", async () => {
    const { go, seen } = busy(3, 2);
    await go();
    expect(seen.agents).toBe(2);
    // No more pages than agents: a third one would only wait.
    expect(openAtOnce()).toBe(2);
    expect(log("page-closed")).toHaveLength(3);
  });

  it("with one place for an agent, works one page at a time as before", async () => {
    const { go } = busy(2, 1);
    const out = await go();
    expect(openAtOnce()).toBe(1);
    expect(out.decisions.slice(0, 4)).toEqual(["page / #1", "close /", "page /b #1", "close /b"]);
  });

  it("a pause ends every page, each on record, before the run gives its lease back", async () => {
    const { go, seen } = busy(2, 4);
    const stop = new AbortController();
    const watch = setInterval(() => {
      if (seen.together.size > 1) stop.abort(new Error("paused by a person"));
    }, 5);
    const out = await go(stop.signal).finally(() => clearInterval(watch));
    expect(out).toMatchObject({ end: "paused", why: "stopped" });
    const order = readJsonl<{ type: string; why?: string }>(join(s.dir, "events.jsonl"));
    const ends = order.filter((e) => e.type === "page-loop-end");
    expect(ends.map((e) => e.why)).toEqual(["stopped", "stopped"]);
    expect(order.findIndex((e) => e.type === "run-loop-end")).toBeGreaterThan(
      order.indexOf(ends[1] as (typeof order)[number]),
    );
    expect(existsSync(runLease(s.dir))).toBe(false);
  });
});

describe("killed at any point", () => {
  it("goes on from its record after a stop in the middle of a page", async () => {
    twoPages();
    s.scores.splice(0, 1, 71, 100);
    const stop = new AbortController();
    const fixer = s.agents.fixer?.[0] as NonNullable<typeof s.agents.fixer>[number];
    s.agents.fixer = [
      (i) => {
        stop.abort(new Error("killed"));
        return fixer(i);
      },
    ];
    const cut = await run({}, stop.signal);
    expect(cut).toMatchObject({ end: "paused", why: "stopped" });
    expect(cut.decisions).toEqual(["page / #1"]);

    s.agents.fixer = [fixer];
    const more = await run();
    // The same page again, from where its own record stops, then the next one.
    expect(more.decisions).toEqual(["page / #2", "page /b #1", "close /b"]);
  });

  it("runs again a page whose loop died without writing its end", async () => {
    s = site({}, ["/"]);
    s.scores.splice(0, 1, 100);
    emitEvent(s.dir, "page-loop-start", { page: "/", id: "loop-dead", by: "gone" });
    const out = await run();
    expect(out.decisions).toEqual([...["page / #2", "close /", "verification #1"], ...GO_LIVE]);
  });
});

/**
 * The real page loop, whose agents are refused by the account's limit while `limited.on`. `resetAt`: what the
 * refusal says about the reset, as the pool or the SDK would.
 */
function limitedPages(limited: { on: boolean; resetAt?: string }): RunLoopDeps["page"] {
  const real = s.deps.worker;
  const worker: typeof real = {
    ...real,
    run: async (t, o) => {
      if (!limited.on || "argv" in t.job) return real.run(t, o);
      const e = { agent: `parity:${t.job.agent}`, id: t.id, source: "dispatch" };
      emitEvent(s.dir, "agent-start", { ...e, page: t.job.task?.page });
      emitEvent(s.dir, "agent-stop", { ...e, ok: false, status: "limited", limit: "usage" });
      return {
        ...{ status: "limited" as const, limit: "usage" as const, reason: "the limit" },
        ...(limited.resetAt ? { resetAt: limited.resetAt } : {}),
      };
    },
  };
  return (page, signal) => runPageLoop({ dir: s.dir, page, signal }, { ...s.deps, worker });
}

describe("the usage limit", () => {
  const HOUR = 3_600_000;
  /** A clock that moves `step` at every reading: hours pass in a test that naps milliseconds. */
  const ticking = (step: number, from = Date.now()) => {
    const c = { t: from, now: () => (c.t += step) };
    return c;
  };
  const waits = () =>
    readJsonl<{ type: string; for?: string; until?: string }>(join(s.dir, "events.jsonl")).filter(
      (e) => e.type === "run-loop-wait",
    );

  it("waits through it with the lease held, says until when, and goes on by itself at the probe", async () => {
    twoPages();
    s.scores.splice(0, 1, 71, 100, 100);
    const limited = { on: true };
    const real = limitedPages(limited);
    const clock = ticking(5 * 60_000);
    const at: number[] = [];
    const page: RunLoopDeps["page"] = async (p, signal) => {
      at.push(clock.t);
      const out = await real(p, signal);
      // The account is free again from the next probe on; nobody starts anything by hand.
      limited.on = false;
      return out;
    };
    let held = 0;
    const out = await run({
      page,
      now: () => {
        // Every reading of the clock while it waits is made with the run's lease on disk.
        if (at.length === 1) held += Number(!!readFileSync(runLease(s.dir), "utf8"));
        return clock.now();
      },
    });
    expect(out.decisions).toEqual(["page / #1", "page / #2", "page /b #1", "close /b"]);
    expect(held).toBeGreaterThan(1);
    const said = waits();
    expect(said).toHaveLength(1);
    expect(said[0]).toMatchObject({ for: "limit" });
    // Not before the time it said: the probe is the first page loop at or after it.
    expect(at[1]).toBeGreaterThanOrEqual(Date.parse(said[0]?.until as string));
  });

  it("waits until the reset time the refusal gave, not the probe", async () => {
    twoPages();
    s.scores.splice(0, 1, 71, 100, 100);
    const resetAt = new Date(Date.now() + 2 * HOUR).toISOString();
    const limited = { on: true, resetAt };
    const real = limitedPages(limited);
    const clock = ticking(10 * 60_000);
    const at: number[] = [];
    const page: RunLoopDeps["page"] = (p, signal) => {
      at.push(clock.t);
      limited.on = at.length === 1;
      return real(p, signal);
    };
    const out = await run({ page, now: clock.now });
    expect(out.decisions.slice(0, 2)).toEqual(["page / #1", "page / #2"]);
    expect(waits()[0]?.until).toBe(resetAt);
    expect(at[1]).toBeGreaterThanOrEqual(Date.parse(resetAt));
  });

  it("killed while it waits, goes on correctly when started again", async () => {
    twoPages();
    s.scores.splice(0, 1, 71, 100, 100);
    const resetAt = new Date(Date.now() + 2 * HOUR).toISOString();
    const limited = { on: true, resetAt };
    const page = limitedPages(limited);
    const stop = new AbortController();
    let n = 0;
    const cut = await run(
      {
        page,
        now: () => {
          if (waits().length && ++n > 2) stop.abort(new Error("killed"));
          return Date.now();
        },
      },
      stop.signal,
    );
    expect(cut).toMatchObject({ end: "paused", why: "stopped", decisions: ["page / #1"] });
    expect(() => readFileSync(runLease(s.dir))).toThrow();

    // Started again before the reset: the same time, from the same record, and nothing run.
    const early = new AbortController();
    const before = await run(
      {
        page,
        now: () => {
          if (waits().length > 1) early.abort(new Error("killed"));
          return Date.now() + HOUR;
        },
      },
      early.signal,
    );
    expect(before.decisions).toEqual([]);
    expect(waits().map((w) => w.until)).toEqual([resetAt, resetAt]);

    // Started again after it: the page goes on.
    limited.on = false;
    const past = Date.parse(resetAt) + 1;
    expect((await run({ page, now: () => past })).decisions[0]).toBe("page / #2");
  });

  it("asks a person after a dozen page loops in a row on the limit with no reset in sight", async () => {
    twoPages();
    const page = vi.fn(limitedPages({ on: true }));
    const out = await run({ page, now: ticking(10 * 60_000).now });
    expect(page).toHaveBeenCalledTimes(MAX_LIMIT_TRIES);
    expect(out).toMatchObject({ end: "waiting", why: "answer" });
    expect(readQuestions(s.dir).at(-1)).toMatchObject({ blocks: "run: limit", status: "open" });
  });
});

describe("a pause that is no limit", () => {
  it("a page loop that keeps losing its page is asked about, not run again and again", async () => {
    s = site({}, ["/"]);
    const page = vi.fn(async (p: string) => {
      const id = `loop-${page.mock.calls.length}`;
      emitEvent(s.dir, "page-loop-start", { page: p, id, by: "x" });
      emitEvent(s.dir, "page-loop-end", {
        ...{ page: p, id, end: "paused" },
        reason: "another worker took the page over",
      });
      return {} as never;
    });
    const out = await run({ page });
    expect(page).toHaveBeenCalledTimes(2);
    expect(out).toMatchObject({ end: "waiting" });
    expect(readQuestions(s.dir).at(-1)).toMatchObject({ blocks: "run: page /", status: "open" });
  });
  // A shutdown in a page loop stops this loop too: "killed at any point" covers the start after it.
});

describe("phases of steps", () => {
  /** A discovery that writes only its end, as `runDiscovery` does last. */
  const ends = (...status: Array<"discovered" | "failed">) =>
    vi.fn(async () => {
      emitEvent(s.dir, "discovery-start", { agent: "scout" });
      const st = status.shift() ?? "failed";
      emitEvent(s.dir, "discovery-end", {
        status: st,
        ...(st === "failed" ? { reason: "no PARITY_RESULT line" } : {}),
      });
    });

  it("killed during discovery, goes on from its record, and moves to the next phase once it went through", async () => {
    s = site({ phase: "discovery" }, ["/"]);
    const stop = new AbortController();
    const killed = vi.fn(async () => {
      emitEvent(s.dir, "discovery-start", { agent: "scout" });
      stop.abort(new Error("killed"));
    });
    const cut = await run({ steps: { discovery: killed } }, stop.signal);
    expect(cut).toMatchObject({ end: "paused", why: "stopped" });
    expect(cut.decisions).toEqual(["discovery #1"]);

    asked.length = 0;
    const discovery = ends("discovered");
    // The plan and the target repository, each writing only its end, as `runPlan` and `runTargetRepo` do last.
    const plan = vi.fn(async () => emitEvent(s.dir, "plan-end", { status: "planned" }));
    const golden = vi.fn(async () => emitEvent(s.dir, "golden-end", { status: "recorded" }));
    const target = vi.fn(async () => emitEvent(s.dir, "target-repo-end", { status: "ready" }));
    const template = vi.fn(async () => emitEvent(s.dir, "template-end", { status: "adopted" }));
    const conventions = vi.fn(async () =>
      emitEvent(s.dir, "conventions-end", { status: "recorded" }),
    );
    const workflows = vi.fn(async () => emitEvent(s.dir, "workflows-end", { status: "done" }));
    const transpile = vi.fn(async () =>
      emitEvent(s.dir, "transpile-end", { status: "none", next: "porting" }),
    );
    const porting = vi.fn(async () => {
      emitEvent(s.dir, "porting-start", { id: "p1" });
      emitEvent(s.dir, "porting-end", { id: "p1", end: "stop", why: "owner", reason: "no" });
    });
    const more = await run({
      steps: {
        discovery,
        plan,
        golden,
        "target-repo": target,
        template,
        conventions,
        workflows,
        transpile,
        porting,
      },
    });
    // No end on record is no discovery: it runs again, then each phase of steps in turn, up to the porting.
    expect(more.decisions).toEqual([
      "discovery #1",
      "phase reconcile",
      "plan #1",
      "golden #1",
      "phase repo-setup",
      "target-repo #1",
      "phase template-bootstrap",
      "template #1",
      "conventions #1",
      "phase workflows",
      "workflows #1",
      "phase transpile",
      "transpile #1",
      "phase porting",
      "porting #1",
    ]);
    same(more.decisions);
    const steps = [discovery, plan, golden, target, template, conventions, workflows, transpile];
    expect(steps.map((f) => f.mock.calls.length)).toEqual([1, 1, 1, 1, 1, 1, 1, 1]);
    expect(state().phase).toBe("porting");
  });

  it("ports after the preflight, builds green in its own phase, then goes on to content", async () => {
    s = site({ phase: "porting" }, ["/"]);
    let n = 0;
    // As `runPorting` records itself: a start, then an end that says everything in scope is ported.
    const porting = vi.fn(async () => {
      const id = `porting-${++n}`;
      emitEvent(s.dir, "porting-start", { id });
      // The phase moves later than its porting started, as in any real one: by the clock, not in the same tick.
      await delay(5);
      emitEvent(s.dir, "porting-end", { id, end: "stop", why: "ported", reason: "built" });
    });
    const refused = await run({ steps: { porting }, preflight: async () => "branch protected" });
    expect(refused).toMatchObject({ end: "waiting", decisions: ["porting #1"] });
    expect(porting).not.toHaveBeenCalled();
    answer(readQuestions(s.dir).find((q) => q.blocks === "run: preflight")?.id as string, "retry");

    asked.length = 0;
    const out = await run({ steps: { porting } });
    expect(out.decisions).toEqual([
      "porting #1",
      "phase build-green",
      "porting #1",
      "phase content",
      "content #1",
    ]);
    same(out.decisions);
    expect(porting).toHaveBeenCalledTimes(2);
    expect(state().phase).toBe("content");
  });

  it("waits on the question a step parked, by id, and runs it again once it is answered", async () => {
    s = site({ phase: "repo-setup" }, ["/"]);
    let q = "";
    const target = vi
      .fn(async () => emitEvent(s.dir, "target-repo-end", { status: "ready" }))
      .mockImplementationOnce(async () => {
        // As `runTargetRepo` parks it, inside the run and before its end.
        const parked = parkQuestion(s.dir, {
          code: "agent",
          kind: "hard-stop",
          phase: "repo-setup",
          question: "create it?",
          options: ["create"],
          applied: "blocked",
          blocks: "repo-setup: create-repo:acme/store",
        });
        if (!parked.ok) throw new Error(parked.error);
        q = parked.value.id;
        return emitEvent(s.dir, "target-repo-end", {
          status: "waiting",
          reason: "no repo",
          questionId: q,
        });
      });
    const first = await run({ steps: { "target-repo": target } });
    expect(first).toMatchObject({ end: "waiting", why: "answer", decisions: ["target-repo #1"] });
    expect(first.reason).toContain("no repo");
    answer(q, "create");
    const second = await run({ steps: { "target-repo": target } });
    expect(second.decisions.slice(0, 2)).toEqual(["target-repo #2", "phase template-bootstrap"]);
  });

  it("parks the preflight's refusal before a page loop writes to the target, and never passes it", async () => {
    s = site({}, ["/"]);
    const page = vi.fn(async () => ({}) as never);
    const preflight = vi.fn(async () => "main is the default branch and it is not protected");
    const out = await run({ page, preflight });
    expect(page).not.toHaveBeenCalled();
    expect(out).toMatchObject({ end: "waiting", why: "answer" });
    expect(readQuestions(s.dir)).toMatchObject([{ blocks: "run: preflight", status: "open" }]);
    // Started again with the question open: asked once, still refused, still nothing written.
    await run({ page, preflight });
    expect(readQuestions(s.dir).length).toBe(1);
    expect(page).not.toHaveBeenCalled();

    // The template copy writes to the target too.
    s.cleanup();
    s = site({ phase: "template-bootstrap" }, ["/"]);
    const template = vi.fn(async () => {});
    expect(await run({ steps: { template }, preflight })).toMatchObject({ end: "waiting" });
    expect(template).not.toHaveBeenCalled();
  });

  it("a preflight that parked the GitHub credential's question waits on it, and asks nothing of its own", async () => {
    s = site({}, ["/"]);
    const page = vi.fn(async () => ({}) as never);
    const what: string[] = [];
    const preflight = vi.fn(async (_: AbortSignal, w: string) => {
      what.push(w);
      if (!readQuestions(s.dir).some((q) => q.status === "open"))
        parkQuestion(s.dir, {
          code: "agent",
          ...{ kind: "hard-stop", phase: "run", question: "No GitHub credential." },
          ...{ options: ["retry"], applied: "blocked", blocks: "run: github credential" },
        });
      return "a organização não tem credencial do GitHub";
    });
    expect(await run({ page, preflight })).toMatchObject({ end: "waiting", why: "answer" });
    await run({ page, preflight });
    expect(page).not.toHaveBeenCalled();
    expect(what).toEqual(["page /", "page /"]);
    expect(readQuestions(s.dir)).toMatchObject([
      { blocks: "run: github credential", status: "open" },
    ]);
  });

  it("asks a person after two failed discoveries in a row, and waits for the contract without asking anyone", async () => {
    s = site({ phase: "discovery" }, ["/"]);
    const discovery = ends("failed", "failed");
    const out = await run({ steps: { discovery } });
    expect(out.decisions).toEqual(["discovery #1", "discovery #2", "park run: discovery"]);
    expect(out).toMatchObject({ end: "waiting" });
    expect(readQuestions(s.dir).at(-1)?.question).toContain("no PARITY_RESULT line");

    s.cleanup();
    s = site({ phase: "discovery", autonomy: { mode: "autonomous" } }, ["/"]);
    const none = ends();
    const wait = await run({ steps: { discovery: none } });
    expect(wait).toMatchObject({ end: "waiting", why: "contract", decisions: [] });
    expect(none).not.toHaveBeenCalled();
    expect(readQuestions(s.dir)).toEqual([]);
  });
});

describe("what the run loop says about parity itself (#606)", () => {
  /** As `runTargetRepo` parks a question inside the run and ends waiting on it. */
  const parks = (kind: "judgement" | "hard-stop") =>
    vi.fn(async () => {
      const parked = parkQuestion(s.dir, {
        code: "agent",
        ...{
          kind,
          phase: "repo-setup",
          question: "which organization?",
          options: ["acme", "other"],
        },
        ...{ applied: "blocked", blocks: "repo-setup: organization" },
      });
      if (!parked.ok) throw new Error(parked.error);
      emitEvent(s.dir, "target-repo-end", {
        status: "waiting",
        reason: "organization",
        questionId: parked.value.id,
      });
    });
  const fb = () =>
    existsSync(join(s.dir, "feedback.jsonl"))
      ? readJsonl<{ trigger: string; agent: string; evidence: string }>(
          join(s.dir, "feedback.jsonl"),
        )
      : [];
  const ended = () =>
    readJsonl<{ type: string; feedback?: number }>(join(s.dir, "events.jsonl")).filter(
      (e) => e.type === "run-loop-end",
    );

  it("records what its own steps left, at its end, once: a judgement call parked under a delegated contract", async () => {
    s = site({ phase: "repo-setup" }, ["/"]);
    const step = parks("judgement");
    const out = await run({ steps: { "target-repo": step } });
    // Floor: the step ran and parked, so there was something to read; no page loop ran to record it instead.
    expect(out.decisions).toEqual(["target-repo #1"]);
    expect(out).toMatchObject({ end: "waiting", why: "answer" });
    const got = fb();
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({ trigger: "waited-for-human", agent: "hub" });
    expect(got[0]?.evidence).toContain(String(out.questions[0]));
    expect(out.feedback).toBe(1);
    expect(ended().at(-1)?.feedback).toBe(1);
    // Started again on the same record: the signal is not recorded twice.
    expect((await run({ steps: { "target-repo": step } })).feedback).toBe(0);
    expect(fb()).toHaveLength(1);
    expect(ended()).toHaveLength(2);
  });

  it("false positive: a hard stop is the owner's to answer under any contract, and records nothing", async () => {
    s = site({ phase: "repo-setup" }, ["/"]);
    const out = await run({ steps: { "target-repo": parks("hard-stop") } });
    expect(out.decisions).toEqual(["target-repo #1"]);
    expect(out.feedback).toBe(0);
    expect(fb()).toEqual([]);
    expect(ended().at(-1)?.feedback).toBeUndefined();
  });
});

describe("what it never does", () => {
  it("carries the same decision out twice on the same record", async () => {
    s = site({}, ["/"]);
    const page = vi.fn(async () => ({}) as never);
    const out = await run({ page });
    // The page loop wrote nothing, so the record did not move: asked once, then a person.
    expect(page).toHaveBeenCalledTimes(1);
    expect(out).toMatchObject({ end: "stuck" });
    expect(readQuestions(s.dir).at(-1)).toMatchObject({ blocks: "run: loop", status: "open" });
    // Started again, it waits for that answer instead of trying once more.
    expect(await run({ page })).toMatchObject({ end: "waiting" });
    expect(page).toHaveBeenCalledTimes(1);
  });

  it("runs beside another live run loop", async () => {
    s = site({}, ["/"]);
    expect(
      claimLock(runLease(s.dir), Number.POSITIVE_INFINITY, {
        ...newRec(),
        by: "host/run-x",
      } as never),
    ).toBe(true);
    const page = vi.fn();
    const out = await run({ page });
    expect(out).toMatchObject({ end: "paused", reason: expect.stringContaining("host/run-x") });
    expect(page).not.toHaveBeenCalled();
  });

  it("skips a phase it has no code for: it asks, and the answer moves it", async () => {
    s = site({ phase: "stack-review" }, ["/"]);
    s.scores.splice(0, 1, 100);
    const page = vi.fn(pages);
    const out = await run({ page });
    expect(out.decisions).toEqual(["park run: phase stack-review"]);
    expect(page).not.toHaveBeenCalled();
    answer(out.questions[0] as string, "done");
    const more = await run({ page });
    expect(more.decisions).toEqual(["phase done"]);
  });
});

describe("the lease", () => {
  it("is free after a failure right after it was claimed: the next start in this process runs", async () => {
    twoPages();
    ledger.broken = true;
    expect(await run()).toMatchObject({ end: "failed", reason: "no ledger", decisions: [] });
    expect(() => readFileSync(runLease(s.dir))).toThrow();
    expect((await run({ page: async () => Promise.reject(new Error("ran")) })).reason).toBe("ran");
  });
});

describe("the whole run", () => {
  it("goes from discovery to done: setup, a port, the build, a page, rounds of verification and go-live, the hand-over", async () => {
    s = site({ phase: "discovery" }, ["/"]);
    const plan = JSON.parse(readFileSync(join(s.dir, "migration-plan.json"), "utf8"));
    plan.components[0].status = "pending";
    s.put("migration-plan.json", plan);
    const end = (event: string, status: string) => async () => emitEvent(s.dir, event, { status });
    let ports = 0;
    // As `runPorting` records itself; the first one lands the component, the second only builds.
    const porting = async () => {
      const id = `porting-${++ports}`;
      emitEvent(s.dir, "porting-start", { id });
      const p = JSON.parse(readFileSync(join(s.dir, "migration-plan.json"), "utf8"));
      p.components[0].status = "done";
      s.put("migration-plan.json", p);
      await delay(5);
      emitEvent(s.dir, "porting-end", { id, end: "stop", why: "ported", reason: "built" });
    };
    let loops = 0;
    // A page loop that stops at its target, with the measurement that shows it on record.
    const page: RunLoopDeps["page"] = async (path) => {
      const id = `loop-${++loops}`;
      emitEvent(s.dir, "page-loop-start", { page: path, id, by: "test" });
      measure(`m-${loops}`, path, 100);
      emitEvent(s.dir, "page-loop-end", {
        page: path,
        id,
        end: "stop",
        why: "target",
        reason: "at 100",
      });
      const decisions: string[] = [];
      return {
        end: "stop",
        why: "target",
        reason: "at 100",
        questions: [],
        decisions,
        kept: [],
        loopId: id,
      };
    };
    // The commands the go-live runs: the benchmark has `/` slower on the candidate in round 1 only; the sweep,
    // drift and the perf evidence find nothing; readiness passes with the cutover.
    let reports = 0;
    const report = (r: object, extra: Record<string, object> = {}) => {
      const id = `g-${++reports}`;
      s.put(`runs/${id}/report.json`, { timestamp: new Date().toISOString(), ...r });
      for (const [f, v] of Object.entries(extra)) s.put(`runs/${id}/${f}`, v);
    };
    const timed = (ms: number) => ({
      ...{ step: "home-load", ms, ok: true },
      spread: { minMs: ms - 10, maxMs: ms + 10, samples: 3 },
    });
    const commands: PageLoopDeps["parity"] = async (args) => {
      const verb = args[0];
      if (verb === "drift")
        return {
          exit: 0,
          out: JSON.stringify({
            ...{ source: "/src/acme", base: "aaaaaaa", commits: 0, files: [] },
            head: { ref: "origin/main", sha: "bbbbbbb2222222" },
          }),
        };
      if (verb === "benchmark") {
        const cand = Number(state().round) === 1 ? 1500 : 1000;
        report({
          viewports: ["mobile"],
          sides: [
            { side: "prod", viewport: "mobile", steps: [timed(1000)] },
            { side: "cand", viewport: "mobile", steps: [timed(cand)] },
          ],
        });
      } else if (verb === "sweep") report({ mode: "sweep", issues: [] });
      else if (isScenarioPass(args)) return { exit: 0, out: writeScenarioPass(args) };
      else if (verb === "vitals") report({}, { "vitals.json": { opportunities: [] } });
      else if (verb === "readiness")
        return {
          exit: 0,
          out: JSON.stringify({
            ready: true,
            items: [
              { id: "score", status: "pass" },
              { id: "cutover", status: "pass" },
            ],
          }),
        };
      else if (verb !== "qa") return { exit: 2, out: "" };
      return { exit: 0, out: verb === "qa" ? "{}" : "" };
    };
    const prs: string[][] = [];
    let open = "[]";
    const gh: Run = async (argv) => {
      prs.push(argv);
      const said = argv.slice(1, 3).join(" ");
      if (said === "repo view") return { exit: 0, out: "main\n", err: "" };
      if (said === "pr list") return { exit: 0, out: open, err: "" };
      const url = "https://github.com/acme/store/pull/9";
      open = JSON.stringify([{ number: 9, url, state: "OPEN" }]);
      return { exit: 0, out: `${url}\n`, err: "" };
    };
    // Round 0 files a card on `/` (at its target by score); round 1 passes.
    const verification = async () =>
      Number(state().round) === 0
        ? verifies({ status: "failed", cards: ["c-1"], cardPages: ["/"] })()
        : verifies()();
    const steps = {
      discovery: end("discovery-end", "discovered"),
      plan: end("plan-end", "planned"),
      golden: end("golden-end", "recorded"),
      "target-repo": end("target-repo-end", "ready"),
      template: end("template-end", "bootstrapped"),
      conventions: end("conventions-end", "recorded"),
      workflows: end("workflows-end", "done"),
      transpile: end("transpile-end", "none"),
      porting,
      verification,
      "nav-strategy": end("nav-strategy-end", "decided"),
      content: end("content-end", "skipped"),
      catalog: end("catalog-end", "skipped"),
      // The go-live's real steps, on scripted commands and GitHub.
      "go-live-sources": (signal: AbortSignal) => {
        emitEvent(s.dir, "golive-sources-start", { key: `g${Number(state().round) || 0}` });
        return runGoLiveSources({ dir: s.dir, signal }, { parity: commands });
      },
      "perf-optimization": (signal: AbortSignal) =>
        runPerfOptimization(
          { dir: s.dir, signal },
          { parity: commands, worker: s.deps.worker, github: s.deps.github, env: {} },
        ),
      "go-live": (signal: AbortSignal) =>
        runGoLive({ dir: s.dir, signal }, { parity: commands, env: {}, run: gh }),
    };
    // What a person answers for each phase the hub still has no code for, the fork after the build, and the
    // hand-over the go-live leaves to a person.
    const person: Record<string, string> = {
      "go-live: deploy": "done",
      "go-live: actions": "done",
      "go-live: dns": "done",
    };
    const decisions: string[] = [];
    let out: Awaited<ReturnType<typeof run>> | undefined;
    for (let i = 0; i < 10; i++) {
      out = await run({ page, steps });
      decisions.push(...out.decisions);
      const open = readQuestions(s.dir).filter((x) => x.status === "open");
      const known = open.filter((q) => q.blocks && person[q.blocks]);
      if (out.end !== "waiting" || !open.length || known.length < open.length) break;
      for (const q of known) answer(q.id, person[q.blocks as string] as string);
    }
    expect(decisions.length).toBeGreaterThanOrEqual(40);
    expect(decisions).toEqual([
      ...["discovery #1", "phase reconcile", "plan #1", "golden #1", "phase repo-setup"],
      ...["target-repo #1"],
      ...["phase template-bootstrap", "template #1", "conventions #1", "phase workflows"],
      ...["workflows #1", "phase transpile", "transpile #1"],
      ...["phase porting", "porting #1", "phase build-green", "porting #1"],
      ...["phase content", "content #1", "phase catalog", "catalog #1"],
      ...["phase nav-strategy", "nav-strategy #1", "phase triage"],
      // Round 0: the page closes, the verification files a card on it, and it is reopened for the card.
      ...["page / #1", "close /", "verification #1", "reopen /", "round 1 [/]"],
      // Round 1: the page's loop runs again, it closes, the round passes, and the run moves to go-live.
      ...["page / #1", "close /", "verification #1", "phase go-live"],
      // The go-live sources of round 1: the benchmark files a card on `/`, which goes back to the fix loop.
      ...["go-live-sources #1", "reopen /", "round 2 [/]", "phase fix"],
      ...["page / #1", "close /", "verification #1", "phase go-live"],
      // Round 2: every source clean, the one perf optimization, the gate, and the hand-over a person answers.
      ...["go-live-sources #1", "perf-optimization #1", "go-live #1", "go-live #2", "phase done"],
    ]);
    expect(out).toMatchObject({ end: "stop", why: "done" });
    expect(state()).toMatchObject({ phase: "done", round: 2 });
    // The go-live PR was opened once, and never merged.
    expect(prs.map((a) => a.slice(0, 3).join(" "))).toEqual([
      ...["gh repo view", "gh pr list", "gh pr create"],
      ...["gh repo view", "gh pr list"],
    ]);
    expect(ports).toBe(2);
    const row = JSON.parse(readFileSync(join(s.dir, "migration-plan.json"), "utf8"));
    expect(row.components[0].status).toBe("done");
    expect(row.pages[0].status).toBe("done");
    const reopened = readJsonl<Record<string, unknown>>(join(s.dir, "events.jsonl")).filter(
      (e) => e.type === "page-reopened",
    );
    expect(reopened).toEqual([
      expect.objectContaining({ page: "/", cards: ["c-1"] }),
      expect.objectContaining({ page: "/", cards: ["benchmark:mobile:home-load"] }),
    ]);
    expect(reopened[0]).not.toHaveProperty("score");
    const card = state().queue.find((c: { id: string }) => c.id === "benchmark:mobile:home-load");
    expect(card).toMatchObject({ page: "/", from: "benchmark", round: 1 });
  });
});

describe("porting by slices (#1078)", () => {
  const PAGES = [
    ...[{ path: "/", kind: "home", components: ["Hero"] }],
    ...[{ path: "/about", kind: "other", components: ["Text"] }],
    ...[{ path: "/c/a", kind: "plp", components: ["Grid"] }],
    ...[{ path: "/c/b", kind: "plp", components: ["Grid", "Filter"] }],
    ...[{ path: "/p/x", kind: "pdp", components: ["Buy", "Hero"] }],
  ];
  const row = (name: string, scope = "page") => ({
    ...{ name, role: name, scope, origin: "both", status: "pending", selector: `.${name}` },
  });
  /** The run from `phase`, with every step scripted: porting ports what `loadPorting` puts in its scope. */
  function sliced(phase: string) {
    s = site({ phase, milestones: [{ id: "all", name: "All", pages: ["/", "/c/a"], flows: [] }] });
    s.put("migration-plan.json", {
      ...{ url: "https://shop.example.com", timestamp: "2026-01-01T00:00:00.000Z" },
      ...{ source: { kind: "live-only", label: "x", dir: null, notes: [] } },
      ...{ target: { name: "faststore-v4" } },
      pages: PAGES.map((p) => ({ ...p, status: "pending" })),
      components: [
        row("Header", "global"),
        ...["Hero", "Text", "Grid", "Filter", "Buy"].map((n) => row(n)),
      ],
    });
    /** What happened, in order: each porting's components, each page's loop, each step between. */
    const log: string[] = [];
    let n = 0;
    const end = (type: string, status: string) => async () => {
      log.push(type.replace("-end", ""));
      emitEvent(s.dir, type, { status });
    };
    const porting = async () => {
      const id = `p${++n}`;
      const todo = loadPorting(s.dir, () => true).components.filter((c) => c.todo);
      if (todo.length) log.push(`port ${todo.map((c) => c.name).join("+")}`);
      const plan = JSON.parse(readFileSync(join(s.dir, "migration-plan.json"), "utf8"));
      for (const c of plan.components) if (todo.some((t) => t.name === c.name)) c.status = "done";
      s.put("migration-plan.json", plan);
      emitEvent(s.dir, "porting-start", { id });
      emitEvent(s.dir, "porting-end", { id, end: "stop", why: "ported", reason: "built" });
    };
    const page: RunLoopDeps["page"] = async (path) => {
      const id = `l${++n}`;
      log.push(`page ${path}`);
      emitEvent(s.dir, "page-loop-start", { page: path, id, by: "test" });
      measure(`m-${n}`, path, 100);
      const over = { end: "stop", why: "target", reason: "at 100" } as const;
      emitEvent(s.dir, "page-loop-end", { page: path, id, ...over });
      return { ...over, questions: [], decisions: [], kept: [], loopId: id };
    };
    const steps = {
      transpile: end("transpile-end", "none"),
      content: end("content-end", "skipped"),
      catalog: end("catalog-end", "skipped"),
      "nav-strategy": end("nav-strategy-end", "decided"),
      porting,
    };
    return { log, go: (signal?: AbortSignal) => run({ page, steps }, signal), porting };
  }
  const between = ["content", "catalog", "nav-strategy"];

  it("ports the shared parts and the first page, works it, then one kind of page at a time", async () => {
    const x = sliced("transpile");
    await x.go();
    expect(x.log).toEqual([
      ...["transpile", "port Header+Hero", ...between, "page /"],
      // The milestone's pages first, then the product, the listing and the rest.
      ...["port Grid", ...between, "page /c/a"],
      ...["port Buy", ...between, "page /p/x"],
      ...["port Filter", ...between, "page /c/b"],
      ...["port Text", ...between, "page /about"],
    ]);
    const slices = readJsonl(join(s.dir, "events.jsonl")).flatMap((e) =>
      e.type === "phase-change" && e.phase === "porting" ? [e.slice] : [],
    );
    expect(slices).toEqual([["/"], ["/c/a"], ["/p/x"], ["/c/b"], ["/about"]]);
    // Replayed from the recorded inputs, the same decisions.
    const again = asked.map((l) => runNameOf(runRoute(JSON.parse(l))));
    expect(again.filter((d) => d === "phase porting")).toHaveLength(5);
  });

  it("killed in the middle of a slice, goes on with that slice from its record", async () => {
    const x = sliced("transpile");
    const stop = new AbortController();
    let cut = false;
    const page = x.log.push.bind(x.log);
    x.log.push = (...a) => {
      const at = page(...a);
      // As the second slice's port ends: its build, and its page, are what is left.
      if (!cut && a[0] === "port Grid") {
        cut = true;
        stop.abort(new Error("killed"));
      }
      return at;
    };
    await x.go(stop.signal);
    expect(x.log.at(-1)).toBe("port Grid");
    await x.go();
    expect(x.log.filter((l) => /^(port|page)/.test(l))).toEqual([
      ...["port Header+Hero", "page /", "port Grid", "page /c/a", "port Buy", "page /p/x"],
      ...["port Filter", "page /c/b", "port Text", "page /about"],
    ]);
  });

  it("a migration already porting keeps its order: the milestone's pages at once, and never back to porting", async () => {
    const x = sliced("porting");
    // As the run loop recorded it before there were slices.
    emitEvent(s.dir, "phase-change", { phase: "porting", from: "transpile", by: "run-loop" });
    await x.go();
    expect(x.log).toEqual([
      ...["port Header+Hero+Grid", ...between],
      ...["page /", "page /c/a", "page /c/b", "page /p/x", "page /about"],
    ]);
  });
});

describe("the inventory beside the setup (#1066)", () => {
  const inventoryEnds = () =>
    readJsonl(join(s.dir, "events.jsonl")).filter((e) => e.type === "inventory-end");

  it("starts first, and repo-setup and the template run while it does", async () => {
    s = rig({ phase: "repo-setup" }, ["/"]);
    const order: string[] = [];
    let release = () => {};
    const held = new Promise<void>((r) => {
      release = r;
    });
    const inventory = vi.fn(async () => {
      order.push("inventory start");
      await held;
      order.push("inventory end");
      emitEvent(s.dir, "inventory-end", { status: "complete", reason: "the fixture's" });
    });
    const step = (name: string, event: string, status: string, then?: () => void) =>
      vi.fn(async () => {
        order.push(name);
        emitEvent(s.dir, event, { status });
        then?.();
      });
    // Workflows waits on a person, so the run ends there; the inventory is released only by the last setup step.
    const workflows = vi.fn(async () => {
      const q = parkQuestion(s.dir, {
        code: "agent",
        ...{ kind: "hard-stop", phase: "workflows", question: "deploy?", options: ["ok"] },
        ...{ applied: "blocked", blocks: "workflows: deploy" },
      });
      if (!q.ok) throw new Error(q.error);
      emitEvent(s.dir, "workflows-end", {
        status: "waiting",
        reason: "deploy",
        question: q.value.id,
      });
    });
    const out = await run({
      steps: {
        inventory,
        "target-repo": step("target-repo", "target-repo-end", "ready"),
        template: step("template", "template-end", "bootstrapped"),
        conventions: step("conventions", "conventions-end", "recorded", release),
        workflows,
      },
    });
    expect(out.decisions.slice(0, 5)).toEqual([
      "inventory #1",
      "target-repo #1",
      "phase template-bootstrap",
      "template #1",
      "conventions #1",
    ]);
    // Beside, not before: both setup steps ran while the inventory was still running.
    expect(order.indexOf("inventory start")).toBe(0);
    expect(order.indexOf("target-repo")).toBeLessThan(order.indexOf("inventory end"));
    expect(order.indexOf("template")).toBeLessThan(order.indexOf("inventory end"));
    expect(inventory).toHaveBeenCalledTimes(1);
    // The loop ended with its end on record, so the next one reads it as done.
    expect(out.end).toBe("waiting");
    expect(inventoryEnds()).toHaveLength(1);
    // Each step's start is on the log, before its end: what the first screen times the setup by (#1075).
    const log = readJsonl(join(s.dir, "events.jsonl"));
    const starts = log.filter((e) => e.type === "run-step-start");
    expect(starts.map((e) => e.step)).toEqual([
      "inventory",
      "target-repo",
      "template",
      "conventions",
      "workflows",
    ]);
    for (const e of starts) expect(e).toMatchObject({ id: out.runId, attempt: 1 });
    const at = (pred: (e: Record<string, unknown>) => boolean) => log.findIndex(pred);
    expect(at((e) => e.type === "run-step-start" && e.step === "template")).toBeLessThan(
      at((e) => e.type === "template-end"),
    );
  });

  it("the plan starts after it, and the target repository is set up before its end", async () => {
    s = rig({ phase: "reconcile" }, ["/"]);
    const order: string[] = [];
    let release = () => {};
    const held = new Promise<void>((r) => {
      release = r;
    });
    const step = (name: string, event: string, status: string, then?: () => void) => async () => {
      order.push(name);
      emitEvent(s.dir, event, { status });
      then?.();
    };
    const out = await run({
      steps: {
        inventory: async () => {
          await held;
          await step("inventory", "inventory-end", "complete")();
        },
        "target-repo": step("target-repo", "target-repo-end", "ready", release),
        plan: step("plan", "plan-end", "planned"),
        golden: step("golden", "golden-end", "recorded"),
        template: step("template", "template-end", "failed"),
      },
    });
    expect(order.slice(0, 4)).toEqual(["target-repo", "inventory", "plan", "golden"]);
    expect(out.decisions.slice(0, 6)).toEqual([
      ...["inventory #1", "target-repo #1", "plan #1", "golden #1"],
      ...["phase repo-setup", "phase template-bootstrap"],
    ]);
  });

  it("triage waits for it: no page is worked before its end", async () => {
    s = rig({}, ["/"]);
    const order: string[] = [];
    const inventory = vi.fn(async () => {
      await delay(30);
      order.push("inventory end");
      emitEvent(s.dir, "inventory-end", {
        status: "partial",
        left: 4,
        reason: "partial: the time bound",
      });
    });
    const preflight = vi.fn(async () => {
      order.push("page preflight");
      return "stop here";
    });
    const out = await run({ steps: { inventory }, preflight });
    expect(out.decisions).toEqual(["inventory #1", "page / #1"]);
    expect(order).toEqual(["inventory end", "page preflight"]);
    const waits = readJsonl(join(s.dir, "steps", `${out.runId}.jsonl`)).filter(
      (e) => e.type === "router-decision" && (e.decision as { do?: string })?.do === "wait",
    );
    expect(waits.length).toBeGreaterThan(0);
    expect(JSON.stringify(waits[0])).toContain("needs the inventory");
  });

  it("a failed inventory is tried once more, then stops the run before triage with its reason", async () => {
    s = rig({}, ["/"]);
    const inventory = vi.fn(async () => {
      emitEvent(s.dir, "inventory-end", { status: "failed", reason: "no route could be read" });
    });
    const page = vi.fn(async () => ({}) as never);
    const out = await run({ steps: { inventory }, page });
    expect(inventory).toHaveBeenCalledTimes(2);
    expect(page).not.toHaveBeenCalled();
    expect(out).toMatchObject({ end: "waiting", why: "answer" });
    const q = readQuestions(s.dir).find((x) => x.blocks === "run: inventory");
    expect(q?.question).toContain("no route could be read");
  });

  it("a step that throws is written as a failed end, never waited on for ever", async () => {
    s = rig({ phase: "repo-setup" }, ["/"]);
    const inventory = vi.fn(async () => {
      throw new Error("boom");
    });
    const target = vi.fn(async () => {
      emitEvent(s.dir, "target-repo-end", { status: "waiting", reason: "stop here" });
    });
    await run({ steps: { inventory, "target-repo": target } });
    expect(inventoryEnds()).toMatchObject([{ status: "failed", reason: "boom" }]);
    // Nothing stopped the run: a failure is a failure.
    const all = readJsonl<{ type: string }>(join(s.dir, "events.jsonl"));
    expect(all.filter((e) => e.type === "run-step-start").length).toBeGreaterThan(0);
    expect(all.filter((e) => e.type === "run-step-paused")).toEqual([]);
  });
});

describe("production's recording beside the setup (#908)", () => {
  /** A step of known duration that records its own span, then its end. */
  const spans = new Map<string, { from: number; to: number }>();
  const timed =
    (name: string, event: string, status: string, ms: number | (() => boolean)) =>
    async (signal: AbortSignal) => {
      const from = performance.now();
      if (typeof ms === "number") await delay(ms, undefined, { signal }).catch(() => {});
      // Until what must run beside it has run, however slow the machine is; the cap ends a loop that never gets there.
      else
        for (let i = 0; i < 1_000 && !signal.aborted && !ms(); i++)
          await delay(10, undefined, { signal }).catch(() => {});
      spans.set(name, { from, to: performance.now() });
      emitEvent(
        s.dir,
        event,
        signal.aborted ? { status: "failed", reason: "stopped" } : { status },
      );
    };
  const portingAt: number[] = [];
  const porting = async () => {
    portingAt.push(performance.now());
    emitEvent(s.dir, "porting-start", { id: "p1" });
    emitEvent(s.dir, "porting-end", { id: "p1", end: "stop", why: "owner", reason: "no" });
  };
  const setup = (golden: number | (() => boolean)) => ({
    plan: timed("plan", "plan-end", "planned", 1),
    golden: timed("golden", "golden-end", "recorded", golden),
    "target-repo": timed("target-repo", "target-repo-end", "ready", 1),
    template: timed("template", "template-end", "bootstrapped", 40),
    conventions: timed("conventions", "conventions-end", "recorded", 40),
    workflows: timed("workflows", "workflows-end", "done", 40),
    transpile: timed("transpile", "transpile-end", "transpiled", 40),
    scaffold: timed("scaffold", "scaffold-end", "done", 40),
    porting,
  });
  const log = () => readJsonl(join(s.dir, "events.jsonl"));
  /** What the router answered to each input the loop gave it, waits included. */
  const routed = () => asked.map((line) => runRoute(JSON.parse(line)));
  /** The router said `what` waits: a recording that lasts until then, not a number of ms a busy machine overruns. */
  const waitsFor = (what: string) =>
    routed().some((d) => d.do === "wait" && d.reason.startsWith(`${what} waits`));
  const full = () => ({ ...decideCapacity(FULL), advice: "" });
  beforeEach(() => {
    spans.clear();
    portingAt.length = 0;
  });

  // Changed on purpose: porting waited for the recording's end. A porter builds from the plan's capture, so with room it
  // runs beside the recording now; what judges a page waits for it (run-router.test.ts, "porting beside it").
  it("the template, conventions, workflows and porting run while it records", async () => {
    s = site({ phase: "reconcile" }, ["/"]);
    const out = await run({
      steps: setup(() => portingAt.length > 0),
      input: (d, o) => loadRunInput(d, { ...o, capacity: () => decideCapacity(ROOMY) }),
    });
    expect(out.decisions.slice(0, 10)).toEqual([
      ...["plan #1", "golden #1", "phase repo-setup", "target-repo #1"],
      ...["phase template-bootstrap", "template #1", "conventions #1", "phase workflows"],
      ...["workflows #1", "phase transpile"],
    ]);
    const g = spans.get("golden") as { from: number; to: number };
    for (const step of ["template", "conventions", "workflows"]) {
      const x = spans.get(step) as { from: number; to: number };
      // Side by side: each setup step ran inside the recording's span.
      expect(x.from, step).toBeGreaterThan(g.from);
      expect(x.to, step).toBeLessThan(g.to);
    }
    expect(portingAt).toHaveLength(1);
    expect(portingAt[0]).toBeLessThan(g.to);
    expect(out.decisions).toContain("porting #1");
    // Two steps started and neither ended: what the first screen draws as two running.
    const at = (pred: (e: Record<string, unknown>) => boolean) => log().findIndex(pred);
    expect(at((e) => e.type === "run-step-start" && e.step === "template")).toBeLessThan(
      at((e) => e.type === "golden-end"),
    );
  });

  it("porting waits for it where no computer has room, says why, and runs beside it on a joined computer's", async () => {
    s = site({ phase: "reconcile" }, ["/"]);
    await run({
      steps: setup(() => waitsFor("porting")),
      input: (d, o) => loadRunInput(d, { ...o, capacity: full, joined: () => 0 }),
    });
    const g = spans.get("golden") as { from: number; to: number };
    expect(portingAt).toHaveLength(1);
    expect(portingAt[0]).toBeGreaterThanOrEqual(g.to);
    const why = routed().filter((d) => d.do === "wait" && d.reason.startsWith("porting waits"));
    expect(why.length).toBeGreaterThanOrEqual(1);
    expect(why[0]?.reason).toContain(
      "no computer has room for both (0 slot(s), limited by memory)",
    );

    s.cleanup();
    s = site({ phase: "reconcile" }, ["/"]);
    spans.clear();
    portingAt.length = 0;
    await run({
      steps: setup(() => portingAt.length > 0),
      input: (d, o) => loadRunInput(d, { ...o, capacity: full, joined: () => 1 }),
    });
    expect(portingAt).toHaveLength(1);
    expect(portingAt[0]).toBeLessThan((spans.get("golden") as { to: number }).to);
  });

  it("with no room for both, the transpiler's install and the scaffold's build wait for it, and say why", async () => {
    s = site(
      {
        phase: "reconcile",
        source: { prodUrl: "https://shop.example.com", kind: "deco-fresh" },
        target: { repo: "acme/store", branch: "trunk", platform: "tanstack-deco" },
      },
      ["/"],
    );
    await run({
      steps: setup(() => waitsFor("transpile")),
      input: (d, o) => loadRunInput(d, { ...o, capacity: full }),
    });
    const g = spans.get("golden") as { from: number; to: number };
    expect(spans.get("template")?.to).toBeLessThan(g.to);
    // In sequence: the install and the build only after the recording.
    expect(spans.get("transpile")?.from).toBeGreaterThanOrEqual(g.to);
    expect(spans.get("scaffold")?.from).toBeGreaterThanOrEqual(g.to);
    const why = routed().filter((d) => d.do === "wait" && d.reason.startsWith("transpile waits"));
    expect(why.length).toBeGreaterThanOrEqual(1);
    expect(why[0]?.reason).toContain(
      "no room on this machine for both (0 slot(s), limited by memory)",
    );
  });

  it("with room, they run beside it", async () => {
    s = site(
      {
        phase: "reconcile",
        source: { prodUrl: "https://shop.example.com", kind: "deco-fresh" },
        target: { repo: "acme/store", branch: "trunk", platform: "tanstack-deco" },
      },
      ["/"],
    );
    await run({
      steps: setup(() => spans.has("scaffold")),
      input: (d, o) => loadRunInput(d, { ...o, capacity: () => decideCapacity(ROOMY) }),
    });
    const g = spans.get("golden") as { from: number; to: number };
    expect(spans.get("transpile")?.to).toBeLessThan(g.to);
  });

  it("paused while it records: the loop ends after its end is on record, and the next one records again", async () => {
    s = site({ phase: "template-bootstrap" }, ["/"]);
    emitEvent(s.dir, "plan-end", { status: "planned" });
    emitEvent(s.dir, "run-step-start", { id: "old", step: "golden", attempt: 1 });
    const stop = new AbortController();
    const steps = {
      ...setup(10_000),
      template: async () => {
        stop.abort(new Error("paused"));
        emitEvent(s.dir, "template-end", { status: "bootstrapped" });
      },
    };
    // A hub killed under the recording left its start and no end: this loop records again.
    const cut = await run({ steps }, stop.signal);
    expect(cut).toMatchObject({ end: "paused" });
    expect(cut.decisions.slice(0, 2)).toEqual(["golden #1", "template #1"]);
    const ends = log().filter((e) => e.type === "golden-end" || e.type === "run-loop-end");
    expect(ends.map((e) => e.type)).toEqual(["golden-end", "run-loop-end"]);
    // Each try the stop ended is said so, after its own end: the recording's "failed" is a pause, not a crash.
    const marks = log().filter((e) => e.type === "run-step-paused");
    expect(marks.map((e) => [e.step, e.attempt]).sort()).toEqual([
      ["golden", 1],
      ["template", 1],
    ]);
    const at = (type: string) => log().findIndex((e) => e.type === type);
    expect(at("golden-end")).toBeLessThan(
      log().findIndex((e) => e.type === "run-step-paused" && e.step === "golden"),
    );
    const again = await run({ steps: { ...setup(5), template: steps.template } });
    expect(again.decisions[0]).toBe("golden #2");
  });

  it("at the spending ceiling the loop waits on it, and ends only once the recording is on record", async () => {
    s = site({ phase: "reconcile" }, ["/"]);
    let started = false;
    const out = await run({
      steps: {
        ...setup(100),
        golden: async (signal) => {
          started = true;
          await timed("golden", "golden-end", "recorded", 100)(signal);
        },
      },
      input: (d, o) => ({
        ...loadRunInput(d, o),
        ...(started ? { ceiling: { question: "At the ceiling.", why: "at the ceiling" } } : {}),
      }),
    });
    expect(out.decisions).toEqual(["plan #1", "golden #1", "park run: budget.maxUsd"]);
    expect(out.end).toBe("waiting");
    expect(log().filter((e) => e.type === "golden-end")).toMatchObject([{ status: "recorded" }]);
  });
});
