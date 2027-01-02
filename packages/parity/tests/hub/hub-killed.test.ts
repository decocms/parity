/**
 * The hub really killed in the middle of a run, and the run going on (#908). `end-rehearsal.test.ts` stops a hub
 * cleanly (an abort); a laptop's hub dies otherwise: SIGKILL, its lease, locks and children left behind, or the lid
 * closed for hours. Here the hub's run loop runs in a real child process (`hub-killed.child.ts`, the world in
 * `hub-killed.world.ts`), is killed at each point that matters, and another process starts on what it left.
 *
 * What holds at every point: the next hub takes the run over at once and says why when it cannot; no second PR,
 * merge or card; nothing an agent committed or pushed is lost; a cut write stops nothing and reads as nothing
 * missing; the dead hub's children are ended, and only those; the dead agent's money still counts.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readEvents, readJsonl } from "../../src/hub/data.ts";
import { alive } from "../../src/hub/dir-lock.ts";
import { marked } from "../../src/hub/hub-mark.ts";
import { runPageLoop } from "../../src/hub/page-loop.ts";
import { readCeiling } from "../../src/hub/run-ceiling.ts";
import type { RunLoopOutcome } from "../../src/hub/run-loop.ts";
import { runLease } from "../../src/hub/run-router-input.ts";
import { claimRow, loadPlan } from "../../src/migrate/plan.ts";
import { readQuestionLines, readQuestions } from "../../src/questions.ts";
import { git, rig } from "./dispatch.rig.ts";
import { KILL_POINTS, type Point, readWorld, seed } from "./hub-killed.world.ts";

vi.unmock("../../src/llm/providers/claude-agent-sdk.ts");

const CHILD = join(import.meta.dirname, "hub-killed.child.ts");
const POINTS = [...KILL_POINTS, "cut writes", "two hubs", "slept"] as const;
const registered: string[] = [];
const point = (name: (typeof POINTS)[number], title: string, fn: () => Promise<void>) => {
  registered.push(name);
  it(title, fn, 30_000);
};

/** A person waits this long for a hub that was started again, and no longer: the old page lease made it 90 s. */
const ACCEPTABLE_MS = 15_000;

let r: ReturnType<typeof rig>;
/** Every process this file started or saw started, and every hub's mark: all of them gone at the end. */
const pids: number[] = [];
const marks: string[] = [];
const kids: ChildProcess[] = [];
beforeEach(() => {
  r = rig("main", "main");
});
afterEach(async () => {
  for (const k of kids.splice(0))
    if (k.exitCode === null && k.signalCode === null) {
      k.kill("SIGKILL");
      await once(k, "exit");
    }
  for (const p of pids) if (alive(p)) process.kill(p, "SIGKILL");
  // Not ours to reap: an orphan's new parent does, a moment later.
  for (const end = Date.now() + 3000; pids.some((p) => alive(p)) && Date.now() < end; )
    await new Promise((ok) => setTimeout(ok, 20));
  r.cleanup();
});
afterAll(() => {
  expect(pids.length).toBeGreaterThan(0);
  expect(pids.filter((p) => alive(p))).toEqual([]);
  expect(marks.length).toBeGreaterThan(0);
  for (const m of marks) expect(marked(m), m).toEqual([]);
});

function hub(point: Point) {
  const child = spawn("bun", [CHILD, r.dir, r.work, point], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, PARITY_HUB_URL: "" },
  });
  kids.push(child);
  pids.push(child.pid as number);
  let said = "";
  let err = "";
  child.stdout?.on("data", (b) => {
    said += b;
  });
  child.stderr?.on("data", (b) => {
    err += b;
  });
  const exited = once(child, "exit");
  return {
    child,
    said: () => said,
    err: () => err,
    /** Its outcome, once it ended by itself. */
    out: async (): Promise<RunLoopOutcome> => {
      await exited;
      const line = /^OUT (.*)$/m.exec(said)?.[1];
      if (!line) throw new Error(`the hub ended with no outcome:\n${said}\n${err}`);
      return JSON.parse(line);
    },
    /** Resolves once it printed `AT <point>`. */
    at: async (p: Point) => {
      const end = Date.now() + 20_000;
      while (!said.includes(`AT ${p}`)) {
        if (child.exitCode !== null || Date.now() > end)
          throw new Error(`the hub never reached ${p}:\n${said}\n${err}`);
        await new Promise((ok) => setTimeout(ok, 20));
      }
    },
  };
}

/** A hub killed at `p`, as SIGKILL leaves it: nothing of it ran after. */
async function killedAt(p: Point) {
  const h = hub(p);
  await h.at(p);
  // Held by the run loop: not yet at the golden swap (the run step's door is before it), not any more once it waits.
  const lease = existsSync(runLease(r.dir))
    ? JSON.parse(readFileSync(runLease(r.dir), "utf8"))
    : null;
  if (lease) marks.push(lease.mark);
  const orphan = Number(/^ORPHAN (\d+)$/m.exec(h.said())?.[1]) || undefined;
  if (orphan) pids.push(orphan);
  h.child.kill("SIGKILL");
  await once(h.child, "exit");
  return { lease, orphan };
}

/** The next hub: started on what the dead one left, to its own end. */
async function next() {
  const t = Date.now();
  const h = hub("none");
  const out = await h.out();
  return { out, ms: Date.now() - t, err: h.err() };
}

/** What every point holds to once the next hub is done with the page. */
function wentOn(n: Awaited<ReturnType<typeof next>>) {
  expect(n.ms).toBeLessThan(ACCEPTABLE_MS);
  expect(n.out.decisions, n.err).toContain("close /");
  const w = readWorld(r.dir);
  // One branch, one PR, one merge: whatever the dead hub had done of them, it was not done twice.
  expect(w.creates).toHaveLength(1);
  expect(w.prs).toEqual([{ n: 1, branch: w.creates[0], state: "merged" }]);
  expect(w.merges).toEqual([1]);
  // One card for the one finding.
  expect(JSON.parse(readFileSync(join(r.dir, "migration.json"), "utf8")).queue).toHaveLength(1);
  expect(existsSync(runLease(r.dir))).toBe(false);
  expect(loadPlan(r.dir)?.pages[0]?.claim).toBeUndefined();
  // The page's lease was the dead hub's: taken, not waited for.
  expect(readEvents(r.dir).filter((e) => e.type === "claim-wait")).toEqual([]);
  return w;
}
/** The fix commits on the PR's branch: the dead fixer's, when it had committed, is still one of them. */
const fixes = (branch: string) =>
  git(r.remote, "log", "--format=%s", `main..${branch}`)
    .split("\n")
    .filter((s) => s === "fix");

describe("a hub killed with SIGKILL, and the next one", () => {
  point(
    "fixer",
    "while a fixer runs: its process is ended, its commit kept, its money counted",
    async () => {
      seed(r, { merge: "hub" });
      const { orphan } = await killedAt("fixer");
      expect(orphan && alive(orphan)).toBe(true);
      const n = await next();
      const w = wentOn(n);
      // Found by the mark the dead hub's lease recorded, and ended before the second fixer started.
      expect(orphan && alive(orphan)).toBe(false);
      expect(readEvents(r.dir).filter((e) => e.type === "orphans-ended")).toMatchObject([
        { pids: expect.arrayContaining([orphan]) },
      ]);
      expect(w.agents.filter((a) => a === "fixer")).toHaveLength(2);
      expect(fixes(w.creates[0] as string)).toHaveLength(2);
      const stops = readEvents(r.dir).filter(
        (e) => e.type === "agent-stop" && e.agent === "parity:fixer",
      );
      expect(stops.map((e) => e.status)).toEqual(["lost", "done"]);
      // It ran and nobody heard what it cost: counted at its ceiling, never as nothing.
      const spend = readCeiling(r.dir)?.spend;
      expect(spend?.unpriced.count).toBeGreaterThanOrEqual(1);
      expect((spend?.unpriced.usd ?? 0) + (spend?.unpriced.unknown ?? 0)).toBeGreaterThan(0);
    },
  );

  point("push", "between its push and its PR: one PR, on the branch it pushed", async () => {
    seed(r, { merge: "hub" });
    await killedAt("push");
    const w = wentOn(await next());
    expect(fixes(w.creates[0] as string)).toHaveLength(2);
  });

  point(
    "pr",
    "between a PR opened and its event: the PR is found, never opened again",
    async () => {
      seed(r, { merge: "hub" });
      await killedAt("pr");
      expect(readWorld(r.dir).prs).toHaveLength(1);
      wentOn(await next());
    },
  );

  point("merge", "during a merge GitHub made: read as merged, never merged twice", async () => {
    seed(r, { merge: "hub" });
    await killedAt("merge");
    expect(readWorld(r.dir).merges).toEqual([1]);
    wentOn(await next());
  });

  point(
    "golden",
    "while production's recording is replaced: finished, and measured against",
    async () => {
      seed(r, { merge: "hub" });
      await killedAt("golden");
      expect(existsSync(join(r.dir, "golden"))).toBe(false);
      expect(
        readdirSync(r.dir)
          .filter((f) => f.startsWith("golden"))
          .sort(),
      ).toEqual(["golden.next", "golden.old"]);
      const before = readWorld(r.dir).parity.length;
      wentOn(await next());
      expect(
        JSON.parse(readFileSync(join(r.dir, "golden", "context.json"), "utf8")).recordedAt,
      ).toBe("2026-02-01T00:00:00.000Z");
      expect(readdirSync(r.dir).filter((f) => f.startsWith("golden"))).toEqual(["golden"]);
      const runs = readWorld(r.dir)
        .parity.slice(before)
        .filter((a) => a[0] === "run");
      expect(runs.length).toBeGreaterThan(0);
      for (const a of runs) expect(a).toContain("--golden");
    },
  );

  point(
    "question",
    "while a page waits on a question: the same question, asked once, and nothing redone",
    async () => {
      seed(r, { merge: "person" });
      await killedAt("question");
      const asked = readQuestions(r.dir).filter((q) => q.status === "open");
      expect(asked).toHaveLength(1);
      const w = readWorld(r.dir);
      const n = await next();
      expect(n.ms).toBeLessThan(ACCEPTABLE_MS);
      expect(n.out).toMatchObject({ end: "waiting", questions: [asked[0]?.id] });
      expect(readQuestions(r.dir)).toHaveLength(1);
      expect(readWorld(r.dir)).toEqual(w);
    },
  );

  point(
    "cut writes",
    "with a .jsonl and the state cut mid-write: nothing stops, nothing reads as empty",
    async () => {
      seed(r, { merge: "hub" });
      await killedAt("push");
      const events = readEvents(r.dir).length;
      // What a kill inside each write leaves: an append with no end, a rename that never came.
      appendFileSync(
        join(r.dir, "events.jsonl"),
        '{"ts":"2026-01-01T00:00:00.000Z","type":"agent-st',
      );
      appendFileSync(join(r.dir, "questions.jsonl"), '{"id":"q-router-9","status":"op');
      const state = readFileSync(join(r.dir, "migration.json"), "utf8");
      writeFileSync(join(r.dir, "migration.json.99999.tmp"), state.slice(0, state.length >> 1));
      const plan = readFileSync(join(r.dir, "migration-plan.json"), "utf8");
      writeFileSync(join(r.dir, "migration-plan.json.99999.tmp"), plan.slice(0, plan.length >> 1));
      wentOn(await next());
      const lines = readFileSync(join(r.dir, "events.jsonl"), "utf8").split("\n").filter(Boolean);
      // Every line whole: the next hub's first event was not glued to the cut one, and none before it was lost.
      expect(readJsonl(join(r.dir, "events.jsonl"))).toHaveLength(lines.length);
      expect(lines.length).toBeGreaterThan(events);
      expect(readQuestionLines(r.dir).torn).toBe(0);
    },
  );

  point(
    "two hubs",
    "started on one migration by mistake: the second refuses and names the first",
    async () => {
      seed(r, { merge: "hub" });
      const first = hub("fixer");
      await first.at("fixer");
      const lease = JSON.parse(readFileSync(runLease(r.dir), "utf8"));
      marks.push(lease.mark);
      pids.push(Number(/^ORPHAN (\d+)$/m.exec(first.said())?.[1]));
      const n = await next();
      expect(n.out).toMatchObject({ end: "paused", decisions: [] });
      expect(n.out.reason).toContain(lease.by);
      expect(n.out.reason).toContain(`pid ${first.child.pid}`);
      // It took nothing: the first still holds the run and the page.
      expect(JSON.parse(readFileSync(runLease(r.dir), "utf8")).token).toBe(lease.token);
      expect(readWorld(r.dir).agents.filter((a) => a === "fixer")).toHaveLength(1);
    },
  );

  point(
    "slept",
    "on a laptop that slept for hours: the live hub keeps its page, and a waiter says why",
    async () => {
      seed(r, { merge: "hub" });
      const first = hub("fixer");
      await first.at("fixer");
      marks.push(JSON.parse(readFileSync(runLease(r.dir), "utf8")).mark);
      pids.push(Number(/^ORPHAN (\d+)$/m.exec(first.said())?.[1]));
      const tenHours = Date.now() + 10 * 3600_000;
      // By the clock its lease ran out long ago; its process says it holds it.
      const plan = loadPlan(r.dir);
      expect(plan?.pages[0]?.claim?.pid).toBe(first.child.pid);
      expect(plan && claimRow(plan, "/", "another-loop", tenHours)).toBe("held");
      const stop = new AbortController();
      const no = () => {
        throw new Error("not reached: the page is held");
      };
      const waiting = runPageLoop(
        { dir: r.dir, page: "/", signal: stop.signal },
        {
          worker: { run: no, close: async () => [] },
          github: no as never,
          parity: no,
          now: () => tenHours,
          pollMs: 5,
        },
      );
      const end = Date.now() + 5000;
      while (!readEvents(r.dir).some((e) => e.type === "claim-wait") && Date.now() < end)
        await new Promise((ok) => setTimeout(ok, 10));
      stop.abort(new Error("enough"));
      expect(await waiting).toMatchObject({
        end: "paused",
        reason: /another worker held the page/,
      });
      expect(readEvents(r.dir).filter((e) => e.type === "claim-wait")).toMatchObject([
        {
          page: "/",
          reason: expect.stringContaining(`pid ${first.child.pid}, alive on this machine`),
        },
      ]);
    },
  );

  it("holds every point, each by one test", () => {
    expect(registered.length).toBeGreaterThan(0);
    expect([...registered].sort()).toEqual([...POINTS].sort());
  });
});
