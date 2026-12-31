import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readEvents } from "../../src/hub/data.ts";
import type { DispatchResult } from "../../src/hub/dispatch.ts";
import { type WorkerTask, localWorker } from "../../src/hub/worker.ts";
import { readSpans } from "../../src/timeline/spans.ts";
import { rig } from "./dispatch.rig.ts";

let r: ReturnType<typeof rig>;
beforeEach(() => {
  vi.stubEnv("PARITY_HUB_URL", "");
  r = rig("trunk", "trunk");
});
afterEach(() => {
  vi.unstubAllEnvs();
  r.cleanup();
});

const lease = () => ({ signal: new AbortController().signal, beat: () => {} });
const done = (): DispatchResult => ({
  status: "done",
  dispatchId: "d-1",
  sessionId: "s-1",
  costUsd: null,
  stepsLost: 0,
});
const info = { worker: "local-test", workerKind: "local", memoryGB: 16, cpus: 8 };
const cmd = (id: string, over: Partial<WorkerTask> = {}): WorkerTask => ({
  id,
  isolation: "port-check",
  branch: null,
  write: false,
  step: "build",
  sha: "abc123",
  job: { setup: ["true"], argv: ["sh", "-c", "exit 0"] },
  ...over,
});

describe("the local worker's spans (#1072)", () => {
  it("writes the task, its checkout, its install and its command, each closed with its result and size", async () => {
    const w = localWorker({
      dir: r.dir,
      repoDir: r.work,
      dispatch: async () => done(),
      pollMs: 5,
      info,
    });
    expect(await w.run(cmd("t-1"), lease())).toMatchObject({ status: "done", exit: 0 });
    await w.close();
    const { spans, emitted } = readSpans(readEvents(r.dir));
    expect(emitted).toBe(true);
    const mine = spans.filter((s) => s.task === "t-1");
    expect(mine.map((s) => s.kind).sort()).toEqual(["build", "checkout", "install", "task"]);
    for (const s of mine) expect(s.ms, s.kind).toBeTypeOf("number");
    const task = mine.find((s) => s.kind === "task");
    expect(task).toMatchObject({
      worker: "local-test",
      workerKind: "local",
      memoryGB: 16,
      cpus: 8,
      result: "done",
      name: "build",
      sha: "abc123",
    });
    // The first install on a fresh checkout has neither packages in the tree nor anything in the cache.
    expect(mine.find((s) => s.kind === "install")?.cache).toBe("cold");
  });

  it("says a command that exited non-zero on its task span, and a failed setup on its install", async () => {
    const w = localWorker({
      dir: r.dir,
      repoDir: r.work,
      dispatch: async () => done(),
      pollMs: 5,
      info,
    });
    await w.run(cmd("t-2", { job: { argv: ["sh", "-c", "exit 3"] } }), lease());
    await w.run(cmd("t-3", { job: { setup: ["false"], argv: ["true"] } }), lease());
    await w.close();
    const { spans } = readSpans(readEvents(r.dir));
    expect(spans.find((s) => s.task === "t-2" && s.kind === "task")?.result).toBe("exit 3");
    expect(spans.find((s) => s.task === "t-3" && s.kind === "install")?.result).toBe("exit 1");
    expect(spans.find((s) => s.task === "t-3" && s.kind === "task")?.result).toBe("failed");
  });

  it("writes a wait for the slot only when a second task on the same checkout had to wait", async () => {
    const w = localWorker({
      dir: r.dir,
      repoDir: r.work,
      dispatch: async () => done(),
      pollMs: 5,
      info,
    });
    const slow = cmd("t-a", { job: { argv: ["sh", "-c", "sleep 0.4"] } });
    await Promise.all([w.run(slow, lease()), w.run(cmd("t-b"), lease())]);
    await w.close();
    const waits = readSpans(readEvents(r.dir)).spans.filter((s) => s.kind === "wait:slot");
    expect(waits).toHaveLength(1);
    expect(waits[0]?.ms).toBeGreaterThan(0);
    // The two tasks ran one after the other on the one checkout: their machine time does not overlap.
    const tasks = readSpans(readEvents(r.dir)).spans.filter((s) => s.kind === "task");
    expect(tasks).toHaveLength(2);
  });

  it("leaves an agent's own start and stop to its dispatch: the worker writes only the task and the checkout", async () => {
    const w = localWorker({
      dir: r.dir,
      repoDir: r.work,
      dispatch: async () => done(),
      pollMs: 5,
      info,
    });
    const agentTask: WorkerTask = {
      id: "d-9",
      isolation: "component:hero",
      branch: "parity/hero",
      write: true,
      job: {
        agent: "fixer",
        prompt: "Fix it",
        maxTurns: 5,
        maxBudgetUsd: 1,
        task: { card: "C-1", page: "/", attempt: 2 },
      },
    };
    await w.run(agentTask, lease());
    await w.close();
    const mine = readSpans(readEvents(r.dir)).spans.filter(
      (s) => s.task === "d-9" && s.source === "span",
    );
    expect(mine.map((s) => s.kind).sort()).toEqual(["checkout", "task"]);
    expect(mine.find((s) => s.kind === "task")).toMatchObject({
      role: "fixer",
      card: "C-1",
      page: "/",
      attempt: 2,
      name: "agent",
    });
  });
});
