/**
 * Two computers as two sandboxes (#1071): the hub's server and the real porting loop in this process, the second
 * computer a `bun` process running the real `joinWorker`. Fake porters, no model; the capacity of each one is faked.
 * Six components that need nothing of each other: who ports them, and how many at once on each machine.
 */
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { type Server, type Socket, connect, createServer } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createJoinBoard, joinedWorker } from "../../src/hub/joined-workers.ts";
import { type PortingGitHub, runPorting } from "../../src/hub/porting.ts";
import { localWorker } from "../../src/hub/worker.ts";
import { createAccounts } from "../../src/server/hub-accounts.ts";
import { startHub } from "../../src/server/hub.ts";
import { waitFor } from "../helpers/wait-for.ts";
import { git } from "./dispatch.rig.ts";
import { store } from "./porting.rig.ts";
import { type Ran, port } from "./two-machines.porter.ts";

const NAMES = ["Ant", "Bee", "Cat", "Dog", "Elk", "Fox"];
const API_KEY = { ANTHROPIC_API_KEY: `sk-ant-api03-${"d".repeat(24)}` };
const LOGIN = { CLAUDE_CODE_OAUTH_TOKEN: `sk-ant-oat01-${"h".repeat(40)}` };

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const f of cleanups.splice(0).reverse()) await f();
});

interface World {
  hubSlots: number;
  /** The second computer: how many fit by its capacity, and its `--parallel`. Absent = none joins. */
  second?: { slots: number; parallel: number };
  ms?: number;
  /** How many the first porters wait for (`two-machines.porter.ts`). */
  together?: number;
  budget?: object;
  /** The migration is this organization's, and the hub is on a subscription. */
  org?: string;
  subscriptionOrg?: string;
}

/** What the most at once was, by their own clocks (one machine's here). */
const peak = (ran: Ran[]) =>
  Math.max(0, ...ran.map((a) => ran.filter((b) => b.from <= a.from && a.from < b.to).length));

async function world(w: World) {
  const s = store();
  cleanups.push(s.cleanup);
  for (const n of NAMES) writeFileSync(join(s.source, "sections", `${n}.tsx`), "export {};\n");
  // A brief names the source, which goes to another computer at its cut.
  execFileSync("git", ["init", "-q", s.source]);
  git(s.source, "add", "-A");
  git(s.source, "-c", "user.name=qa", "-c", "user.email=qa@example.com", "commit", "-qm", "cut");
  const raw = JSON.parse(readFileSync(join(s.dir, "migration.json"), "utf8"));
  s.put("migration.json", {
    ...raw,
    source: { ...raw.source, snapshot: { sha: git(s.source, "rev-parse", "HEAD") } },
    budget: { maxParallel: 3, ...w.budget },
  });
  s.only(...NAMES);
  const state = join(s.path, "state");
  mkdirSync(state);
  const accountsDir = join(s.path, "accounts");
  const made = createAccounts({ dir: accountsDir }).createMachine({
    name: "second",
    ...(w.org ? { org: w.org } : {}),
  });
  const board = createJoinBoard({ leaseMs: 20_000 });
  const hub = await startHub({
    ...{ port: 0, uiDir: "", accountsDir, joinBoard: board },
    subscriptionOrg: w.subscriptionOrg,
    migrations: [{ id: "acme", dir: s.dir, orgId: w.org }],
  });
  cleanups.push(async () => {
    board.close();
    await hub.close();
  });
  let err = "";
  if (w.second) {
    const p: ChildProcess = spawn("bun", [join(import.meta.dirname, "two-machines.fixture.ts")], {
      cwd: join(import.meta.dirname, "..", ".."),
      env: {
        ...{ PATH: process.env.PATH, HOME: process.env.HOME },
        ...{ DRIVE_HUB: hub.url, DRIVE_STATE: state, DRIVE_ROOT: join(s.path, "second") },
        DRIVE_SLOTS: String(w.second.slots),
        DRIVE_PARALLEL: String(w.second.parallel),
        DRIVE_MS: String(w.ms ?? 1_500),
        DRIVE_TOGETHER: String(w.together ?? 1),
        PARITY_MACHINE_TOKEN: String(made.body.credential),
        ...(w.org ? { DRIVE_OWN_ACCOUNT: "1", ...LOGIN } : {}),
      },
      stdio: ["ignore", "ignore", "pipe"],
    });
    p.stderr?.on("data", (b) => {
      err += b;
    });
    cleanups.push(async () => {
      if (p.exitCode !== null) return;
      const gone = new Promise((done) => p.once("exit", done));
      p.kill("SIGTERM");
      await gone;
    });
    expect(await waitFor(() => board.view(s.dir).workers.length === 1, 20_000), err).toBe(true);
  }
  const prs: string[] = [];
  const github: PortingGitHub = {
    find: async (branch) =>
      prs.includes(branch)
        ? { pr: 1, state: "open", head: git(s.remote, "rev-parse", branch) }
        : null,
    open: async (p) => prs.push(p.branch),
  };
  const out = await runPorting(
    { dir: s.dir },
    {
      ...{ github, repoDir: s.work, pollMs: 50, admits: () => w.hubSlots > 0 },
      worker: joinedWorker({
        ...{ dir: s.dir, repoDir: s.work, board, beatMs: 100 },
        credential: () => ({ label: "drive", env: w.org ? LOGIN : API_KEY }),
        room: () => ({ slots: w.hubSlots, max: 3 }),
        own: localWorker({
          ...{ dir: s.dir, repoDir: s.work, pollMs: 20 },
          dispatch: port("hub", state, w.ms ?? 1_500, w.together),
        }),
      }),
    },
  );
  const file = join(state, "ran.jsonl");
  const ran: Ran[] = existsSync(file)
    ? readFileSync(file, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l))
    : [];
  const on = (at: string) => ran.filter((r) => r.at === at);
  const ms = ran.length
    ? Math.max(...ran.map((r) => r.to)) - Math.min(...ran.map((r) => r.from))
    : 0;
  return { s, out, ran, hub: on("hub"), second: on("second"), ms, err, board };
}

const allPorted = (w: Awaited<ReturnType<typeof world>>) => {
  expect(w.out.reason).toMatch(/PR 1 .* is ready/s);
  expect(Object.values(w.s.status())).toEqual(NAMES.map(() => "done"));
  const again = w.s.ends("port").filter((e) => e.outcome !== "ok");
  expect(again.map((e) => `${e.outcome}: ${e.reason}`)).toEqual([]);
  expect(w.ran.map((r) => r.component).sort()).toEqual(NAMES);
};

describe("two computers, each with its own room", () => {
  it("sends every port to the second one while the hub's is full, as many at once as it takes", async () => {
    const w = await world({ hubSlots: 0, second: { slots: 4, parallel: 4 }, together: 4 });
    allPorted(w);
    expect(w.hub).toEqual([]);
    expect(peak(w.second)).toBe(4);
  }, 120_000);

  it("keeps every port on the hub's while the second one is full", async () => {
    const w = await world({ hubSlots: 5, second: { slots: 0, parallel: 4 }, together: 3 });
    allPorted(w);
    expect(w.second).toEqual([]);
    expect(peak(w.hub)).toBe(3);
  }, 120_000);

  it("uses both, each to its own ceiling, and the total is their sum", async () => {
    const w = await world({
      hubSlots: 5,
      second: { slots: 3, parallel: 3 },
      ms: 3_000,
      together: 6,
    });
    allPorted(w);
    expect(peak(w.hub)).toBe(3);
    expect(peak(w.second)).toBe(3);
    expect(peak(w.ran)).toBe(6);
    const alone = await world({ hubSlots: 5, ms: 3_000, together: 3 });
    allPorted(alone);
    expect(peak(alone.ran)).toBe(3);
    console.info(`6 ports of 3 s: hub alone ${alone.ms} ms, both ${w.ms} ms`);
    expect(w.ms).toBeLessThan(alone.ms);
  }, 180_000);

  it("spends no more because there are two: the run's limit on dispatches and dollars is one", async () => {
    const both = { hubSlots: 5, second: { slots: 3, parallel: 3 } };
    const four = await world({ ...both, budget: { porting: { dispatches: 4 } } });
    expect(four.ran).toHaveLength(4);
    expect(four.out.reason).toMatch(/4 of 4 dispatches/);
    // What is in flight counts at its whole ceiling, on whichever machine it is: room for two, never for six.
    const { AGENT_LIMITS } = await import("../../src/hub/page-loop-steps.ts");
    const usd = (AGENT_LIMITS.porter?.maxBudgetUsd as number) * 2;
    const two = await world({ ...both, budget: { porting: { usd } } });
    expect(two.ran.length).toBeGreaterThanOrEqual(2);
    expect(peak(two.ran)).toBeLessThanOrEqual(2);
    expect(two.ran.length * 0.25).toBeLessThanOrEqual(usd);
  }, 180_000);

  it("runs agents on the second one's own login, for the one organization the operator allowed", async () => {
    const mine = { hubSlots: 0, second: { slots: 4, parallel: 4 }, org: "org_example", ms: 300 };
    const yes = await world({ ...mine, subscriptionOrg: "org_example" });
    allPorted(yes);
    expect(yes.hub).toEqual([]);
    expect(yes.second.every((r) => r.login)).toBe(true);
    // Another organization on that list changes nothing for this one: refused, and its agents stay on the hub's.
    const no = await world({ ...mine, subscriptionOrg: "org_other" });
    allPorted(no);
    expect(no.second).toEqual([]);
    expect(no.err).toContain("did not take this computer's own account");
    expect(no.board.view(no.s.dir).workers[0]).toMatchObject({
      account: "hub",
      commandsOnly: true,
    });
    // The hub's own is full: one at a time, as a machine with no room always ran.
    expect(peak(no.hub)).toBe(1);
  }, 120_000);
});

describe("the second computer, when the way to the hub goes away", () => {
  it("joins again by itself after the hub restarts behind a tunnel, and after the tunnel drops", async () => {
    const s = store();
    cleanups.push(s.cleanup);
    const state = join(s.path, "state");
    mkdirSync(state);
    const accountsDir = join(s.path, "accounts");
    const made = createAccounts({ dir: accountsDir }).createMachine({ name: "second" });
    let hubPort = 0;
    const start = async () => {
      const board = createJoinBoard({ leaseMs: 4_000 });
      const hub = await startHub({
        ...{ port: 0, uiDir: "", accountsDir, joinBoard: board },
        migrations: [{ id: "acme", dir: s.dir }],
      });
      hubPort = Number(new URL(hub.url).port);
      const stop = async () => {
        board.close();
        await hub.close();
      };
      cleanups.push(stop);
      return { board, stop };
    };
    const open = new Set<Socket>();
    const tunnel = (at: number) =>
      new Promise<Server>((done) => {
        const t = createServer((a) => {
          const b = connect(hubPort, "127.0.0.1");
          for (const x of [a, b]) {
            open.add(x);
            x.on("error", () => {});
            x.on("close", () => [a, b].map((y) => y.destroy()));
          }
          a.pipe(b).pipe(a);
        }).listen(at, "127.0.0.1", () => done(t));
      });
    const drop = (t: Server) => {
      for (const x of open) x.destroy();
      return new Promise((done) => t.close(done));
    };
    const first = await start();
    let t = await tunnel(0);
    const at = (t.address() as { port: number }).port;
    cleanups.push(() => drop(t));
    const p = spawn("bun", [join(import.meta.dirname, "two-machines.fixture.ts")], {
      cwd: join(import.meta.dirname, "..", ".."),
      env: {
        ...{ PATH: process.env.PATH, HOME: process.env.HOME, DRIVE_STATE: state, DRIVE_MS: "1" },
        ...{ DRIVE_HUB: `http://127.0.0.1:${at}`, DRIVE_ROOT: join(s.path, "second") },
        ...{ DRIVE_SLOTS: "2", DRIVE_PARALLEL: "2" },
        PARITY_MACHINE_TOKEN: String(made.body.credential),
      },
      stdio: "ignore",
    });
    cleanups.push(async () => {
      const gone = new Promise((done) => p.once("exit", done));
      if (p.exitCode === null && p.kill("SIGKILL")) await gone;
    });
    const here = (b: typeof first.board) => b.view(s.dir).workers.length === 1;
    expect(await waitFor(() => here(first.board), 20_000)).toBe(true);
    expect(first.board.view(s.dir).workers[0]?.room).toMatchObject({ slots: 2 });
    await first.stop();
    const second = await start();
    expect(await waitFor(() => here(second.board), 30_000)).toBe(true);
    // Away for longer than its lease: the hub gives it up, and it comes back as a new one.
    const was = second.board.view(s.dir).workers[0]?.id;
    await drop(t);
    expect(await waitFor(() => !second.board.view(s.dir).workers.length, 20_000)).toBe(true);
    t = await tunnel(at);
    expect(await waitFor(() => here(second.board), 40_000)).toBe(true);
    expect(second.board.view(s.dir).workers[0]?.id).not.toBe(was);
    expect(p.exitCode).toBeNull();
  }, 120_000);
});
