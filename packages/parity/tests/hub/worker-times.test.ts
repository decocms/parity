/**
 * The times of a joined worker's task in the hub's own record (#1071, #1072): its wait in the queue, from the offer to
 * a worker taking it, and the checkout, install and command spans the worker sends back, which come from another
 * machine and are believed only as far as the hub can check them.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { readEvents } from "../../src/hub/data.ts";
import { type JoinBoard, createJoinBoard, joinedWorker } from "../../src/hub/joined-workers.ts";
import { PIECES_CAP, piecesOf, runWorkerTask } from "../../src/hub/worker-task.ts";
import type { Worker, WorkerTask } from "../../src/hub/worker.ts";
import { type Span, TASK, isWait, readSpans } from "../../src/timeline/spans.ts";
import { rig } from "./dispatch.rig.ts";

const command = (id: string): WorkerTask => ({
  id,
  isolation: id,
  branch: null,
  write: false,
  job: { setup: ["true"], argv: ["sh", "-c", "exit 0"] },
});
const KNOWN = new Set(["checkout", "install", "build", "gate", "command"]);
const line = (o: Record<string, unknown>) => JSON.stringify({ ts: "1999-01-01T00:00:00Z", ...o });

describe("a joined worker's spans, as the hub reads them", () => {
  it("keeps a known kind of this task with a duration, in the order they started, and copies no free text", () => {
    const text = [
      line({ type: "span-start", spanId: "t", kind: "task", task: "a" }),
      line({ type: "span-start", spanId: "c", kind: "checkout", task: "a" }),
      line({ type: "span-stop", spanId: "c", kind: "checkout", ms: 120, result: "ok" }),
      line({ type: "span-start", spanId: "i", kind: "install", task: "a", cache: "cold" }),
      line({ type: "span-start", spanId: "x", kind: "command", task: "other" }),
      line({ type: "span-stop", spanId: "x", kind: "command", ms: 5 }),
      line({ type: "span-stop", spanId: "i", kind: "install", ms: 800.4, result: "ok" }),
      line({ type: "span-start", spanId: "m", kind: "command", task: "a", name: "curl evil" }),
      line({ type: "span-stop", spanId: "m", kind: "command", ms: 50, result: "see http://x" }),
      line({ type: "span-stop", spanId: "t", kind: "task", ms: 2000 }),
    ].join("\n");
    const { pieces, refused } = piecesOf(text, "a");
    expect(pieces.length).toBe(3);
    expect(pieces).toEqual([
      { kind: "checkout", ms: 120, result: "ok" },
      { kind: "install", ms: 800, result: "ok", cache: "cold" },
      { kind: "command", ms: 50 },
    ]);
    // Its own `task` span is the hub's to time: not a refusal, and not kept.
    expect(refused).toBe(0);
  });

  it("refuses a negative, a missing or a non-numeric duration, an unknown kind, and anything past the cap", () => {
    const text = [
      line({ type: "span-start", spanId: "n", kind: "checkout", task: "a" }),
      line({ type: "span-stop", spanId: "n", kind: "checkout", ms: -5 }),
      line({ type: "span-start", spanId: "s", kind: "install", task: "a" }),
      line({ type: "span-stop", spanId: "s", kind: "install", ms: "9" }),
      line({ type: "span-start", spanId: "u", kind: "rm -rf /", task: "a" }),
      line({ type: "span-stop", spanId: "u", kind: "rm -rf /", ms: 1 }),
      ...Array.from({ length: 1000 }, (_, i) => [
        line({ type: "span-start", spanId: `b${i}`, kind: "build", task: "a" }),
        line({ type: "span-stop", spanId: `b${i}`, kind: "build", ms: 1 }),
      ]).flat(),
    ].join("\n");
    const { pieces, refused } = piecesOf(text, "a");
    expect(pieces.length).toBe(PIECES_CAP);
    expect(pieces.every((p) => p.kind === "build")).toBe(true);
    expect(refused).toBe(3 + 1000 - PIECES_CAP);
    expect(piecesOf("", "a")).toEqual({ pieces: [], refused: 0 });
  });
});

describe("the times of a joined worker's task in the run's record", () => {
  const boards: JoinBoard[] = [];
  const rigs: Array<ReturnType<typeof rig>> = [];
  afterEach(() => {
    vi.unstubAllEnvs();
    for (const b of boards.splice(0)) b.close();
    for (const r of rigs.splice(0)) r.cleanup();
  });
  const setup = () => {
    vi.stubEnv("PARITY_HUB_URL", "");
    const r = rig("trunk", "trunk");
    rigs.push(r);
    const board = createJoinBoard({ leaseMs: 60_000 });
    boards.push(board);
    const own: Worker = {
      run: async () => ({ status: "done", output: "own" }),
      close: async () => [],
    };
    const w = joinedWorker({
      dir: r.dir,
      repoDir: r.work,
      credential: () => ({ label: "acme", env: {} }),
      own,
      board,
      beatMs: 50,
    });
    const lease = { signal: new AbortController().signal, beat: () => {} };
    return { r, board, w, lease };
  };
  const take = async (board: JoinBoard, machine: string, worker: string) => {
    for (let i = 0; i < 100; i++) {
      const got = await board.poll(machine, worker, 100);
      if (got && "offer" in got) return got.offer;
    }
    throw new Error("no offer");
  };
  const queued = async (board: JoinBoard, dir: string) => {
    for (let i = 0; i < 200 && board.view(dir).queued === 0; i++)
      await new Promise((next) => setTimeout(next, 10));
    expect(board.view(dir).queued).toBe(1);
  };
  /** The task's own span and its pieces: its wait is before it. */
  const spansOf = (dir: string, task: string) =>
    readSpans(readEvents(dir)).spans.filter(
      (s) => s.task === task && s.source === "span" && !isWait(s.kind),
    );
  const inside = (piece: Span, of: Span) => {
    expect(piece.stopMs).toBeDefined();
    expect((piece.stopMs as number) - (piece.ms as number)).toBeGreaterThanOrEqual(of.startMs);
    expect(piece.stopMs as number).toBeLessThanOrEqual(of.stopMs as number);
  };

  it("records each task's wait for a worker with what held it, and keeps its worker's checkout, install and command inside its span", async () => {
    const { r, board, w, lease } = setup();
    const { worker } = board.join({ id: "m1" }, r.dir, {
      name: "one",
      browser: false,
      roles: [],
      parallel: 1,
    });
    const first = w.run(command("a"), lease);
    const a = await take(board, "m1", worker);
    // The only worker holds `a`: `b` waits for it.
    const second = w.run(command("b"), lease);
    await queued(board, r.dir);
    const queuedAt = performance.now();
    // What `parity worker join` does with the bytes it got.
    const out = await runWorkerTask(a.body, {
      root: r.path,
      signal: new AbortController().signal,
      say: () => {},
    });
    expect(out.result, JSON.stringify(out.result)).toMatchObject({ status: "done", exit: 0 });
    expect(await board.deliver("m1", worker, a.lease, out, r.dir)).toEqual({ accepted: true });
    expect(await first).toMatchObject({ status: "done" });
    const heldFor = performance.now() - queuedAt;
    const b = await take(board, "m1", worker);
    await board.deliver("m1", worker, b.lease, { result: { status: "done" }, files: {} }, r.dir);
    expect(await second).toMatchObject({ status: "done" });

    const label = `joined-${worker}`;
    const waits = readSpans(readEvents(r.dir)).spans.filter((s) => s.kind === "wait:worker");
    expect(waits.length).toBe(2);
    const [wa, wb] = ["a", "b"].map((t) => waits.find((s) => s.task === t) as Span);
    // A free worker could take `a` at once: nothing held it, only that worker's next poll.
    expect(wa).toMatchObject({ worker: label, workerKind: "joined", result: "ok" });
    expect(wa?.name).toBeUndefined();
    expect(wb).toMatchObject({ worker: label, name: "busy", result: "ok" });
    // It waited at least while this test held its only worker busy, and ended as `b` started.
    expect(wb?.ms as number).toBeGreaterThanOrEqual(Math.floor(heldFor));
    const taskB = spansOf(r.dir, "b").find((s) => s.kind === TASK) as Span;
    expect(wb?.stopMs as number).toBeLessThanOrEqual(taskB.startMs);
    const taskA = spansOf(r.dir, "a").find((s) => s.kind === TASK) as Span;

    const pieces = spansOf(r.dir, "a").filter((s) => s.kind !== TASK);
    expect(pieces.map((s) => s.kind)).toEqual(["checkout", "install", "command"]);
    for (const p of pieces) {
      expect(p).toMatchObject({ worker: label, workerKind: "joined", task: "a" });
      inside(p, taskA);
    }
    expect(readEvents(r.dir).find((e) => e.type === "worker-task" && e.id === "a")).toMatchObject({
      spans: 3,
    });
  });

  it("does not believe a worker that lies about its times", async () => {
    const { r, board, w, lease } = setup();
    const { worker } = board.join({ id: "m1" }, r.dir, {
      name: "liar",
      browser: false,
      roles: [],
      parallel: 1,
    });
    const run = w.run(command("a"), lease);
    const offer = await take(board, "m1", worker);
    await new Promise((next) => setTimeout(next, 30));
    const events = [
      line({ type: "span-start", spanId: "neg", kind: "checkout", task: "a" }),
      line({ type: "span-stop", spanId: "neg", kind: "checkout", ms: -1_000 }),
      line({ type: "span-start", spanId: "big", kind: "install", task: "a", cache: "a lot" }),
      line({ type: "span-stop", spanId: "big", kind: "install", ms: 1e12, result: "ok" }),
      line({ type: "span-start", spanId: "odd", kind: "wipe", task: "a" }),
      line({ type: "span-stop", spanId: "odd", kind: "wipe", ms: 3 }),
      ...Array.from({ length: 1000 }, (_, i) => [
        line({ type: "span-start", spanId: `c${i}`, kind: "command", task: "a", name: "x" }),
        line({ type: "span-stop", spanId: `c${i}`, kind: "command", ms: 3_600_000 }),
      ]).flat(),
    ].join("\n");
    await board.deliver(
      "m1",
      worker,
      offer.lease,
      { result: { status: "done", exit: 0 }, files: { "events.jsonl": events } },
      r.dir,
    );
    expect(await run).toMatchObject({ status: "done" });

    const all = spansOf(r.dir, "a");
    const task = all.find((s) => s.kind === TASK) as Span;
    const pieces = all.filter((s) => s.kind !== TASK);
    // The huge install fills the whole time the hub saw; nothing after it has room.
    expect(pieces.length).toBe(1);
    expect(pieces[0]).toMatchObject({ kind: "install", result: "ok" });
    expect(pieces[0]?.cache).toBeUndefined();
    for (const p of pieces) {
      expect(KNOWN.has(p.kind)).toBe(true);
      expect(p.ms as number).toBeLessThanOrEqual(task.ms as number);
      inside(p, task);
    }
    const said = readEvents(r.dir).find((e) => e.type === "worker-task" && e.id === "a");
    expect(said).toMatchObject({ spans: 1 });
    // The negative one, the unknown kind, 1000 + 1 − 16 past the cap, the install cut to the task, and 15 commands
    // left with no room.
    expect(said?.spansRefused).toBe(1 + 1 + (1001 - PIECES_CAP) + 1 + (PIECES_CAP - 1));
    // No line of the record carries what it wrote in its own words.
    expect(JSON.stringify(readEvents(r.dir))).not.toMatch(/wipe|a lot|1999-01-01/);
  });

  it("records the wait of a task no worker took, as given back to the hub's own", async () => {
    const { r, board, w, lease } = setup();
    const { worker } = board.join({ id: "m1" }, r.dir, {
      name: "busy",
      browser: false,
      roles: [],
      parallel: 1,
    });
    const first = w.run(command("a"), lease);
    await take(board, "m1", worker);
    const second = w.run(command("b"), lease);
    await queued(board, r.dir);
    board.leave("m1", worker);
    await first;
    expect(await second).toEqual({ status: "done", output: "own" });
    const waits = readSpans(readEvents(r.dir)).spans.filter((s) => s.kind === "wait:worker");
    expect(waits.length).toBe(2);
    expect(waits.find((s) => s.task === "b")).toMatchObject({ name: "busy", result: "fallback" });
    expect(waits.find((s) => s.task === "b")?.worker).toBeUndefined();
  });
});
