/**
 * Production's recording on a joined computer, with real processes on loopback: the hub's server in this process, the
 * worker a `bun` process running the real `joinWorker` (worker-join.fixture.ts, a fake agent that writes what its
 * task's `.parity/golden` held). One download for two tasks that start together; a new recording fetched again; a
 * download cut halfway never used, the task on live production and the migration's log saying so; a worker of another
 * migration refused; the copy gone when the worker leaves.
 */
import { type ChildProcess, spawn } from "node:child_process";
import {
  chmodSync,
  closeSync,
  existsSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readEvents } from "../../src/hub/data.ts";
import { goldenId } from "../../src/hub/golden-copy.ts";
import { createJoinBoard, joinedWorker } from "../../src/hub/joined-workers.ts";
import { type WorkerTask, lendTo, localWorker } from "../../src/hub/worker.ts";
import { createAccounts } from "../../src/server/hub-accounts.ts";
import { startHub } from "../../src/server/hub.ts";
import { waitFor } from "../helpers/wait-for.ts";
import { rig } from "./dispatch.rig.ts";

const FIXTURE = join(import.meta.dirname, "worker-join.fixture.ts");
const KEY = { ANTHROPIC_API_KEY: `sk-ant-api03-${"d".repeat(24)}` };

describe("a joined computer's one copy of production's recording", () => {
  const r = rig("trunk", "trunk");
  const state = join(r.path, "state");
  const roots = join(r.path, "roots");
  const other = join(r.path, "other", ".parity");
  const board = createJoinBoard({ leaseMs: 5_000 });
  let hub: Awaited<ReturnType<typeof startHub>>;
  let credential = "";
  const procs: Record<string, ChildProcess & { code?: number | null; err?: () => string }> = {};
  const ownRan: string[] = [];

  /** A recording as `replaceGolden` leaves one: a new folder in place of the old, with a large image in it. */
  const record = (marker: string) => {
    const g = join(r.dir, "golden");
    if (existsSync(g)) {
      chmodSync(join(g, "files", "big.png"), 0o644);
      rmSync(g, { recursive: true });
    }
    mkdirSync(join(g, "files"), { recursive: true });
    writeFileSync(join(g, "context.json"), JSON.stringify({ recordedAt: marker }));
    writeFileSync(join(g, "marker.txt"), marker);
    // Large enough that two tasks taken together are both waiting while it downloads.
    const big = openSync(join(g, "files", "big.png"), "w");
    ftruncateSync(big, 48 << 20);
    closeSync(big);
    return goldenId(r.dir) as string;
  };

  beforeAll(async () => {
    mkdirSync(state);
    mkdirSync(roots);
    mkdirSync(other, { recursive: true });
    const accountsDir = join(r.path, "accounts");
    credential = String(
      createAccounts({ dir: accountsDir }).createMachine({ name: "drive" }).body.credential,
    );
    hub = await startHub({
      ...{ port: 0, uiDir: "", accountsDir, joinBoard: board },
      migrations: [
        { id: "acme", dir: r.dir },
        { id: "other", dir: other },
      ],
    });
  });
  afterAll(async () => {
    for (const p of Object.values(procs))
      if (p.exitCode === null && p.signalCode === null) p.kill("SIGKILL");
    board.close();
    await hub?.close();
    const g = join(r.dir, "golden", "files", "big.png");
    if (existsSync(g)) chmodSync(g, 0o644);
    r.cleanup();
  });

  const start = (name: string, migration = "acme") => {
    const p = spawn("bun", [FIXTURE], {
      cwd: join(import.meta.dirname, "..", ".."),
      env: {
        ...{ PATH: process.env.PATH, HOME: process.env.HOME },
        ...{ DRIVE_HUB: hub.url, DRIVE_STATE: state, DRIVE_NAME: name },
        ...{ DRIVE_ROOT: join(roots, name), DRIVE_MIGRATION: migration, DRIVE_PARALLEL: "2" },
        PARITY_MACHINE_TOKEN: credential,
      },
      stdio: ["ignore", "ignore", "pipe"],
    }) as ChildProcess & { code?: number | null; err?: () => string };
    let err = "";
    p.stderr?.on("data", (b) => {
      err = (err + b).slice(-4000);
    });
    p.once("exit", (code) => {
      p.code = code;
    });
    p.err = () => err;
    procs[name] = p;
    return p;
  };

  const worker = joinedWorker({
    ...{ dir: r.dir, repoDir: r.work, board, beatMs: 100 },
    credential: () => ({ label: "drive", env: KEY }),
    own: localWorker({
      ...{ dir: r.dir, repoDir: r.work },
      dispatch: async (i) => {
        ownRan.push(String(i.id));
        return {
          ...{ status: "done", dispatchId: String(i.id), sessionId: null },
          ...{ costUsd: null, stepsLost: 0 },
        };
      },
    }),
  });
  const task = (id: string): WorkerTask => ({
    ...{ id, isolation: id, branch: `fix/${id}`, write: true },
    job: {
      agent: "fixer",
      prompt: `Fix ${id}\ngolden_dir: ${join(r.dir, "golden")}\n`,
      maxTurns: 5,
      maxBudgetUsd: 1,
    },
  });
  const drive = (...ids: string[]) =>
    Promise.all(ids.map((id) => lendTo(worker, task(id), new AbortController().signal, 500)));
  const saw = (id: string) =>
    JSON.parse(readFileSync(join(state, `saw-${id}-alpha`), "utf8")) as {
      marker: string | null;
      line: boolean;
    };
  const sent = () => r.events("worker-golden-sent");
  const copies = () => {
    const at = join(roots, "alpha", "golden");
    return existsSync(at) ? readdirSync(at) : [];
  };
  const door = (migration: string, body: object) =>
    fetch(`${hub.url}/m/${migration}/api/worker/golden`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${credential}` },
      body: JSON.stringify(body),
    });

  it("downloads it once for two tasks that start together, and each reads it", async () => {
    const first = record("first");
    start("alpha");
    expect(
      await waitFor(() => board.view(r.dir).workers.length === 1, 20_000),
      procs.alpha?.err?.(),
    ).toBe(true);
    const out = await drive("t1", "t2");
    expect(out.map((x) => x.status)).toEqual(["done", "done"]);
    for (const id of ["t1", "t2"]) expect(saw(id)).toEqual({ marker: "first", line: true });
    expect(sent()).toHaveLength(1);
    expect(sent()[0]).toMatchObject({ golden: first, ok: true, files: 3 });
    expect(copies()).toEqual([first]);
    expect(r.events("worker-golden-missing")).toEqual([]);
    expect(ownRan).toEqual([]);
  }, 120_000);

  it("fetches a new recording again, and keeps only that one", async () => {
    const second = record("second");
    const out = await drive("t3");
    expect(out[0]?.status).toBe("done");
    expect(saw("t3")).toEqual({ marker: "second", line: true });
    expect(sent()).toHaveLength(2);
    expect(sent()[1]).toMatchObject({ golden: second, ok: true });
    expect(await waitFor(() => copies().join() === second, 10_000)).toBe(true);
  }, 120_000);

  it.skipIf(process.getuid?.() === 0)(
    "never uses a download cut halfway: the task reads live production, and the log says so",
    async () => {
      const third = record("third");
      // `tar` stops at a file it cannot read, after it sent what came before: the body is cut.
      chmodSync(join(r.dir, "golden", "files", "big.png"), 0);
      const out = await drive("t4");
      expect(out[0]?.status).toBe("done");
      expect(saw("t4")).toEqual({ marker: null, line: false });
      expect(sent().at(-1)).toMatchObject({ golden: third, ok: false });
      const missing = r.events("worker-golden-missing");
      expect(missing).toHaveLength(1);
      expect(missing[0]).toMatchObject({ id: "t4", instead: "live" });
      expect(String(missing[0]?.worker)).toMatch(/^joined-[0-9a-f]{12}$/);
      expect(copies()).not.toContain(third);
      expect(copies().filter((f) => f.includes("part"))).toEqual([]);
    },
    120_000,
  );

  it("refuses the recording to a worker of another migration", async () => {
    const id = record("fourth");
    start("beta", "other");
    expect(await waitFor(() => board.view(other).workers.length === 1, 20_000)).toBe(true);
    const beta = board.view(other).workers[0]?.id as string;
    const alpha = board.view(r.dir).workers[0]?.id as string;
    const refused = await door("acme", { worker: beta, golden: id });
    expect(refused.status).toBe(410);
    expect(refused.headers.get("x-parity-golden")).toBeNull();
    await refused.body?.cancel();
    // No credential at all: the door's one 401.
    const none = await fetch(`${hub.url}/m/acme/api/worker/golden`, {
      method: "POST",
      body: JSON.stringify({ worker: alpha, golden: id }),
    });
    expect(none.status).toBe(401);
    await none.body?.cancel();
    // The control: this migration's own worker gets it.
    const mine = await door("acme", { worker: alpha, golden: id });
    expect(mine.status).toBe(200);
    expect(mine.headers.get("x-parity-golden")).toBe(id);
    await mine.body?.cancel();
  }, 60_000);

  it("removes its copy when it leaves", async () => {
    expect(copies().length).toBeGreaterThan(0);
    for (const name of ["alpha", "beta"]) procs[name]?.kill("SIGINT");
    expect(
      await waitFor(() => ["alpha", "beta"].every((n) => procs[n]?.code !== undefined), 30_000),
    ).toBe(true);
    expect(procs.alpha?.code, procs.alpha?.err?.()).toBe(0);
    expect(existsSync(join(roots, "alpha", "golden"))).toBe(false);
  }, 60_000);
});
