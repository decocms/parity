/**
 * `parity worker join` inside containers of the real worker image (#1071): what a sandbox will run. The image's own
 * entry and its own `parity`, unchanged; nothing is mounted but the machine credential, read-only. The hub runs in this
 * process, bound to the address this machine has on a Docker network of the test's own; the containers publish no
 * port, so every connection is theirs, outgoing. The tasks are commands (`argv`): a script that commits and pushes, as
 * a fake agent would, so no model is called and no account is spent.
 *
 *   docker build -t parity-worker:local -f packages/parity/Dockerfile.worker .
 *   PARITY_WORKER_TEST_IMAGE=parity-worker:local bunx vitest run tests/hub/worker-join.docker.test.ts
 *
 * Two workers share one migration. One is stopped (SIGTERM, `docker stop`) in the middle of a task: the task comes
 * back at once, not at its lease's end. One is killed (SIGKILL): its task comes back when the lease runs out. One is
 * frozen (`docker pause`) past its lease and then thawed: it answers late and the hub refuses the answer. Every task is
 * done once, by a live lease.
 *
 * `PARITY_JOIN_MEASURE=1` also runs the same work on one, two and three workers and prints what took the time.
 *
 * Everything it makes is named `boxjoin-*` and removed, the containers, the network, nothing else on the machine is
 * touched (`BOXJOIN_LOGS=1` prints their logs before they go). Where Docker has no address pool left, set
 * `PARITY_WORKER_SUBNETS` to a free range (a /28 is enough) and the network takes it. With under 4 GB of memory available it runs one container at a time.
 */
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { freemem } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { containerPreflight } from "../../src/hub/container-worker.ts";
import { readEvents } from "../../src/hub/data.ts";
import { createJoinBoard, joinedWorker } from "../../src/hub/joined-workers.ts";
import { type TaskResult, type WorkerTask, lendTo, localWorker } from "../../src/hub/worker.ts";
import { createAccounts } from "../../src/server/hub-accounts.ts";
import { startHub } from "../../src/server/hub.ts";
import { waitFor } from "../helpers/wait-for.ts";
import { git, rig } from "./dispatch.rig.ts";

const image = process.env.PARITY_WORKER_TEST_IMAGE?.trim();
const why = image
  ? await containerPreflight(image)
  : "PARITY_WORKER_TEST_IMAGE is not set, so there is no worker image to run";
if (image && why) throw new Error(`PARITY_WORKER_TEST_IMAGE=${image}, and it cannot run: ${why}`);
if (why) console.warn(`worker-join.docker.test.ts skipped: ${why}`);

/** The lease the board gives: long enough that a task given back on SIGTERM is told apart from one that expired. */
const LEASE_MS = 12_000;
/** How long a `hold` task works before it commits: the window in which a worker is stopped. */
const HOLD_S = 8;
const SECRET = "/run/secrets/parity-machine-token";
const tag = `boxjoin-${process.pid}`;

const docker = (...args: string[]) =>
  execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
/**
 * The same, without blocking: the hub answers in this process, and a worker that leaves on SIGTERM asks it to take
 * its task back. A synchronous `docker stop` would hold the hub until Docker's own SIGKILL.
 */
const dockerAsync = (...args: string[]) =>
  new Promise<string>((done, fail) =>
    execFile("docker", args, { encoding: "utf8" }, (e, out, err) =>
      e ? fail(new Error(`docker ${args[0]}: ${err || e.message}`)) : done(out.trim()),
    ),
  );
const quiet = (...args: string[]) => spawnSync("docker", args, { stdio: "ignore" });
/** `freemem` is MemAvailable on Linux, and exists on a Mac, where this file loads too even when it is skipped. */
const availableGB = () => freemem() / 2 ** 30;

describe.skipIf(!!why)(`joined workers in containers${why ? ` (skipped: ${why})` : ""}`, () => {
  const r = rig("trunk", "trunk");
  const board = createJoinBoard({ leaseMs: LEASE_MS });
  const net = `${tag}-net`;
  /** Under 4 GB available, the next container starts only once the one it replaces is out. */
  const spare = availableGB() >= 4;
  let hub: Awaited<ReturnType<typeof startHub>>;
  let gateway = "";
  let credential = "";
  let secretFile = "";
  /** A Claude login as Claude Code keeps it on disk, fake: what a container that brings its own account mounts. */
  let loginFile = "";
  const login = `sk-ant-oat01-${randomBytes(24).toString("hex")}`;
  const started: string[] = [];

  beforeAll(async () => {
    vi.stubEnv("PARITY_HUB_URL", "");
    const accountsDir = join(r.path, "accounts");
    credential = String(
      createAccounts({ dir: accountsDir }).createMachine({ name: "boxjoin" }).body.credential,
    );
    mkdirSync(join(r.path, "secrets"));
    secretFile = join(r.path, "secrets", "machine-token");
    writeFileSync(secretFile, credential);
    // Read in the container by its user (1000), whoever runs the test here: a CI runner is not 1000.
    chmodSync(secretFile, 0o444);
    loginFile = join(r.path, "secrets", "credentials.json");
    writeFileSync(
      loginFile,
      JSON.stringify({ claudeAiOauth: { accessToken: login, expiresAt: Date.now() + 3_600_000 } }),
    );
    chmodSync(loginFile, 0o444);
    // Docker's own address pools run out on a busy machine: there, give it a range it does not use.
    const subnet = process.env.PARITY_WORKER_SUBNETS?.trim();
    docker(
      "network",
      "create",
      "--label",
      "boxjoin=1",
      ...(subnet ? ["--subnet", subnet] : []),
      net,
    );
    gateway = docker(
      ...["network", "inspect", net, "--format", "{{(index .IPAM.Config 0).Gateway}}"],
    );
    hub = await startHub({
      host: gateway,
      port: 0,
      uiDir: "",
      token: randomBytes(16).toString("hex"),
      migrations: [{ id: "acme", dir: r.dir }],
      accountsDir,
      joinBoard: board,
    });
  }, 60_000);

  afterAll(async () => {
    if (process.env.BOXJOIN_LOGS)
      for (const c of started)
        console.error(c, spawnSync("docker", ["logs", c], { encoding: "utf8" }).stderr);
    for (const c of started) quiet("rm", "-f", c);
    quiet("network", "rm", net);
    board.close();
    await hub?.close();
    vi.unstubAllEnvs();
    r.cleanup();
  }, 60_000);

  /**
   * A worker: the image's entry and `parity worker join`, as a sandbox would start it. With `own`, it brings its own
   * Claude login (#1103) the one way that leaves it out of `docker inspect`: a file where the image's Claude Code
   * looks (`CLAUDE_CONFIG_DIR`), never a variable.
   */
  const start = (name: string, own = false) => {
    const c = `${tag}-${name}`;
    const mount = "exec,mode=0755,uid=1000,gid=1000";
    docker(
      ...["run", "-d", "--name", c, "--hostname", name, "--network", net, "--label", "boxjoin=1"],
      ...["--memory", "2g", "--memory-swap", "2g"],
      ...["--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges"],
      ...["--tmpfs", `/app:${mount},size=512m`, "--tmpfs", `/tmp:${mount},size=512m`],
      ...["--tmpfs", `/home/sandbox:${mount},size=512m`],
      ...["-v", `${secretFile}:${SECRET}:ro`],
      ...(own ? ["-v", `${loginFile}:/home/sandbox/.claude/.credentials.json:ro`] : []),
      image as string,
      ...["parity", "worker", "join", "--hub", hub.url, "--migration", "acme"],
      ...["--private-http", "--credential-file", SECRET, "--name", name],
      ...(own ? ["--own-account"] : []),
    );
    started.push(c);
    return c;
  };
  const state = (c: string) => docker("inspect", "--format", "{{.State.Status}}", c);
  const joined = () => board.view(r.dir).workers;
  const holder = (id: string) =>
    joined().find((w) => w.tasks.some((t) => t.task === id))?.name ?? null;

  const worker = joinedWorker({
    dir: r.dir,
    repoDir: r.work,
    own: localWorker({
      dir: r.dir,
      repoDir: r.work,
      dispatch: async () => {
        throw new Error("nothing runs on the hub's own worker here");
      },
    }),
    board,
    beatMs: 200,
  });
  /** A fake agent's work, as a command: wait (a hold), write who did it, commit, push to the task's remote. */
  const task = (id: string, holdS = 0): WorkerTask => ({
    id,
    isolation: id,
    branch: `fix/${id}`,
    write: true,
    job: {
      argv: [
        "sh",
        "-c",
        [
          "set -e",
          `sleep ${holdS}`,
          `hostname > ${id}.txt`,
          "git add -A",
          `git commit -qm "${id} by $(hostname)"`,
          `git push -q origin HEAD:refs/heads/fix/${id}`,
        ].join("; "),
      ],
    },
  });
  const results: Array<{ id: string; r: TaskResult; at: number }> = [];
  /** The loops' way: a lost task is handed over again. */
  const drive = (tasks: WorkerTask[]) =>
    Promise.all(
      tasks.map(async (t) => {
        for (let attempt = 0; attempt < 5; attempt++) {
          // The loop's own claim lasts six of these ticks: longer than the worker's renewal (a quarter of the lease).
          const got = await lendTo(worker, t, new AbortController().signal, LEASE_MS / 4);
          results.push({ id: t.id, r: got, at: Date.now() });
          if (got.status !== "lost") return got;
        }
        throw new Error(`${t.id} was lost five times`);
      }),
    );
  const commitsOn = (id: string) =>
    git(r.remote, "log", "--format=%s", `trunk..fix/${id}`).split("\n").filter(Boolean);
  const lostAt = (id: string) => results.find((x) => x.id === id && x.r.status === "lost")?.at;

  it("SIGTERM in the middle of a task gives it back at once, and the other worker does it", async () => {
    const a = start("box-a");
    if (spare) start("box-b");
    expect(await waitFor(() => joined().length === (spare ? 2 : 1), 60_000)).toBe(true);
    const done = drive([task("t1"), task("t2"), task("hold-1", HOLD_S)]);
    expect(await waitFor(() => !!holder("hold-1"), 60_000)).toBe(true);
    const stopped = holder("hold-1") as string;
    const t0 = Date.now();
    await dockerAsync("stop", "-t", "10", `${tag}-${stopped}`);
    if (!spare) start("box-b");
    const out = await done;
    expect(
      out.map((x) => x.status),
      JSON.stringify(out).slice(0, 2000),
    ).toEqual(["done", "done", "done"]);
    // Given back when it left, not when its lease ran out.
    const lost = lostAt("hold-1");
    expect(lost).toBeDefined();
    expect((lost as number) - t0).toBeLessThan(LEASE_MS / 2);
    expect(docker("inspect", "--format", "{{.State.ExitCode}}", `${tag}-${stopped}`)).toBe("0");
    for (const id of ["t1", "t2", "hold-1"]) expect(commitsOn(id), id).toHaveLength(1);
    expect(commitsOn("hold-1")[0]).not.toContain(stopped);
    expect(state(a === `${tag}-${stopped}` ? `${tag}-box-b` : a)).toBe("running");
  }, 240_000);

  it("SIGKILL: the task comes back when the lease runs out, and another worker does it", async () => {
    const live = joined().map((w) => w.name);
    expect(live).toHaveLength(1);
    if (spare) start("box-c");
    expect(await waitFor(() => joined().length === (spare ? 2 : 1), 60_000)).toBe(true);
    const done = drive([task("hold-2", HOLD_S), task("t3")]);
    expect(await waitFor(() => !!holder("hold-2"), 60_000)).toBe(true);
    const killed = holder("hold-2") as string;
    const t0 = Date.now();
    await dockerAsync("kill", "--signal", "KILL", `${tag}-${killed}`);
    if (!spare) start("box-c");
    const out = await done;
    expect(
      out.map((x) => x.status),
      JSON.stringify(out).slice(0, 2000),
    ).toEqual(["done", "done"]);
    // Nothing told the hub: only the missing renewals did.
    expect((lostAt("hold-2") as number) - t0).toBeGreaterThan(LEASE_MS / 2);
    expect(commitsOn("hold-2")).toHaveLength(1);
    expect(commitsOn("hold-2")[0]).not.toContain(killed);
  }, 240_000);

  it("a worker frozen past its lease answers late, and the hub refuses it without changing anything", async () => {
    expect(joined().filter((w) => !w.leaving)).toHaveLength(1);
    if (spare) start("box-d", true);
    expect(await waitFor(() => joined().length === (spare ? 2 : 1), 60_000)).toBe(true);
    // A migration with no organization: the hub takes the account it offered, and hears nothing of what it is.
    if (spare) expect(joined().find((w) => w.name === "box-d")?.account).toBe("own");
    const done = drive([task("hold-3", HOLD_S), task("t4")]);
    expect(await waitFor(() => !!holder("hold-3"), 60_000)).toBe(true);
    const frozen = holder("hold-3") as string;
    await dockerAsync("pause", `${tag}-${frozen}`);
    if (!spare) start("box-d", true);
    const out = await done;
    expect(
      out.map((x) => x.status),
      JSON.stringify(out).slice(0, 2000),
    ).toEqual(["done", "done"]);
    const landed = commitsOn("hold-3");
    expect(landed).toHaveLength(1);
    expect(landed[0]).not.toContain(frozen);
    await dockerAsync("unpause", `${tag}-${frozen}`);
    expect(
      await waitFor(
        () => readEvents(r.dir).some((e) => e.type === "worker-answer-refused"),
        60_000,
      ),
    ).toBe(true);
    expect(commitsOn("hold-3")).toEqual(landed);
    const doneIds = results
      .filter((x) => x.r.status === "done")
      .map((x) => x.id)
      .sort();
    expect(doneIds).toEqual(["hold-1", "hold-2", "hold-3", "t1", "t2", "t3", "t4"]);
  }, 240_000);

  it("leaves on SIGTERM, and no container shows the credential", async () => {
    const live = started.filter((c) => state(c) === "running");
    expect(live.length).toBeGreaterThan(0);
    await Promise.all(live.map((c) => dockerAsync("stop", "-t", "10", c)));
    for (const c of live)
      expect(docker("inspect", "--format", "{{.State.ExitCode}}", c), c).toBe("0");
    expect(await waitFor(() => joined().length === 0, 30_000)).toBe(true);
    // Not in its arguments, environment or logs: the file is the only place, and `inspect` shows its path only.
    expect(started.length).toBeGreaterThanOrEqual(4);
    expect(readFileSync(join(r.dir, "events.jsonl"), "utf8")).not.toContain(login);
    for (const c of started) {
      const seen =
        docker("inspect", c) + spawnSync("docker", ["logs", c], { encoding: "utf8" }).stderr;
      expect(seen.length, c).toBeGreaterThan(100);
      expect(seen.includes(credential), c).toBe(false);
      expect(seen.includes(credential.split(".")[1] as string), c).toBe(false);
      expect(seen.includes(login), c).toBe(false);
    }
  }, 120_000);

  /**
   * The same fake work on one, two and three workers: six tasks of `MEASURE_S` seconds. What held them is read from
   * what the hub writes: each task's wait in the queue for a worker (`wait:worker`), its span on its worker, and the
   * spans its worker gave back (checkout, command), never from this test's own clock.
   */
  it.runIf(!!process.env.PARITY_JOIN_MEASURE)(
    "measures one, two and three workers on the same work",
    async () => {
      const MEASURE_S = 3;
      const rows: string[] = [];
      for (const n of [1, 2, 3]) {
        expect(joined()).toHaveLength(0);
        const names = Array.from({ length: n }, (_, i) => `m${n}-${i}`);
        for (const name of names) start(name);
        expect(await waitFor(() => joined().length === n, 60_000)).toBe(true);
        const t0 = Date.now();
        const tasks = Array.from({ length: 6 }, (_, i) => task(`m${n}-${i}`, MEASURE_S));
        const sent = new Set(tasks.map((t) => t.id));
        const out = await drive(tasks);
        const wall = Date.now() - t0;
        expect(out.map((x) => x.status)).toEqual(Array(6).fill("done"));
        const all = readEvents(r.dir);
        const events = all.filter((e) => sent.has(String(e.task ?? e.id ?? "")));
        // A stop names its span, not its task: the start does.
        const ours = new Set(events.filter((e) => e.type === "span-start").map((e) => e.spanId));
        const ms = (kind: string) =>
          all
            .filter(
              (e) =>
                e.kind === kind &&
                ((e.type === "span-stop" && ours.has(e.spanId)) ||
                  (e.type === "span" && sent.has(String(e.task)))),
            )
            .map((e) => Number(e.ms));
        // One of each per task: a measure that read none would print an average of nothing.
        const waits = ms("wait:worker");
        expect(waits).toHaveLength(6);
        expect(ms("checkout")).toHaveLength(6);
        expect(ms("command")).toHaveLength(6);
        const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
        const fmt = (xs: number[]) =>
          `${xs.length}× avg ${Math.round(sum(xs) / Math.max(1, xs.length))} ms`;
        rows.push(
          [
            `${n} worker(s)`,
            `wall ${wall} ms`,
            `queue wait ${fmt(waits)}`,
            `task on worker ${fmt(ms("task"))}`,
            `checkout ${fmt(ms("checkout"))}`,
            `command ${fmt(ms("command"))}`,
          ].join(" | "),
        );
        await Promise.all(names.map((c) => dockerAsync("stop", "-t", "10", `${tag}-${c}`)));
        expect(await waitFor(() => joined().length === 0, 30_000)).toBe(true);
      }
      console.log(`worker-join measure (6 tasks of ${MEASURE_S} s):\n${rows.join("\n")}`);
    },
    600_000,
  );
});
