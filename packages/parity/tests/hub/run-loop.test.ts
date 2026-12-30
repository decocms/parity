import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emitEvent } from "../../src/events.ts";
import { readJsonl } from "../../src/hub/data.ts";
import { claimLock, newRec } from "../../src/hub/dir-lock.ts";
import { runPageLoop } from "../../src/hub/page-loop.ts";
import { type RunLoopDeps, runNameOf, runRunLoop } from "../../src/hub/run-loop.ts";
import { runLease } from "../../src/hub/run-router-input.ts";
import { runRoute } from "../../src/hub/run-router.ts";
import { answerQuestion, readQuestions } from "../../src/questions.ts";
import { site } from "./page-loop.rig.ts";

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
      const score = (s.scores.length > 1 ? s.scores.shift() : s.scores[0]) as number;
      const side = (at: string) => ({
        ...{ side: at, viewport: "mobile" },
        pages: [{ url: `https://${at}.example.com${page}`, status: 200 }],
      });
      const issues = Array.from({ length: score >= 95 ? 0 : 8 }, (_, i) => ({
        ...{ id: `i${i}`, severity: "high", category: "visual", page, check: "dom" },
        summary: `finding ${i}`,
      }));
      s.put(`runs/p-${++n}/report.json`, {
        ...{ timestamp: new Date().toISOString(), viewports: ["mobile"], issues },
        ...{ prodUrl: "https://shop.example.com", candUrl: "https://cand.example.com" },
        ...{ flowCaptures: [side("prod"), side("cand")], verdict: { status: "warn", score } },
      });
      return { exit: 1 };
    },
  ];
  return s;
}

/** The real page loop, in process, on the rig's scripted worker, GitHub and commands. */
const pages: RunLoopDeps["page"] = (page, signal) =>
  runPageLoop({ dir: s.dir, page, signal }, s.deps);
const run = (over: Partial<RunLoopDeps> = {}, signal?: AbortSignal) =>
  runRunLoop({ dir: s.dir, signal }, { page: pages, pollMs: 5, ...over });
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
    expect(first.decisions).toEqual(["page / #1", "page /b #1"]);
    same(first.decisions);
    // The hub merges nothing: `/` waits for a person, `/b` was closed meanwhile, and the run waits.
    expect(first).toMatchObject({ end: "waiting", why: "answer", questions: ["q-router-1"] });
    expect(readQuestions(s.dir)[0]).toMatchObject({ step: "merge", page: "/" });
    expect(state().currentPage).toBe("/b");

    s.github.merged();
    answer("q-router-1", "done");
    asked.length = 0;
    const second = await run();
    expect(second.decisions).toEqual(["page / #2", "park run: verification"]);
    same(second.decisions);
    expect(second).toMatchObject({ end: "waiting", questions: ["q-parity-2"] });
    expect(readQuestions(s.dir).at(-1)?.question).toContain("2 of 2 at target");

    answer("q-parity-2", "go-live");
    asked.length = 0;
    const third = await run();
    expect(third.decisions).toEqual(["phase go-live", "park run: phase go-live"]);
    same(third.decisions);

    answer("q-go-live-3", "done");
    const last = await run();
    expect(last.decisions).toEqual(["phase done"]);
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
    expect(more.decisions).toEqual(["page / #2", "page /b #1"]);
  });

  it("runs again a page whose loop died without writing its end", async () => {
    s = site({}, ["/"]);
    s.scores.splice(0, 1, 100);
    emitEvent(s.dir, "page-loop-start", { page: "/", id: "loop-dead", by: "gone" });
    const out = await run();
    expect(out.decisions).toEqual(["page / #2", "park run: verification"]);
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

  it("goes on when started again hours after the limit, with no reset time on record", async () => {
    twoPages();
    s.scores.splice(0, 1, 71, 100, 100);
    const limited = { on: true };
    const page = limitedPages(limited);
    const first = await run({ page });
    expect(first).toMatchObject({ end: "paused", why: "usage-limit" });
    expect(first.decisions).toEqual(["page / #1"]);

    // Started again at once, the limit has not been tried again yet: still paused, nothing run.
    expect(await run({ page })).toMatchObject({ end: "paused", why: "usage-limit", decisions: [] });

    // Started again by hand hours later: the page loop is tried again, and it goes on.
    limited.on = false;
    const later = Date.now() + 6 * HOUR;
    const again = await run({ page, now: () => later });
    expect(again.decisions[0]).toBe("page / #2");
  });

  it("waits until the reset time the refusal gave, and not a moment past it", async () => {
    twoPages();
    s.scores.splice(0, 1, 71, 100, 100);
    const resetAt = new Date(Date.now() + 2 * HOUR).toISOString();
    const limited = { on: true, resetAt };
    const page = limitedPages(limited);
    expect(await run({ page })).toMatchObject({ end: "paused", why: "usage-limit" });

    // An hour on, the reset is still ahead, although a probe would be due.
    const hourOn = Date.now() + HOUR;
    expect(await run({ page, now: () => hourOn })).toMatchObject({ end: "paused", decisions: [] });

    limited.on = false;
    const past = Date.parse(resetAt) + 1;
    expect((await run({ page, now: () => past })).decisions[0]).toBe("page / #2");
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
    s = site({ phase: "nav-strategy" }, ["/"]);
    s.scores.splice(0, 1, 100);
    const page = vi.fn(pages);
    const out = await run({ page });
    expect(out.decisions).toEqual(["park run: phase nav-strategy"]);
    expect(page).not.toHaveBeenCalled();
    answer(out.questions[0] as string, "triage");
    const more = await run({ page });
    expect(more.decisions).toEqual(["phase triage", "page / #1", "park run: verification"]);
  });
});
