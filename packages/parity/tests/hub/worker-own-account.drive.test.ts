/**
 * A test drive of joined workers that bring their own account (#1071, `parity worker join --own-account`), with real
 * processes on loopback: the hub's server in this process on a subscription login, which the relay cannot carry, and
 * each worker a `bun` process running the real `joinWorker` with a fake agent (worker-join.fixture.ts).
 *
 * In order: a worker with its own account does an agent task the hub could not lend out; one whose account is out is
 * skipped, and the run goes on; one without `--own-account` leaves agent tasks on the hub's own; an organization's
 * migration refuses the offer. Last, the worker's login is looked for in everything the hub wrote and said, and in the
 * workers' folders and output: it is nowhere.
 */
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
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
/** The hub's own login: a subscription, which the relay does not carry. */
const HUB_LOGIN = { CLAUDE_CODE_OAUTH_TOKEN: `sk-ant-oat01-${"h".repeat(40)}` };
/** The worker's own login, in its environment as a person's shell would have it. */
const SECRET = `sk-ant-oat01-WORKER${"w".repeat(40)}`;
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

/** Every file under `root`, read as text: what a person who opens the folder could find. */
function filesUnder(root: string): Array<[string, string]> {
  if (!existsSync(root)) return [];
  const out: Array<[string, string]> = [];
  const walk = (d: string) => {
    for (const f of readdirSync(d)) {
      const p = join(d, f);
      const st = statSync(p, { throwIfNoEntry: false });
      if (!st) continue;
      if (st.isDirectory()) walk(p);
      else if (st.isFile()) out.push([p, readFileSync(p).toString("latin1")]);
    }
  };
  walk(root);
  return out;
}

describe("joined workers with their own account, on loopback, with real processes", () => {
  const r = rig("trunk", "trunk");
  const org = rig("trunk", "trunk");
  const state = join(r.path, "state");
  const roots = join(r.path, "roots");
  const board = createJoinBoard({ leaseMs: 2_000 });
  let hub: Awaited<ReturnType<typeof startHub>>;
  const cred = { plain: "", org: "" };
  const procs: Record<string, ChildProcess & { code?: number | null; err: () => string }> = {};
  const ownRan: string[] = [];
  /** What the hub's process printed while it ran. */
  let said = "";
  const writes = { out: process.stdout.write, err: process.stderr.write };
  const consoles: Partial<Record<"log" | "error" | "warn" | "info", (...a: unknown[]) => void>> =
    {};

  beforeAll(async () => {
    mkdirSync(state);
    mkdirSync(roots);
    const tee = (w: typeof process.stdout.write, stream: NodeJS.WriteStream) =>
      ((chunk: unknown, ...rest: unknown[]) => {
        said += String(chunk);
        return (w as (...a: unknown[]) => boolean).call(stream, chunk, ...rest);
      }) as typeof process.stdout.write;
    process.stdout.write = tee(writes.out, process.stdout);
    process.stderr.write = tee(writes.err, process.stderr);
    // vitest takes console's lines before they reach a stream.
    for (const k of ["log", "error", "warn", "info"] as const) {
      const was = console[k];
      consoles[k] = was;
      console[k] = (...a: unknown[]) => {
        said += `${a.map(String).join(" ")}\n`;
        was(...a);
      };
    }
    const accountsDir = join(r.path, "accounts");
    const accounts = createAccounts({ dir: accountsDir });
    cred.plain = String(accounts.createMachine({ name: "drive" }).body.credential);
    cred.org = String(
      accounts.createMachine({ name: "drive-org", org: "org_example" }).body.credential,
    );
    hub = await startHub({
      port: 0,
      uiDir: "",
      migrations: [
        { id: "acme", dir: r.dir },
        { id: "org-mig", dir: org.dir, orgId: "org_example" },
      ],
      accountsDir,
      joinBoard: board,
    });
  });
  afterAll(async () => {
    process.stdout.write = writes.out;
    process.stderr.write = writes.err;
    Object.assign(console, consoles);
    for (const p of Object.values(procs))
      if (p.exitCode === null && p.signalCode === null) p.kill("SIGKILL");
    board.close();
    await hub?.close();
    r.cleanup();
    org.cleanup();
  });

  const start = (name: string, extra: Record<string, string> = {}, credential = cred.plain) => {
    const p = spawn("bun", [FIXTURE], {
      cwd: join(import.meta.dirname, "..", ".."),
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        ...{
          DRIVE_HUB: hub.url,
          DRIVE_STATE: state,
          DRIVE_NAME: name,
          DRIVE_ROOT: join(roots, name),
        },
        PARITY_MACHINE_TOKEN: credential,
        CLAUDE_CODE_OAUTH_TOKEN: SECRET,
        ...extra,
      },
      stdio: ["ignore", "ignore", "pipe"],
    }) as ChildProcess & { code?: number | null; err: () => string };
    let err = "";
    p.stderr?.on("data", (b) => {
      err += b;
    });
    p.once("exit", (code) => {
      p.code = code;
    });
    p.err = () => err;
    procs[name] = p;
    return p;
  };
  const leave = async (...names: string[]) => {
    for (const n of names) procs[n]?.kill("SIGINT");
    expect(await waitFor(() => names.every((n) => procs[n]?.code !== undefined), 30_000)).toBe(
      true,
    );
  };
  const joined = (dir = r.dir) => board.view(dir).workers;
  const named = (name: string, dir = r.dir) => joined(dir).find((w) => w.name === name);

  const hubWorker = (dir: string, work: string) =>
    joinedWorker({
      dir,
      repoDir: work,
      credential: () => ({ label: "drive", env: HUB_LOGIN }),
      own: localWorker({
        dir,
        repoDir: work,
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
  const acme = hubWorker(r.dir, r.work);
  const task = (id: string): WorkerTask => ({
    id,
    isolation: id,
    branch: `fix/${id}`,
    write: true,
    job: { agent: "fixer", prompt: `Fix ${id}`, maxTurns: 5, maxBudgetUsd: 1 },
  });
  const lend = (id: string, worker = acme): Promise<TaskResult> =>
    lendTo(worker, task(id), new AbortController().signal, 500);
  const ranOn = (id: string) =>
    readdirSync(state)
      .filter((f) => f.startsWith(`started-${id}-`))
      .map((f) => f.slice(`started-${id}-`.length));
  const how = (id: string, name: string) =>
    JSON.parse(readFileSync(join(state, `how-${id}-${name}`), "utf8")) as {
      relay: boolean;
      login: string;
      envLogin: boolean;
    };
  const commitsOn = (id: string) =>
    git(r.remote, "log", "--format=%s", `trunk..fix/${id}`).split("\n").filter(Boolean);

  it("does an agent task on the worker's own account when the hub's login cannot go through the relay", async () => {
    start("ana", { DRIVE_OWN_ACCOUNT: "1" });
    expect(await waitFor(() => !!named("ana"), 20_000)).toBe(true);
    expect(named("ana")?.account).toBe("own");
    const got = await lend("own-1");
    expect(got.status).toBe("done");
    expect(ranOn("own-1")).toEqual(["ana"]);
    expect(ownRan).toEqual([]);
    expect(commitsOn("own-1")).toEqual(["own-1 by ana"]);
    // The agent got the worker's own login, in memory and not through the relay; the worker's environment no longer has it.
    expect(how("own-1", "ana")).toEqual({ relay: false, login: sha(SECRET), envLogin: false });
    // What it cost is the loops' to count, with the worker that spent it.
    expect(got.costUsd).toBe(0.25);
    const usage = readFileSync(join(r.dir, "llm-usage.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(usage.filter((u) => u.dispatchId === "own-1")).toEqual([
      expect.objectContaining({
        costUsd: 0.25,
        workerKind: "joined",
        worker: expect.stringMatching(/^joined-/),
      }),
    ]);
    expect(
      readEvents(r.dir).find((e) => e.type === "worker-task" && e.id === "own-1"),
    ).toMatchObject({
      account: "worker",
      status: "done",
    });

    // While a task runs, its folder holds nothing of the login.
    const held = lend("hold-own");
    expect(await waitFor(() => existsSync(join(state, "held-hold-own")), 30_000)).toBe(true);
    const during = filesUnder(join(roots, "ana"));
    expect(during.length).toBeGreaterThan(10);
    expect(during.filter(([, text]) => text.includes(SECRET)).map(([f]) => f)).toEqual([]);
    writeFileSync(join(state, "release-hold-own"), "");
    expect((await held).status).toBe("done");
  }, 120_000);

  it("skips a worker whose own account hit its limit, and the run goes on", async () => {
    await leave("ana");
    start("bia", { DRIVE_OWN_ACCOUNT: "1", DRIVE_LIMITED: "1" });
    expect(await waitFor(() => !!named("bia"), 20_000)).toBe(true);
    // Its account is out: the task does not end `limited` (the loops would pause the whole run), it goes to the hub's own.
    const first = await lend("lim-1");
    expect(first.status).toBe("done");
    expect(ranOn("lim-1")).toEqual(["bia"]);
    expect(ownRan).toEqual(["lim-1"]);
    expect(named("bia")?.limitedUntil).toBeTruthy();
    expect(readEvents(r.dir).filter((e) => e.type === "worker-account-limited")).toHaveLength(1);
    // Another worker with its account takes the next one; the one resting is not offered it.
    start("cora", { DRIVE_OWN_ACCOUNT: "1" });
    expect(await waitFor(() => !!named("cora"), 20_000)).toBe(true);
    expect((await lend("lim-2")).status).toBe("done");
    expect(ranOn("lim-2")).toEqual(["cora"]);
    expect(ownRan).toEqual(["lim-1"]);
  }, 120_000);

  it("leaves agent tasks on the hub's own when the worker did not bring its account", async () => {
    await leave("bia", "cora");
    start("dan");
    expect(await waitFor(() => !!named("dan"), 20_000)).toBe(true);
    expect(named("dan")?.account).toBe("hub");
    expect((await lend("plain-1")).status).toBe("done");
    expect(ranOn("plain-1")).toEqual([]);
    expect(ownRan).toEqual(["lim-1", "plain-1"]);
    await leave("dan");
  }, 120_000);

  it("refuses the offer for an organization's migration, in words, and keeps its agents on the hub's own", async () => {
    start("eva", { DRIVE_OWN_ACCOUNT: "1", DRIVE_MIGRATION: "org-mig" }, cred.org);
    expect(await waitFor(() => !!named("eva", org.dir), 20_000)).toBe(true);
    expect(named("eva", org.dir)?.account).toBe("hub");
    expect(
      await waitFor(
        () => !!procs.eva?.err().includes("did not take this computer's own account"),
        10_000,
      ),
    ).toBe(true);
    expect(procs.eva?.err()).toContain("belongs to an organization");
    expect(readEvents(org.dir).find((e) => e.type === "worker-joined")).toMatchObject({
      account: "hub",
      ownAccountRefused: expect.stringContaining("organization"),
    });
    expect((await lend("org-1", hubWorker(org.dir, org.work))).status).toBe("done");
    expect(ranOn("org-1")).toEqual([]);
    expect(ownRan).toEqual(["lim-1", "plain-1", "org-1"]);
    await leave("eva");
  }, 120_000);

  it("has the worker's login nowhere: not in the hub's files, events or output, nor in the workers' folders", () => {
    const hubFiles = [...filesUnder(r.path), ...filesUnder(org.path)];
    expect(hubFiles.length).toBeGreaterThan(20);
    expect(hubFiles.some(([f]) => f.endsWith("events.jsonl"))).toBe(true);
    expect(hubFiles.filter(([, text]) => text.includes(SECRET)).map(([f]) => f)).toEqual([]);
    // What it printed may be nothing: the files above are the floor, this only must not hold the login.
    expect(said).not.toContain(SECRET);
    for (const [name, p] of Object.entries(procs)) {
      expect(p.err(), name).not.toContain(SECRET);
      expect(p.code, name).toBe(0);
    }
    // The worker's account is not named either: the hub knows only that it was offered.
    expect(JSON.stringify(readEvents(r.dir))).not.toContain(SECRET.slice(0, 24));
    expect(
      execFileSync("git", ["-C", r.work, "for-each-ref", "refs/parity/joined"], {
        encoding: "utf8",
      }),
    ).toBe("");
  });
});
