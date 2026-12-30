import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Readiness } from "../../src/hub/readiness.ts";
import { type QaRunners, planQaRun, qaRunCommand } from "../../src/qa/run.ts";
import { standaloneContext } from "../../src/qa/mode.ts";
import { resolveSiteKind } from "../../src/qa/site-kind.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

/**
 * What `qa run` does when the evidence on disk says "ready" but this run measured nothing. The
 * reading is stubbed to `ready`, the state an older clean run leaves behind, so each guard here is
 * proven against the outcome it exists to stop (an exit 0 / `ready: true` on a day nothing ran), not
 * against whatever the real fixtures happen to read as.
 */
const READY: Readiness = {
  ready: true,
  checkedAt: "2026-12-29T00:00:00.000Z",
  items: [
    { id: "score", label: "Score na meta", status: "pass", detail: "95 de meta 90 (run old)" },
    { id: "coverage", label: "Páginas", status: "pass", detail: "1 de 1" },
  ],
};
vi.mock("../../src/hub/readiness.ts", async (orig) => ({
  ...(await orig<typeof import("../../src/hub/readiness.ts")>()),
  readiness: vi.fn(() => READY),
}));

const QA = {
  version: 1,
  profile: "fresh-to-tanstack",
  prodUrl: "https://prod.example",
  candUrl: "https://cand.example",
  site: { kind: "commerce", evidence: "stated by the owner (--site)" },
  pages: ["/"],
  target: 90,
  createdAt: "2026-12-01T00:00:00Z",
};

describe("qa run never reads older evidence as today's", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  let dir: string;
  let output: string;
  const land = (id: string) => {
    mkdirSync(join(output, "runs", id), { recursive: true });
    writeFileSync(join(output, "runs", id, "report.json"), JSON.stringify({ timestamp: id }));
  };
  const snap = () => JSON.parse(readFileSync(join(dir, "readiness.json"), "utf8"));
  const go = (runners: QaRunners, o: Record<string, unknown> = {}) =>
    qaRunCommand({ dir, output, json: true, ...o }, runners);

  beforeEach(() => {
    tmp = makeTmpDir("qa-run-fresh-");
    dir = join(tmp.path, ".parity");
    output = join(dir, "parity-output");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "qa.json"), JSON.stringify(QA));
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    tmp.cleanup();
    vi.restoreAllMocks();
  });

  it("FALSE PASS guard: runners that RETURN an error and write no report (a candidate down) are never exit 0 or ready", async () => {
    land("2026-12-01T00-00-00-000Z"); // yesterday's clean run, still on disk
    const runners: QaRunners = { run: vi.fn(async () => 2), e2e: vi.fn(async () => 2), sweep: vi.fn(async () => 2) };
    const code = await go(runners);
    expect(code).toBe(2);
    const s = snap();
    expect(s.ready).toBe(false);
    expect(s.qaRun.state).toBe("incomplete");
    expect(s.qaRun.steps.map((x: { name: string; error?: string }) => [x.name, Boolean(x.error)])).toEqual([
      ["run", true],
      ["sweep", true],
    ]);
    expect(s.qaRun.steps[0].error).toContain("no new report");
  });

  it("FALSE PASS guard: a runner that creates its run directory and fails before the report measured nothing either", async () => {
    land("2026-12-01T00-00-00-000Z");
    const emptyDir = (id: string) => mkdirSync(join(output, "runs", id), { recursive: true });
    const runners: QaRunners = {
      run: vi.fn(async () => {
        emptyDir("2026-12-29T00-01-00-000Z"); // run.ts creates it, then its catch-all returns 2
        return 2;
      }),
      e2e: vi.fn(async () => 2),
      sweep: vi.fn(async () => {
        emptyDir("2026-12-29T00-02-00-000Z"); // e2e.ts: "nenhuma captura completada"
        return 2;
      }),
    };
    expect(await go(runners)).toBe(2);
    expect(snap()).toMatchObject({ ready: false, qaRun: { state: "incomplete" } });
  });

  it("FALSE PASS guard: a pass that reads a run this command did not write is older evidence (incomplete, never exit 0)", async () => {
    land("2026-12-01T00-00-00-000Z");
    const readinessMod = await import("../../src/hub/readiness.ts");
    vi.mocked(readinessMod.readiness).mockReturnValueOnce({
      ...READY,
      items: [{ id: "cards", label: "Achados", status: "pass", detail: "0 altos (run old)", link: "run:2026-12-01T00-00-00-000Z" }],
    });
    const runners: QaRunners = {
      run: vi.fn(async () => {
        land("2026-12-29T00-01-00-000Z"); // fresh, but it did not compare every page: cards read the old one
        return 0;
      }),
      e2e: vi.fn(async () => 0),
      sweep: vi.fn(async () => {
        land("2026-12-29T00-02-00-000Z");
        return 0;
      }),
    };
    expect(await go(runners)).toBe(2);
    const s = snap();
    expect(s.ready).toBe(false);
    expect(s.qaRun.incomplete).toContain("cards (run 2026-12-01T00-00-00-000Z)");
  });

  it("FALSE POSITIVE guard: steps that land a new report keep the reading's verdict (ready, exit 0)", async () => {
    const runners: QaRunners = {
      run: vi.fn(async () => {
        land("2026-12-29T00-01-00-000Z");
        return 0;
      }),
      e2e: vi.fn(async () => 0),
      sweep: vi.fn(async () => {
        land("2026-12-29T00-02-00-000Z");
        return 0;
      }),
    };
    expect(await go(runners)).toBe(0);
    expect(snap()).toMatchObject({ ready: true, qaRun: { state: "done" } });
  });

  it("while it runs, readiness.json says a run is under way, never the last run's ready (a watchdog may end the process)", async () => {
    writeFileSync(join(dir, "readiness.json"), JSON.stringify({ ...READY, qaRun: { state: "done" } }));
    let seen: { ready: boolean; qaRun: { state: string } } | undefined;
    const runners: QaRunners = {
      run: vi.fn(async () => {
        seen = snap();
        land("2026-12-29T00-01-00-000Z");
        return 0;
      }),
      e2e: vi.fn(async () => 0),
      sweep: vi.fn(async () => {
        land("2026-12-29T00-02-00-000Z");
        return 0;
      }),
    };
    await go(runners);
    expect(seen).toMatchObject({ ready: false, qaRun: { state: "running" } });
  });

  it("the process exit code is 2 while steps run (an early end of the process is never exit 0), and restored after", async () => {
    const before = process.exitCode;
    let during: typeof process.exitCode;
    const runners: QaRunners = {
      run: vi.fn(async () => {
        during = process.exitCode;
        land("2026-12-29T00-01-00-000Z");
        return 0;
      }),
      e2e: vi.fn(async () => 0),
      sweep: vi.fn(async () => {
        land("2026-12-29T00-02-00-000Z");
        return 0;
      }),
    };
    await go(runners);
    expect(during).toBe(2);
    expect(process.exitCode).toBe(before);
  });

  it("refuses a --step-timeout that is not a positive number, before running anything", async () => {
    const runners: QaRunners = { run: vi.fn(async () => 0), e2e: vi.fn(async () => 0), sweep: vi.fn(async () => 0) };
    for (const bad of [0, -5, Number.NaN]) expect(await go(runners, { stepTimeoutMin: bad })).toBe(2);
    expect(runners.run).not.toHaveBeenCalled();
  });

  it("every runner reads this QA's dir, not the CWD's .parity (plan, routes), and the owner's site kind", () => {
    const st = standaloneContext(dir);
    if (st?.state !== "ok") throw new Error("qa.json should be valid");
    const plan = planQaRun(st.ctx, { output, dir, stepTimeoutMin: 90 });
    const run = plan.steps.find((s) => s.name === "run");
    const sweep = plan.steps.find((s) => s.name === "sweep");
    expect(run && "opts" in run ? run.opts : null).toMatchObject({ planDir: dir, routes: dir, timeout: 81 });
    // The sweep reads the owner's kind from this dir too: it used to get neither and detected alone.
    expect(sweep && "opts" in sweep ? sweep.opts : null).toMatchObject({ routes: dir, dir });
  });

  it("the owner's site kind reaches every runner through the one resolver, recorded as qa.json", async () => {
    const st = standaloneContext(dir);
    if (st?.state !== "ok") throw new Error("qa.json should be valid");
    const plan = planQaRun(st.ctx, { output, dir, stepTimeoutMin: 90 });
    for (const step of plan.steps) {
      if (!("opts" in step)) continue;
      const kindDir = "planDir" in step.opts ? step.opts.planDir : "dir" in step.opts ? step.opts.dir : undefined;
      expect(kindDir, `${step.name} gets the QA dir`).toBe(dir);
      // A detection that says the opposite must not be consulted at all.
      const r = await resolveSiteKind({ dir: kindDir, detect: async () => ({ kind: "content", evidence: "x" }) });
      expect(r.ok && r.site).toMatchObject({ kind: "commerce", source: "qa.json" });
    }
    expect(plan.steps.filter((s) => "opts" in s).length).toBeGreaterThanOrEqual(2);
  });

  describe("board re-read (once `parity qa cards sync` has run)", () => {
    const boardRecord = () =>
      writeFileSync(
        join(dir, "queue-sync.json"),
        JSON.stringify({ cards: {}, board: { source: "studio", syncedAt: "2026-12-28T00:00:00.000Z", ok: true, site: "cand.example", read: 0 } }),
      );
    const order: string[] = [];
    const freshRunners = (board?: QaRunners["board"]): QaRunners => ({
      run: vi.fn(async () => {
        order.push("run");
        land("2026-12-29T00-01-00-000Z");
        return 0;
      }),
      e2e: vi.fn(async () => 0),
      sweep: vi.fn(async () => {
        order.push("sweep");
        land("2026-12-29T00-02-00-000Z");
        return 0;
      }),
      ...(board ? { board } : {}),
    });
    beforeEach(() => {
      order.length = 0;
    });

    it("re-reads the board after the steps, so the run it just wrote is not newer than the sync", async () => {
      boardRecord();
      const board = vi.fn(async () => {
        order.push("board");
        return { source: "studio" as const, syncedAt: new Date().toISOString(), ok: true };
      });
      expect(await go(freshRunners(board))).toBe(0);
      expect(order).toEqual(["run", "sweep", "board"]);
      expect(board).toHaveBeenCalledWith(dir, { prodHost: "prod.example", candHost: "cand.example" });
      expect(snap().qaRun.steps.map((x: { name: string }) => x.name)).toEqual(["run", "sweep", "board-sync"]);
    });

    it("FALSE PASS guard: a failed re-read is a step error, never exit 0 or ready, whatever readiness says", async () => {
      boardRecord();
      const board = vi.fn(async () => ({ source: "studio" as const, syncedAt: new Date().toISOString(), ok: false, error: "HTTP 502" }));
      expect(await go(freshRunners(board))).toBe(2);
      const s = snap();
      expect(s.ready).toBe(false);
      expect(s.qaRun.steps.at(-1)).toMatchObject({ name: "board-sync", error: expect.stringContaining("502") });
      // a reader that throws is the same
      boardRecord();
      expect(await go(freshRunners(vi.fn(async () => Promise.reject(new Error("boom")))))).toBe(2);
    });

    it("never touches the board when no sync was ever made", async () => {
      const board = vi.fn();
      expect(await go(freshRunners(board as never))).toBe(0);
      expect(board).not.toHaveBeenCalled();
    });
  });
});
