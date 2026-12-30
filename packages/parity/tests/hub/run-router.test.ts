import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PHASE_STEPS } from "../../src/hub/data.ts";
import {
  type PageLoopRun,
  RUN_PHASES,
  type RunDecision,
  type RunState,
  runRoute,
} from "../../src/hub/run-router.ts";
import type { MigrationPlan } from "../../src/migrate/plan.ts";
import type { Question } from "../../src/questions.ts";

const T0 = Date.parse("2026-02-01T10:00:00Z");
const min = (n: number) => T0 + n * 60_000;
const iso = (n: number) => new Date(min(n)).toISOString();

const plan = (pages = ["/", "/b"]): MigrationPlan =>
  ({
    url: "https://shop.example.com",
    timestamp: "2026-01-01T00:00:00.000Z",
    source: { kind: "live-only", label: "Live only", dir: null, notes: [] },
    target: { name: "faststore-v4" },
    pages: pages.map((path) => ({ path, kind: "home", status: "code" })),
    components: [],
  }) as unknown as MigrationPlan;

const base = (extra: Partial<RunState> = {}): RunState => ({
  now: min(600),
  phase: "fix",
  phaseAtMs: min(0),
  confirmed: true,
  plan: plan(),
  candidate: "https://cand.example.com",
  milestones: [],
  activeMilestone: null,
  routes: { state: "none" },
  questions: [],
  loops: [],
  leaseHeldBy: null,
  ...extra,
});
const loop = (
  id: string,
  page: string,
  at: number,
  end?: PageLoopRun["end"],
  why?: string,
): PageLoopRun => ({
  id,
  page,
  startMs: min(at),
  ...(end ? { stopMs: min(at + 5), end, why, reason: `${end} ${why ?? ""}` } : {}),
});
const q = (id: string, blocks: string, at: number, answer?: string): Question => ({
  id,
  blocks,
  ts: iso(at),
  status: answer ? "answered" : "open",
  ...(answer ? { answer } : {}),
});

function line(d: RunDecision): string {
  if (d.do === "step") return `step phase → ${d.to}`;
  if (d.do === "page") return `page ${d.page} #${d.attempt}`;
  if (d.do === "wait") return `wait ${d.for} [${d.on.join(" ")}]`;
  if (d.do === "park") return `park ${d.question.blocks}`;
  return `stop ${d.why}`;
}
const next = (extra: Partial<RunState> = {}) => line(runRoute(base(extra)));

describe("every phase has an answer", () => {
  // The orchestrator's table of phases, and the hub's stepper: the two places a phase is named today.
  const skill = readFileSync(
    join(__dirname, "../../../../skills/migration-orchestrator/SKILL.md"),
    "utf8",
  );
  const table = skill.slice(skill.indexOf("| Phase | Load |"));
  const rows = table.slice(0, table.indexOf("\n\n")).split("\n").slice(2);
  const fromSkill = rows.flatMap((r) =>
    [...(r.split("|")[1] ?? "").matchAll(/`([a-z-]+)`/g)].map((m) => m[1] as string),
  );
  const fromHub = PHASE_STEPS.flatMap((s) => s.members);
  const phases = [...new Set([...fromSkill, ...fromHub])].sort();

  it("knows the same phases as the orchestrator and the hub", () => {
    expect(fromSkill.length).toBeGreaterThanOrEqual(19);
    expect(fromHub.length).toBeGreaterThanOrEqual(24);
    expect([...RUN_PHASES].sort()).toEqual(phases);
  });

  it("answers each one: code for the loop and done, a named question for the rest", () => {
    expect(phases.length).toBeGreaterThanOrEqual(24);
    const loop = [
      "triage",
      "fix",
      "parity",
      "performance",
      "benchmark",
      "qa-sweep",
      "source-drift",
    ];
    let asked = 0;
    for (const phase of phases) {
      const d = runRoute(base({ phase }));
      if (phase === "done") expect(line(d)).toBe("stop done");
      else if (loop.includes(phase)) expect(line(d), phase).toBe("page / #1");
      else {
        asked++;
        // Parked for a person, naming the phase and what to do: never a step, never a stop, never a pass.
        expect(d.do, phase).toBe("park");
        if (d.do !== "park") continue;
        expect(d.question.blocks).toBe(`run: phase ${phase}`);
        expect(d.question.question).toContain(`phase ${phase}`);
        expect(d.question.question).toMatch(/skills\/migration-orchestrator\/phases\/[a-z-]+\.md/);
        expect(d.question.options?.at(-1)).toBe("stop");
        expect(d.question.options?.length).toBeGreaterThanOrEqual(2);
      }
    }
    expect(asked).toBe(phases.length - loop.length - 1);
  });

  it("starts at discovery when no phase is recorded, and asks about a phase it does not know", () => {
    expect(next({ phase: null })).toBe("park run: phase discovery");
    const d = runRoute(base({ phase: "porting-v2" }));
    expect(line(d)).toBe("park run: phase porting-v2");
    expect(d.reason).toContain("unknown");
  });
});

describe("a phase done by a person", () => {
  const blocks = "run: phase transpile";
  it("waits for the answer, then goes where it names", () => {
    expect(next({ phase: "transpile", questions: [q("q-1", blocks, 5)] })).toBe(
      "wait answer [q-1]",
    );
    const d = runRoute(base({ phase: "transpile", questions: [q("q-1", blocks, 5, "porting")] }));
    expect(line(d)).toBe("step phase → porting");
    expect(d.reason).toContain("q-1");
  });

  it("asks again when the answer names no next phase, and stops on a stop", () => {
    const d = runRoute(base({ phase: "transpile", questions: [q("q-1", blocks, 5, "yes")] }));
    expect(line(d)).toBe(`park ${blocks}`);
    expect(d.reason).toContain('"yes"');
    expect(next({ phase: "transpile", questions: [q("q-1", blocks, 5, "stop")] })).toBe(
      "stop owner",
    );
  });

  it("does not take an answer given before the run entered the phase again", () => {
    const old = [q("q-1", blocks, 5, "porting")];
    expect(next({ phase: "transpile", phaseAtMs: min(10), questions: old })).toBe(`park ${blocks}`);
  });
});

describe("from a plan and a candidate to every page at target", () => {
  it("runs one page at a time, then asks for the verification, then go-live", () => {
    const seq: string[] = [];
    let s = base();
    const go = (extra: Partial<RunState>) => {
      s = { ...s, ...extra };
      seq.push(line(runRoute(s)));
    };
    go({});
    go({ loops: [loop("l1", "/", 10, "stop", "target")] });
    go({ loops: [...s.loops, loop("l2", "/b", 20, "stop", "target")] });
    go({ questions: [q("q-v", "run: verification", 30, "go-live")] });
    go({ phase: "go-live", phaseAtMs: min(31) });
    go({ questions: [...s.questions, q("q-g", "run: phase go-live", 40, "done")] });
    go({ phase: "done", phaseAtMs: min(41) });
    expect(seq).toEqual([
      "page / #1",
      "page /b #1",
      "park run: verification",
      "step phase → go-live",
      "park run: phase go-live",
      "step phase → done",
      "stop done",
    ]);
  });

  it("names the pages below target in the verification question", () => {
    const d = runRoute(
      base({
        loops: [loop("l1", "/", 10, "stop", "target"), loop("l2", "/b", 20, "stop", "budget")],
      }),
    );
    expect(d.do).toBe("park");
    if (d.do === "park") expect(d.question.question).toContain("1 of 2 at target");
    expect(d.deferred).toEqual([{ page: "/b", reason: expect.stringContaining("budget") }]);
  });

  it("takes no verification answer given before the last page closed", () => {
    const loops = [loop("l1", "/", 10, "stop", "target"), loop("l2", "/b", 50, "stop", "target")];
    const old = [q("q-v", "run: verification", 30, "go-live")];
    expect(next({ loops, questions: old })).toBe("park run: verification");
  });

  it("never reads an empty plan, or one wholly out of scope, as every page at target", () => {
    expect(next({ plan: plan([]) })).toBe("park run: pages");
    const routes = {
      state: "valid" as const,
      file: "routes.json",
      scope: { allow: ["/x"], deny: [] },
    };
    const d = runRoute(base({ routes }));
    expect(line(d)).toBe("park run: pages");
    expect(d.deferred).toHaveLength(2);
  });

  it("walks the active milestone first, then the other milestones, then the rest by kind", () => {
    const p = plan(["/c", "/p", "/a", "/"]);
    p.pages[0] = { ...p.pages[0], kind: "pdp" } as (typeof p.pages)[number];
    const milestones = [
      { id: "m1", resolved: ["/a"] },
      { id: "m2", resolved: ["/p"] },
    ];
    const order: string[] = [];
    const loops: PageLoopRun[] = [];
    for (let i = 0; i < 4; i++) {
      const d = runRoute(base({ plan: p, milestones, activeMilestone: "m2", loops }));
      if (d.do !== "page") throw new Error(line(d));
      order.push(d.page);
      loops.push(loop(`l${i}`, d.page, i * 10, "stop", "target"));
    }
    expect(order).toEqual(["/p", "/a", "/", "/c"]);
  });
});

describe("what it waits for", () => {
  it("another run loop, a page someone's loop holds, the usage limit", () => {
    expect(next({ leaseHeldBy: "host/run-1" })).toBe("wait lease [host/run-1]");
    const held = plan();
    held.pages[0] = {
      ...held.pages[0],
      claim: { token: "t", by: "host/loop-1", heartbeatAt: iso(599) },
    } as (typeof held.pages)[number];
    expect(next({ plan: held })).toBe("wait page [host/loop-1]");
    // An expired one is a dead loop's: the page is run again.
    held.pages[0] = {
      ...held.pages[0],
      claim: { token: "t", by: "x", heartbeatAt: iso(500) },
    } as (typeof held.pages)[number];
    expect(next({ plan: held, loops: [loop("l1", "/", 400)] })).toBe("page / #2");
    expect(next({ loops: [loop("l1", "/", 590, "paused", "usage-limit")] })).toBe(
      "wait limit [l1]",
    );
  });

  it("the usage limit until its reset time on record, or else until the clock says to try it again", () => {
    const limited = (at: number, resetAt?: number) => ({
      ...loop("l1", "/", at, "paused", "usage-limit"),
      ...(resetAt === undefined ? {} : { resetMs: min(resetAt) }),
    });
    // No reset time: tried again 30 minutes after the loop ended (it ended at 595), never on "started again".
    const probe = runRoute(base({ loops: [limited(590)] }));
    expect(probe).toMatchObject({ do: "wait", for: "limit", until: min(625) });
    expect(next({ loops: [limited(590)], now: min(625) })).toBe("page / #2");
    // A reset time ahead holds past the probe; once it passed, the page runs again.
    expect(runRoute(base({ loops: [limited(590, 700)], now: min(650) }))).toMatchObject({
      do: "wait",
      until: min(700),
    });
    expect(next({ loops: [limited(590, 700)], now: min(700) })).toBe("page / #2");
    // A reset time from before the loop ended belongs to an older limit: it is probed instead.
    expect(runRoute(base({ loops: [limited(590, 100)] }))).toMatchObject({ until: min(625) });
  });

  it("a page run again after a shutdown, but asked about after it lost its page twice", () => {
    const stopped = [
      loop("l1", "/", 10, "paused", "stopped"),
      loop("l2", "/", 20, "paused", "stopped"),
    ];
    expect(next({ loops: stopped })).toBe("page / #3");
    const lost = [loop("l1", "/", 10, "paused"), loop("l2", "/", 20, "paused")];
    expect(next({ loops: lost })).toBe("park run: page /");
  });

  it("moves past a page that waits for a person, and waits once every open page does", () => {
    const loops = [loop("l1", "/", 10, "waiting", "answer")];
    const parked = [q("q-router-1", "page /: merge of PR 7", 12)];
    expect(next({ loops, questions: parked })).toBe("page /b #1");
    const both = [...loops, loop("l2", "/b", 20, "waiting", "answer")];
    const two = [...parked, q("q-router-2", "page /b: merge of PR 8", 22)];
    expect(next({ loops: both, questions: two })).toBe("wait answer [q-router-1 q-router-2]");
    // Answered after the loop ended: it goes on.
    const done = [
      { ...(two[0] as Question), status: "answered", answer: "done", ts: iso(30) },
      two[1] as Question,
    ];
    expect(next({ loops: both, questions: done })).toBe("page / #2");
  });

  it("holds a page whose loop stopped on a question, and runs it again once it is answered", () => {
    const loops = [
      loop("l1", "/", 10, "stop", "nothing-measured"),
      loop("l2", "/b", 20, "stop", "target"),
    ];
    const left = q("q-router-1", "page /: measurement", 14);
    expect(next({ loops, questions: [left] })).toBe("wait answer [q-router-1]");
    const retried = { ...left, status: "answered", answer: "retry", ts: iso(30) };
    expect(next({ loops, questions: [retried] })).toBe("page / #2");
  });

  it("asks about a loop that ended waiting with nothing open, instead of running it for ever", () => {
    expect(next({ loops: [loop("l1", "/", 10, "stuck")] })).toBe("park run: page /");
  });
});

describe("a page whose loop fails", () => {
  const failed = [loop("l1", "/", 10, "failed"), loop("l2", "/", 20, "failed")];
  it("runs it once more, then asks, and goes on after a retry", () => {
    expect(next({ loops: failed.slice(0, 1) })).toBe("page / #2");
    expect(next({ loops: failed })).toBe("park run: page /");
    // Parked, the page waits for its answer and the next page starts.
    expect(next({ loops: failed, questions: [q("q-1", "run: page /", 30)] })).toBe("page /b #1");
    const b = [...failed, loop("l3", "/b", 40, "stop", "target")];
    expect(next({ loops: b, questions: [q("q-1", "run: page /", 30)] })).toBe("wait answer [q-1]");
    expect(next({ loops: failed, questions: [q("q-1", "run: page /", 30, "retry")] })).toBe(
      "page / #3",
    );
    // "stop" leaves that page, not the run.
    expect(next({ loops: failed, questions: [q("q-1", "run: page /", 30, "stop")] })).toBe(
      "page /b #1",
    );
  });
});

describe("what it needs before any page", () => {
  it("the contract, the plan, the candidate, valid routes", () => {
    expect(next({ confirmed: false })).toBe("park run: contract");
    expect(next({ plan: null })).toBe("park run: plan");
    expect(next({ candidate: null })).toBe("park run: candidate");
    const routes = { state: "invalid" as const, reason: "bad", file: "routes.json" };
    expect(next({ routes })).toBe("park run: routes");
    expect(next({ confirmed: false, questions: [q("q-1", "run: contract", 5)] })).toBe(
      "wait answer [q-1]",
    );
    expect(next({ confirmed: false, questions: [q("q-1", "run: contract", 5, "stop")] })).toBe(
      "stop owner",
    );
  });
});

it("decides the same on inputs in any order", () => {
  const s = base({
    loops: [loop("l2", "/b", 20, "waiting"), loop("l1", "/", 10, "stop", "target")],
    questions: [q("q-2", "page /b: x", 22), q("q-1", "run: phase fix", 1, "x")],
  });
  const d = runRoute(s);
  const r = runRoute({
    ...s,
    loops: [...s.loops].reverse(),
    questions: [...s.questions].reverse(),
  });
  expect(r).toEqual(d);
  expect(line(d)).toBe("wait answer [q-2]");
});
