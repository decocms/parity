/**
 * A test drive of joined workers (#1071), with real processes on loopback: the hub's server in this process, each
 * worker a `bun` process running the real `joinWorker`, a fake agent in place of the model. A queue of independent
 * tasks goes through `lendTo`, as the loops hand theirs over, and a `lost` one is handed over again, as the loops do.
 *
 * Two phases. In the first, the worker holding a task is killed: its lease runs out and the other worker does the task.
 * In the second, a worker joins while the migration runs, and the one holding a task is stopped (SIGSTOP) long enough
 * to lose it; when it wakes it answers, late, and the hub refuses the answer and changes nothing. Every task is done
 * exactly once, and each branch at the remote holds the one commit of the worker whose lease was live.
 */
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readEvents } from "../../src/hub/data.ts";
import { createJoinBoard, joinedWorker } from "../../src/hub/joined-workers.ts";
import { type TaskResult, type WorkerTask, lendTo, localWorker } from "../../src/hub/worker.ts";
import { createAccounts } from "../../src/server/hub-accounts.ts";
import { startHub } from "../../src/server/hub.ts";
import { waitFor } from "../helpers/wait-for.ts";
import { git, rig } from "./dispatch.rig.ts";

const FIXTURE = join(import.meta.dirname, "worker-join.fixture.ts");
const KEY = { ANTHROPIC_API_KEY: `sk-ant-api03-${"d".repeat(24)}` };

describe("joined workers, on loopback, with real processes", () => {
  const r = rig("trunk", "trunk");
  const state = join(r.path, "state");
  const roots = join(r.path, "roots");
  const board = createJoinBoard({ leaseMs: 2_000 });
  let hub: Awaited<ReturnType<typeof startHub>>;
  let credential = "";
  const procs: Record<string, ChildProcess & { code?: number | null }> = {};
  const ownRan: string[] = [];

  beforeAll(async () => {
    mkdirSync(state);
    mkdirSync(roots);
    const accountsDir = join(r.path, "accounts");
    const made = createAccounts({ dir: accountsDir }).createMachine({ name: "drive" });
    credential = String(made.body.credential);
    hub = await startHub({
      port: 0,
      uiDir: "",
      migrations: [{ id: "acme", dir: r.dir }],
      accountsDir,
      joinBoard: board,
    });
  });
  afterAll(async () => {
    for (const p of Object.values(procs))
      if (p.exitCode === null && p.signalCode === null) p.kill("SIGKILL");
    board.close();
    await hub?.close();
    r.cleanup();
  });

  const start = (name: string) => {
    const root = join(roots, name);
    const p = spawn("bun", [FIXTURE], {
      cwd: join(import.meta.dirname, "..", ".."),
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        ...{ DRIVE_HUB: hub.url, DRIVE_STATE: state, DRIVE_NAME: name, DRIVE_ROOT: root },
        PARITY_MACHINE_TOKEN: credential,
      },
      stdio: ["ignore", "ignore", "pipe"],
    }) as ChildProcess & { code?: number | null };
    let err = "";
    p.stderr?.on("data", (b) => {
      err = (err + b).slice(-4000);
    });
    p.once("exit", (code) => {
      p.code = code;
    });
    Object.assign(p, { err: () => err });
    procs[name] = p;
    return p;
  };
  const joined = () => board.view(r.dir).workers;

  const worker = joinedWorker({
    dir: r.dir,
    repoDir: r.work,
    credential: () => ({ label: "drive", env: KEY }),
    own: localWorker({
      dir: r.dir,
      repoDir: r.work,
      dispatch: async (i) => {
        ownRan.push(String(i.id));
        return {
          status: "done",
          dispatchId: String(i.id),
          sessionId: null,
          costUsd: null,
          stepsLost: 0,
        };
      },
    }),
    board,
    beatMs: 100,
  });
  const task = (id: string): WorkerTask => ({
    id,
    isolation: id,
    branch: `fix/${id}`,
    write: true,
    job: { agent: "fixer", prompt: `Fix ${id}`, maxTurns: 5, maxBudgetUsd: 1 },
  });
  /** The loops' way: a lost task is handed over again. */
  const results: Array<{ id: string; r: TaskResult }> = [];
  const drive = (ids: string[]) =>
    Promise.all(
      ids.map(async (id) => {
        for (let attempt = 0; attempt < 5; attempt++) {
          const got = await lendTo(worker, task(id), new AbortController().signal, 500);
          results.push({ id, r: got });
          if (got.status !== "lost") return got;
        }
        throw new Error(`${id} was lost five times`);
      }),
    );
  const holder = (id: string) =>
    readdirSync(state)
      .find((f) => f.startsWith(`started-${id}-`))
      ?.slice(`started-${id}-`.length);
  const commitsOn = (id: string) =>
    git(r.remote, "log", "--format=%s", `trunk..fix/${id}`).split("\n").filter(Boolean);

  it("kills the worker holding a task: its lease runs out and the other does it, once", async () => {
    start("alpha");
    start("beta");
    expect(await waitFor(() => joined().length === 2, 20_000)).toBe(true);
    const done = drive(["t1", "t2", "hold-1"]);
    expect(await waitFor(() => !!holder("hold-1"), 30_000)).toBe(true);
    const killed = holder("hold-1") as string;
    procs[killed]?.kill("SIGKILL");
    const out = await done;
    expect(out.map((x) => x.status)).toEqual(["done", "done", "done"]);
    expect(results.filter((x) => x.id === "hold-1").map((x) => x.r.status)).toEqual([
      "lost",
      "done",
    ]);
    for (const id of ["t1", "t2", "hold-1"]) expect(commitsOn(id), id).toHaveLength(1);
    const other = killed === "alpha" ? "beta" : "alpha";
    expect(commitsOn("hold-1")).toEqual([`hold-1 by ${other}`]);
    // Events say who did each task: cost and time compared per worker.
    const stops = readEvents(r.dir).filter((e) => e.type === "agent-stop");
    expect(stops.length).toBe(3);
    for (const e of stops) expect(String(e.worker)).toMatch(/^joined-[0-9a-f]{12}$/);
    expect(ownRan).toEqual([]);
  }, 120_000);

  it("takes a worker that joins while it runs, and refuses a late answer without changing anything", async () => {
    start("gamma");
    expect(await waitFor(() => joined().length === 2, 20_000)).toBe(true);
    const before = results.length;
    const done = drive(["hold-2", "t3", "t4"]);
    expect(await waitFor(() => !!holder("hold-2"), 30_000)).toBe(true);
    const slept = holder("hold-2") as string;
    procs[slept]?.kill("SIGSTOP");
    // The other one does the three, hold-2 after its lease was lost.
    const out = await done;
    expect(out.map((x) => x.status)).toEqual(["done", "done", "done"]);
    expect(
      results.slice(before).filter((x) => x.r.status === "lost").length,
    ).toBeGreaterThanOrEqual(1);
    const awake = commitsOn("hold-2");
    expect(awake).toHaveLength(1);
    expect(awake[0]).not.toContain(slept);
    // It wakes, finishes and answers under the lease it lost.
    writeFileSync(join(state, "release-hold-2"), "");
    procs[slept]?.kill("SIGCONT");
    expect(
      await waitFor(
        () => readEvents(r.dir).some((e) => e.type === "worker-answer-refused"),
        30_000,
      ),
    ).toBe(true);
    expect(commitsOn("hold-2")).toEqual(awake);
    expect(readEvents(r.dir).filter((e) => e.type === "agent-stop").length).toBe(6);
    // Every task once, and nothing ran on the hub's own worker.
    const doneIds = results
      .filter((x) => x.r.status === "done")
      .map((x) => x.id)
      .sort();
    expect(doneIds).toEqual(["hold-1", "hold-2", "t1", "t2", "t3", "t4"]);
    expect(ownRan).toEqual([]);
  }, 120_000);

  it("leaves on Ctrl-C, and removes what it made", async () => {
    const live = Object.entries(procs).filter(
      ([, p]) => p.exitCode === null && p.signalCode === null,
    );
    expect(live.length).toBe(2);
    for (const [, p] of live) p.kill("SIGINT");
    expect(await waitFor(() => live.every(([, p]) => p.code !== undefined), 30_000)).toBe(true);
    for (const [name, p] of live) {
      expect(p.code, name).toBe(0);
      expect(readdirSync(join(roots, name)), name).toEqual([]);
    }
    expect(await waitFor(() => joined().length === 0, 10_000)).toBe(true);
    // A machine-wide check of what the test left: only the killed worker's folder, which it never got to remove.
    expect(existsSync(roots)).toBe(true);
    expect(
      execFileSync("git", ["-C", r.work, "for-each-ref", "refs/parity/joined"], {
        encoding: "utf8",
      }),
    ).toBe("");
  }, 60_000);
});
