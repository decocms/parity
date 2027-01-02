import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join, relative } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentKitRoot } from "../../src/agent-kit.ts";
import { shipBrief } from "../../src/hub/container-brief.ts";
import {
  MAX_LINE,
  bindWorker,
  containerWorker,
  grantLimits,
  ownerOf,
  removeOrphans,
  sizeGB,
  workerRefusal,
} from "../../src/hub/container-worker.ts";
import { readEvents } from "../../src/hub/data.ts";
import { AGENT_LIMITS, issuesFile, promptFor } from "../../src/hub/page-loop-steps.ts";
import { porterPrompt } from "../../src/hub/porting.ts";
import { lendKnowing } from "../../src/hub/shared-findings.ts";
import { type Worker, type WorkerTask, localWorker } from "../../src/hub/worker.ts";
import { readSpans } from "../../src/timeline/spans.ts";
import { waitFor } from "../helpers/wait-for.ts";
import { git, rig } from "./dispatch.rig.ts";
import { fakeAgent } from "./fake-agent.fixture.ts";

vi.unmock("../../src/llm/providers/claude-agent-sdk.ts");

/** A `docker` that runs the container's real entry point here, under bun, and writes down what it was asked. */
const FAKE_DOCKER = `#!/bin/sh
state="$DOCKER_FAKE_STATE"
printf '%s\\n' "$*" >> "$state/calls"
case "$1" in
  version) [ -e "$state/down" ] && { echo "Cannot connect to the Docker daemon" >&2; exit 1; }; echo 27.0.0 ;;
  image) [ "$5" = parity-worker:test ] || { echo "No such image: $5" >&2; exit 1; } ;;
  ps) cat "$state/ps" 2>/dev/null ;;
  stop) [ -f "$state/$4.pid" ] && kill -TERM "$(cat "$state/$4.pid")" ;;
  network)
    case "$2" in
      create)
        [ -e "$state/no-pool" ] && { echo "all predefined address pools have been fully subnetted" >&2; exit 1; }
        case "$*" in *--subnet*) [ -e "$state/overlap" ] && { rm "$state/overlap"; echo "Pool overlaps with other one on this address space" >&2; exit 1; } ;; esac
        echo "n-$$" ;;
      inspect) echo "127.0.0.0/8 127.0.0.1;" ;;
      ls) case "$*" in *probe*) cat "$state/probe-nets" 2>/dev/null ;; *) cat "$state/nets" 2>/dev/null ;; esac ;;
    esac ;;
  run)
    case "$*" in *parity.worker.probe=1*)
      [ -e "$state/no-reach" ] && { echo "ECONNREFUSED"; exit 5; }
      # The probe's own command, here: it reaches the relay or it does not.
      while [ "$1" != parity-worker:test ]; do shift; done; shift; exec "$@" ;;
    esac
    env > "$state/run-env"
    prev=; for a; do [ "$prev" = --name ] && name=$a; prev=$a; done
    echo $$ > "$state/$name.pid"
    cat > "$state/stdin"
    PARITY_WORKER_ROOT=$(mktemp -d "$state/root.XXXXXX") exec bun "$DOCKER_FAKE_ENTRY" < "$state/stdin" ;;
esac
`;

/** What a fake docker answers of a task's network: the relay then listens on this machine's loopback. */
const NETWORK = `network) [ "$2" = inspect ] && echo "127.0.0.0/8 127.0.0.1;"; : ;;`;

const CLAUDE = { ANTHROPIC_API_KEY: `sk-ant-api03-${"q".repeat(24)}` };
const GH = `ghp_${"Zz9".repeat(12)}`;

let r: ReturnType<typeof rig>;
let docker: string;
beforeEach(() => {
  vi.stubEnv("PARITY_HUB_URL", "");
  r = rig("trunk", "trunk");
  docker = join(r.path, "docker");
  writeFileSync(docker, FAKE_DOCKER, { mode: 0o755 });
  vi.stubEnv("DOCKER_FAKE_STATE", r.path);
  vi.stubEnv("DOCKER_FAKE_ENTRY", join(__dirname, "container-entry.fixture.ts"));
  vi.stubEnv("GH_TOKEN", GH);
});
afterEach(() => {
  vi.unstubAllEnvs();
  r.cleanup();
});

const calls = () =>
  existsSync(join(r.path, "calls")) ? readFileSync(join(r.path, "calls"), "utf8") : "";
const lease = (signal = new AbortController().signal, beat = () => {}) => ({ signal, beat });
const task = (over: Partial<WorkerTask> = {}): WorkerTask => ({
  id: "d-1",
  isolation: "component:hero",
  branch: "parity/hero",
  write: true,
  job: { agent: "fixer", prompt: "Fix it", maxTurns: 5, maxBudgetUsd: 1, task: { card: "C-1" } },
  ...over,
});
const argv = (cmd: string[], over: Partial<WorkerTask> = {}) =>
  task({ branch: null, write: false, job: { argv: cmd }, ...over });

const WORKERS: Record<string, (mode?: string) => Worker> = {
  local: (mode) =>
    localWorker({
      dir: r.dir,
      repoDir: r.work,
      dispatch: fakeAgent(r.path, mode),
      pollMs: 5,
      beatMs: 20,
    }),
  container: (mode) => {
    if (mode) vi.stubEnv("DOCKER_FAKE_AGENT", mode);
    return containerWorker({
      ...{ dir: r.dir, repoDir: r.work, image: "parity-worker:test", docker },
      ...{
        credential: () => ({ label: "org", env: CLAUDE }),
        beatMs: 20,
        pollMs: 5,
        stopSeconds: 1,
      },
    });
  },
};

describe("what one worker finds, the others know (#1073)", () => {
  it("two agents run at once on two workers, and the next one, on either, gets what both found with nothing merged", async () => {
    const say = (id: string, found: object) =>
      writeFileSync(
        join(r.path, `say-${id}`),
        `PARITY_RESULT: ${JSON.stringify({ ok: true, found: [found] })}`,
      );
    // One names a path of the hub: in a container's brief it would refuse the task, or ship a file of `.parity/`.
    say("d-1", {
      topic: "install",
      when: `the install fails in ${join(r.dir, "worktrees", "x")} on a private registry`,
      do: "copy .npmrc.example to .npmrc first",
    });
    say("d-2", { topic: "start", when: "the server stops at boot", do: "set PORT=8000" });
    const lend = (id: string, on: Worker, card: string) =>
      lendKnowing(
        r.dir,
        task({
          ...{ id, isolation: card, branch: `parity/${card}` },
          job: { agent: "fixer", prompt: "Fix it", maxTurns: 5, maxBudgetUsd: 1, task: { card } },
        }),
        [],
        (t) => on.run(t, lease()),
      );
    const [local, container] = [
      WORKERS.local?.("report"),
      WORKERS.container?.("report"),
    ] as Worker[];
    const both = await Promise.all([
      lend("d-1", container as Worker, "C-1"),
      lend("d-2", local as Worker, "C-2"),
    ]);
    expect(both.map((o) => o.status)).toEqual(["done", "done"]);
    // Neither could know: they ran at the same time.
    for (const id of ["d-1", "d-2"])
      expect(readFileSync(join(r.path, `on-${id}`), "utf8")).toBe("Fix it");

    expect((await lend("d-3", container as Worker, "C-3")).status).toBe("done");
    expect((await lend("d-4", local as Worker, "C-4")).status).toBe("done");
    for (const id of ["d-3", "d-4"]) {
      const prompt = readFileSync(join(r.path, `on-${id}`), "utf8");
      expect(prompt.startsWith("Fix it\n\n")).toBe(true);
      expect(prompt).toMatch(
        /- f-\w{10} \(install; not proven yet, from fixer on C-1\): when the install fails in <path> on a private registry → copy \.npmrc\.example/,
      );
      expect(prompt).toMatch(
        /- f-\w{10} \(start; not proven yet, from fixer on C-2\): .*PORT=8000/,
      );
    }
    expect(
      r.events("lessons-given").map((e) => [e.dispatchId, (e.ids as string[]).length]),
    ).toEqual([
      ["d-3", 2],
      ["d-4", 2],
    ]);
    expect(existsSync(join(r.dir, "lessons.json"))).toBe(false);
  }, 60_000);
});

/** The model API, played here: what reached it, and with which key. */
async function modelApi() {
  const hits: Array<{ url?: string; key?: string | string[] }> = [];
  const server = createServer((req, res) => {
    hits.push({ url: req.url, key: req.headers["x-api-key"] });
    req.resume();
    res.writeHead(200, { "content-type": "application/json" }).end('{"type":"message"}');
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()));
  servers.push(server);
  return { hits, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}
const servers: Server[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    await new Promise((done) => s.close(done));
  }
});

/** The protocol, the same for every worker. */
const PROTOCOL: Array<[string, (make: (mode?: string) => Worker) => Promise<void>]> = [
  [
    "an agent works on the task's branch, and its work counts once it is on the remote",
    async (make) => {
      expect(await make().run(task(), lease())).toMatchObject({ status: "done" });
      expect(git(r.remote, "show", "parity/hero:fix.txt")).toBe("x");
    },
  ],
  [
    "a command reads the pushed branch and its exit is the verdict",
    async (make) => {
      git(r.work, "switch", "-qc", "parity/hero");
      writeFileSync(join(r.work, "fix.txt"), "pushed\n");
      git(r.work, "add", "-A");
      git(r.work, "commit", "-qm", "fix");
      git(r.work, "push", "-q", "origin", "parity/hero");
      const out = await make().run(
        argv(["sh", "-c", "cat fix.txt; exit 3"], { branch: "parity/hero" }),
        lease(),
      );
      expect(out).toMatchObject({ status: "done", exit: 3, output: "pushed" });
    },
  ],
  [
    "a command that could not run, or whose setup failed, is never a verdict",
    async (make) => {
      expect(await make().run(argv(["/no/such/program"]), lease())).toMatchObject({
        status: "failed",
      });
      const w = make();
      expect(
        await w.run(
          task({ branch: null, write: false, job: { setup: ["false"], argv: ["true"] } }),
          lease(),
        ),
      ).toMatchObject({
        status: "failed",
      });
    },
  ],
  [
    "the target's code gets none of the hub's secrets",
    async (make) => {
      vi.stubEnv("PARITY_FAKE_SECRET", "hidden");
      const out = await make().run(argv(["env"]), lease());
      expect(out.output).toContain("PATH=");
      for (const s of ["PARITY_FAKE_SECRET", GH, CLAUDE.ANTHROPIC_API_KEY])
        expect(out.output).not.toContain(s);
    },
  ],
  [
    "a writer on the base branch is refused before its agent starts",
    async (make) => {
      expect(await make().run(task({ branch: "trunk" }), lease())).toMatchObject({
        status: "failed",
        reason: expect.stringContaining("may not write to trunk"),
      });
      expect(existsSync(join(r.path, "agent.json"))).toBe(false);
    },
  ],
  [
    "it beats while it works, and a stop ends it as aborted",
    async (make) => {
      let beats = 0;
      const stop = new AbortController();
      const run = make("slow").run(
        task(),
        lease(stop.signal, () => beats++),
      );
      await waitFor(() => existsSync(join(r.path, "agent.json")), 20_000);
      const before = beats;
      await waitFor(() => beats > before + 2);
      stop.abort();
      expect((await run).status).toBe("aborted");
    },
  ],
  [
    "the agent's events reach the migration's own log",
    async (make) => {
      await make().run(task({ id: "d-events" }), lease());
      expect(r.events("agent-start").map((e) => e.id)).toEqual(["d-events"]);
    },
  ],
];

/** The lines the hub writes itself around a task (#1072): never taken back from a container. */
const HUB_SPAN = /"type":"span(-start|-stop)?"/;

let ran = 0;
afterAll(() => {
  // `it.each` over a list that came out empty would be a green suite that compared nothing.
  expect(PROTOCOL.length).toBeGreaterThanOrEqual(7);
  expect(ran).toBe(PROTOCOL.length * Object.keys(WORKERS).length);
});

for (const [name, make] of Object.entries(WORKERS))
  describe(`the ${name} worker keeps the protocol`, () => {
    it.each(PROTOCOL)(
      "%s",
      async (_, check) => {
        await check(make);
        ran++;
      },
      60_000,
    );
  });

describe("the container worker", () => {
  it("hands the GitHub token over on stdin, and the model's key never: the agent gets the relay and a token", async () => {
    const first = await WORKERS.container?.().run(task(), lease());
    expect(first).toMatchObject({ status: "done" });
    const run = calls()
      .split("\n")
      .find((l) => l.startsWith("run ")) as string;
    expect(run).toContain(`--label parity.worker.owner=${ownerOf(r.dir)}`);
    expect(run).toMatch(/--memory 8g --cpus 2 --pids-limit \d+ --cap-drop ALL/);
    expect(run).toContain("--read-only");
    expect(run).not.toMatch(/(^| )(-v|--volume|--mount)( |$)|docker\.sock|\.parity/);
    const env = readFileSync(join(r.path, "run-env"), "utf8");
    // Where the GitHub token is: the one line on its stdin.
    const stdin = readFileSync(join(r.path, "stdin"), "utf8");
    expect(stdin).toContain(GH);
    for (const where of [run, env]) expect(where).not.toContain(GH);
    // The model's key is nowhere: not the line, not a file shipped in it, not the container's environment, not
    // what its agent was handed, not the entry's own environment.
    const got = JSON.parse(readFileSync(join(r.path, "agent.json"), "utf8"));
    const line = JSON.parse(stdin.slice(0, stdin.indexOf("\n")));
    const shipped = Object.values(line.ship ?? {}).map((b) => Buffer.from(String(b), "base64"));
    const places = [stdin, run, env, JSON.stringify(got), ...Object.values(line.files), ...shipped];
    expect(places.length).toBeGreaterThanOrEqual(4);
    for (const where of places) expect(String(where)).not.toContain(CLAUDE.ANTHROPIC_API_KEY);
    expect(Object.keys(got.credential.env).sort()).toEqual([
      "ANTHROPIC_AUTH_TOKEN",
      "ANTHROPIC_BASE_URL",
    ]);
    expect(got.credential.env.ANTHROPIC_BASE_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(got.credential.env.ANTHROPIC_AUTH_TOKEN).toMatch(/^[\w-]{40,}$/);
    expect(Object.keys(got.procEnv).filter((k) => /ANTHROPIC|CLAUDE_CODE_OAUTH/.test(k))).toEqual(
      [],
    );
    // Behind the relay, the dispatch knows there is nothing to scrub; and an approval it cannot redeem.
    expect(got.modelRelay).toBe(true);
    expect(got.approvals).toMatch(/container/);
  }, 60_000);

  it("runs each task on its own network, and the relay and its token end with the task", async () => {
    const up = await modelApi();
    const w = containerWorker({
      ...{ dir: r.dir, repoDir: r.work, image: "parity-worker:test", docker },
      credential: () => ({ label: "org", env: { ...CLAUDE, ANTHROPIC_BASE_URL: up.url } }),
    });
    vi.stubEnv("DOCKER_FAKE_AGENT", "relay");
    expect(await w.run(task(), lease())).toMatchObject({ status: "done" });
    // The agent's call reached the model API with the hub's key, which the agent never had.
    expect(up.hits).toEqual([{ url: "/v1/messages?beta=true", key: CLAUDE.ANTHROPIC_API_KEY }]);
    const said = JSON.parse(readFileSync(join(r.path, "relay.json"), "utf8"));
    expect(said.status).toBe(200);
    // A model the fixer's task may not call never left the hub, and the log names it beside what was spent.
    expect(said.refused.status).toBe(403);
    expect(said.refused.body).toContain("claude-opus-5-5");
    const metered = readFileSync(join(r.dir, "events.jsonl"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l))
      .filter((e) => e.type === "model-relay-usage");
    expect(metered).toEqual([
      expect.objectContaining({
        ...{ id: task().id, agent: "fixer", calls: 1, refused: ["claude-opus-5-5"] },
        maxUsd: 4,
      }),
    ]);
    const name = /--name (\S+)/.exec(calls())?.[1] as string;
    expect(calls()).toMatch(
      new RegExp(
        `^network create --driver bridge --label parity\\.worker\\.owner=${ownerOf(r.dir)} .* ${name}$`,
        "m",
      ),
    );
    expect(calls()).toContain(`--network ${name} `);
    expect(calls()).toMatch(new RegExp(`^network rm ${name}$`, "m"));
    // Its token is dead with it: the relay is gone.
    const { env } = JSON.parse(readFileSync(join(r.path, "agent.json"), "utf8")).credential;
    await expect(
      fetch(`${env.ANTHROPIC_BASE_URL}/v1/messages`, {
        method: "POST",
        headers: { authorization: `Bearer ${env.ANTHROPIC_AUTH_TOKEN}` },
        body: "{}",
      }),
    ).rejects.toThrow();
    expect(up.hits).toHaveLength(1);
  }, 60_000);

  it("takes a free /28 of PARITY_WORKER_SUBNETS when Docker's own pools are spent", async () => {
    vi.stubEnv("PARITY_WORKER_SUBNETS", "10.231.0.0/16");
    // The first subnet it tries overlaps a network that is already there: it asks again.
    writeFileSync(join(r.path, "overlap"), "");
    expect(await WORKERS.container?.().run(argv(["true"]), lease())).toMatchObject({
      status: "done",
    });
    const creates = calls()
      .split("\n")
      .filter((l) => l.startsWith("network create"));
    expect(creates).toHaveLength(2);
    for (const c of creates) expect(c).toMatch(/--subnet 10\.231\.\d+\.\d+\/28 /);
    vi.stubEnv("PARITY_WORKER_SUBNETS", "10.231.0.0/30");
    expect(await WORKERS.container?.().run(argv(["true"]), lease())).toMatchObject({
      status: "failed",
      reason: expect.stringContaining("/28 or wider"),
    });
    // Not a range at all: the same words, not an exception of the code that picks from it.
    vi.stubEnv("PARITY_WORKER_SUBNETS", "10.231.0.0");
    expect(await WORKERS.container?.().run(argv(["true"]), lease())).toMatchObject({
      status: "failed",
      reason: expect.stringContaining("/28 or wider"),
    });
  }, 60_000);

  it("runs no agent on a subscription login or a bearer token: the relay passes an API key only", async () => {
    vi.stubEnv("PARITY_WORKER", "container");
    vi.stubEnv("PARITY_WORKER_DOCKER", docker);
    vi.stubEnv("PARITY_WORKER_IMAGE", "parity-worker:test");
    const kinds = [
      { CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-x" },
      { ANTHROPIC_AUTH_TOKEN: "gw-token" },
    ];
    expect(kinds).toHaveLength(2);
    for (const env of kinds) {
      const credential = () => ({ label: "org", env });
      const w = containerWorker({
        ...{ dir: r.dir, repoDir: r.work, docker, credential },
        image: "parity-worker:test",
      });
      expect(await w.run(task(), lease())).toMatchObject({
        status: "failed",
        reason: expect.stringMatching(/API key \(ANTHROPIC_API_KEY\)/),
      });
      await expect(bindWorker({ dir: r.dir, repoDir: r.work, credential })).rejects.toThrow(
        /through the hub's relay, which holds an API key/,
      );
      // What the hub's routes and `--run` ask before they start a loop: they must hear it too.
      expect(await workerRefusal({ dir: r.dir, credential })).toMatch(/which holds an API key/);
    }
    expect(calls()).not.toMatch(/^run /m);
  });

  it("stops a task at its deadline by itself, with no word from the hub", async () => {
    const w = containerWorker({
      ...{ dir: r.dir, repoDir: r.work, image: "parity-worker:test", docker, maxTaskMs: 300 },
      credential: () => ({ label: "org", env: CLAUDE }),
    });
    vi.stubEnv("DOCKER_FAKE_AGENT", "slow");
    const t0 = Date.now();
    const out = await w.run(task(), lease());
    // The fake agent's word for any stop; the real dispatch says `failed` past a deadline (dispatch.test.ts).
    expect(out.status).toBe("aborted");
    expect(Date.now() - t0).toBeLessThan(30_000);
    expect(calls()).not.toMatch(/^stop /m);
  }, 60_000);

  it("refuses an agent it has no Claude credential for, and starts no container", async () => {
    const w = containerWorker({ dir: r.dir, repoDir: r.work, image: "parity-worker:test", docker });
    expect(await w.run(task(), lease())).toMatchObject({
      status: "failed",
      reason: expect.stringContaining("no Claude credential"),
    });
    expect(calls()).not.toMatch(/^run /m);
  });

  it("refuses to bind when Docker or the image is missing, and never falls back to local", async () => {
    vi.stubEnv("PARITY_WORKER", "container");
    vi.stubEnv("PARITY_WORKER_DOCKER", docker);
    const opts = { dir: r.dir, repoDir: r.work };
    await expect(bindWorker(opts)).rejects.toThrow(/PARITY_WORKER_IMAGE/);
    vi.stubEnv("PARITY_WORKER_IMAGE", "parity-worker:other");
    await expect(bindWorker(opts)).rejects.toThrow(/parity-worker:other is not on this machine/);
    writeFileSync(join(r.path, "down"), "");
    await expect(bindWorker(opts)).rejects.toThrow(/needs Docker/);
    vi.stubEnv("PARITY_WORKER_DOCKER", join(r.path, "no-such-docker"));
    expect(await workerRefusal()).toMatch(/needs Docker/);
    vi.stubEnv("PARITY_WORKER_DOCKER", docker);
    rmSync(join(r.path, "down"));
    vi.stubEnv("PARITY_WORKER_IMAGE", "parity-worker:test");
    // The probe reached the relay for real (the fake runs its command), and left no network behind.
    expect(await workerRefusal()).toBeNull();
    const probe = calls()
      .split("\n")
      .filter((l) => l.startsWith("run ") && l.includes("parity.worker.probe=1"));
    expect(probe.length).toBeGreaterThan(0);
    // The probe runs on a network and behind the wall of a task, or it would prove nothing about one.
    for (const flag of [
      "--network parity-worker-probe-",
      "--cap-drop ALL",
      "no-new-privileges",
      "--read-only",
      "/home/sandbox:exec",
    ])
      expect(probe.at(-1)).toContain(flag);
    const net = /--network (\S+)/.exec(probe.at(-1) as string)?.[1];
    expect(calls()).toMatch(new RegExp(`^network rm ${net}$`, "m"));
    // A container that cannot reach the relay, or a Docker with no subnet left: refused before a task.
    writeFileSync(join(r.path, "no-reach"), "");
    await expect(bindWorker(opts)).rejects.toThrow(
      /no agent can run in a container of parity-worker:test: it does not reach the hub's model relay .*ECONNREFUSED/,
    );
    rmSync(join(r.path, "no-reach"));
    writeFileSync(join(r.path, "no-pool"), "");
    expect(await workerRefusal()).toMatch(/fully subnetted.*set PARITY_WORKER_SUBNETS/);
    rmSync(join(r.path, "no-pool"));
    vi.stubEnv("PARITY_WORKER", "remote");
    expect(await workerRefusal()).toMatch(/local \(the default\) or container/);
    vi.stubEnv("PARITY_WORKER", "");
    expect(await workerRefusal()).toBeNull();
  });

  it("removes its own orphans: not a live hub's, not another migration's", async () => {
    const owner = ownerOf(r.dir);
    writeFileSync(
      join(r.path, "ps"),
      ["dead\t999999999\tlong ago", `alive\t${process.pid}\t`].join("\n"),
    );
    writeFileSync(
      join(r.path, "nets"),
      ["dead-net\t999999999\tlong ago", `alive-net\t${process.pid}\t`].join("\n"),
    );
    writeFileSync(join(r.path, "probe-nets"), "dead-probe\t999999999\tlong ago");
    expect(await removeOrphans(r.dir, docker)).toEqual(["dead", "dead-net", "dead-probe"]);
    expect(calls()).toContain(`ps -a --filter label=parity.worker.owner=${owner}`);
    expect(calls()).toContain(`network ls --filter label=parity.worker.owner=${owner}`);
    expect(calls()).toMatch(/^rm -f dead$/m);
    expect(calls()).not.toMatch(/^rm -f alive$/m);
    expect(calls()).toMatch(/^network rm dead-net$/m);
    expect(calls()).toMatch(/^network rm dead-probe$/m);
    expect(calls()).not.toMatch(/^network rm alive-net$/m);
    // The container before its network: docker refuses to remove a network something is on.
    expect(calls().indexOf("rm -f dead")).toBeLessThan(calls().indexOf("network rm dead-net"));
    expect(ownerOf(join(r.path, "another", ".parity"))).not.toBe(owner);
  });

  it("gives an argv task no credential at all: what it reads comes as a bundle", async () => {
    const out = await WORKERS.container?.().run(argv(["git", "log", "--format=%s", "-1"]), lease());
    expect(out).toMatchObject({ status: "done", exit: 0, output: "first" });
    const stdin = readFileSync(join(r.path, "stdin"));
    const line = JSON.parse(stdin.subarray(0, stdin.indexOf(10)).toString("utf8"));
    expect(line.remote).toBeUndefined();
    expect(line).not.toHaveProperty("git");
    expect(line).not.toHaveProperty("claude");
    expect(stdin.includes(GH)).toBe(false);
    expect(stdin.subarray(stdin.indexOf(10) + 1, stdin.indexOf(10) + 17).toString()).toMatch(
      /^# v\d git bundle/,
    );
  }, 60_000);

  it("writes its task span on the hub's log, with the size it gave the container (#1072)", async () => {
    await WORKERS.container?.().run(argv(["true"]), lease());
    const tasks = readSpans(readEvents(r.dir)).spans.filter((s) => s.kind === "task");
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({
      workerKind: "container",
      memoryGB: 8,
      cpus: 2,
      result: "done",
    });
    expect(tasks[0]?.ms).toBeTypeOf("number");
    expect([sizeGB("8g"), sizeGB("512m"), sizeGB("1073741824"), sizeGB("lots")]).toEqual([
      8,
      0.5,
      1,
      undefined,
    ]);
  }, 60_000);

  /** A container whose stdout is `lines`, then `after`. */
  const saying = (lines: string[], after = "") => {
    writeFileSync(join(r.path, "said"), `${lines.join("\n")}\n`);
    const run = `run) cat > /dev/null; cat "$DOCKER_FAKE_STATE/said"; ${after} ;;`;
    writeFileSync(docker, `#!/bin/sh\ncase "$1" in ${run}\n${NETWORK}\n*) : ;; esac\n`, {
      mode: 0o755,
    });
    return WORKERS.container?.() as Worker;
  };
  const LINE = "parity-worker ";
  const DONE = { status: "done", exit: 0 };

  it("takes back only what this task's agent says about itself: the code in there can print too", async () => {
    const ev = (o: object) => JSON.stringify({ ts: "2026-01-01T00:00:00.000Z", ...o });
    const files = {
      "events.jsonl": [
        // As the dispatch writes them: `parity:<agent>` (dispatch.ts), and a verdict `by` the bare name.
        ev({ type: "agent-stop", id: "d-1", agent: "parity:fixer" }),
        ev({ type: "agent-stop", id: "d-2", agent: "parity:fixer" }),
        ev({ type: "agent-start", id: "d-1", agent: "parity:security" }),
        ev({ type: "review-verdict", id: "d-1", by: "reviewer", verdict: "approve" }),
        ev({ type: "verify-end", id: "d-1", status: "passed" }),
        ev({ type: "constructor", id: "d-1" }),
        "not json",
      ].join("\n"),
      "questions.jsonl": JSON.stringify({ id: "q-1", status: "answered", answer: "approve" }),
      "migration.json": "{}",
    };
    const w = saying([`${LINE}${JSON.stringify({ result: DONE, files })}`]);
    expect(await w.run(task(), lease())).toMatchObject({ status: "done" });
    // The hub's own task span (#1072) is not something the container gave back.
    const log = () =>
      readFileSync(join(r.dir, "events.jsonl"), "utf8")
        .trim()
        .split("\n")
        .filter((l) => !HUB_SPAN.test(l));
    expect(log().map((l) => JSON.parse(l))).toMatchObject([
      { type: "agent-stop", id: "d-1", agent: "parity:fixer" },
    ]);
    expect(existsSync(join(r.dir, "questions.jsonl"))).toBe(false);
    expect(existsSync(join(r.dir, "migration.json"))).toBe(false);
    // A command is the target's own code from end to end: it gives back its output and nothing else.
    expect(await w.run(argv(["true"], { id: "d-1" }), lease())).toMatchObject({ status: "done" });
    expect(log()).toHaveLength(1);
  });

  it("a line that only looks like the entry's does not take the hub down", async () => {
    const w = saying([`${LINE}{oops`, `${LINE}null`, `${LINE}${JSON.stringify({ result: DONE })}`]);
    expect(await w.run(task(), lease())).toMatchObject({ status: "done" });
    expect(await saying([`${LINE}{oops`]).run(task(), lease())).toMatchObject({
      ...{ status: "failed", reason: expect.stringContaining("without a result") },
    });
  });

  it("does not beat for a container that hangs", async () => {
    let beats = 0;
    const w = saying([`${LINE}{"beat":true}`], "sleep 1");
    const run = w.run(
      task(),
      lease(undefined, () => beats++),
    );
    await waitFor(() => calls() === "" && beats > 0);
    // 50 of the hub's own ticks (20 ms) fit in the second it says nothing. Some are due before: the hub beats
    // while it makes the task's network.
    await run;
    expect(beats).toBeLessThan(35);
  });
});

/**
 * A brief is built with the hub's paths, and a container has none of the hub's disk (#1009's review). Each agent a
 * loop dispatches gets its real brief, through the real entry, and checks inside that every path it names is there.
 */
describe("what an agent's relay grant may do (#1025 review)", () => {
  it("is the agent's model, its runner's and Claude Code's own, with a ceiling over the dispatch's", () => {
    const agents = readdirSync(join(agentKitRoot(), "agents"))
      .filter((f) => f.endsWith(".md"))
      .map((f) => f.slice(0, -3));
    // Every agent a task can run: a list that came out empty would check nothing.
    expect(agents.length).toBeGreaterThanOrEqual(15);
    for (const agent of agents) {
      const g = grantLimits({ agent, maxBudgetUsd: 5 });
      expect(g.maxUsd, agent).toBe(12);
      expect(g.models, agent).toContain("haiku");
      expect(
        g.models.every((m) => /^(haiku|sonnet|opus|fable|claude-[\w-]+)$/.test(m)),
        agent,
      ).toBe(true);
    }
    // The fixer's runner and Claude Code's background calls are both Haiku: one entry.
    expect(grantLimits({ agent: "fixer", maxBudgetUsd: 1 }).models).toEqual(["sonnet", "haiku"]);
  });
});

describe("what a brief names reaches the container", () => {
  const PLAN = {
    url: "https://shop.example.com",
    target: { name: "tanstack-deco" },
    source: { kind: "deco-fresh" },
    pages: [{ path: "/", kind: "home", components: ["Hero"] }],
    components: [
      {
        ...{ name: "Hero", role: "Hero", scope: "page", origin: "both", status: "pending" },
        ...{ file: "sections/Hero.tsx", selector: ".hero" },
      },
    ],
  };
  /** A migration with every kind of file a brief names: plan, routes, golden, findings, issues, a run, a capture, the source. */
  function migration() {
    // As `r.dir` is: on a Mac the temporary directory has two names.
    const at = realpathSync(r.path);
    const source = join(at, "source-repo");
    mkdirSync(join(source, "sections"), { recursive: true });
    execFileSync("git", ["init", "-q", source]);
    writeFileSync(join(source, "sections", "Hero.tsx"), "export default 'cut'\n");
    writeFileSync(join(source, ".env"), "SECRET=nope\n");
    git(source, "add", "-A");
    git(source, "-c", "user.name=qa", "-c", "user.email=qa@example.com", "commit", "-qm", "cut");
    const sha = git(source, "rev-parse", "HEAD");
    // After the cut: someone's edit that is not the migration's source.
    writeFileSync(join(source, "sections", "Hero.tsx"), "export default 'later'\n");
    const state = {
      source: { repo: source, snapshot: { sha }, prodUrl: "https://shop.example.com" },
      target: { repo: "acme/store", branch: "trunk" },
      conventions: { rules: [], gates: [], packageManager: "bun" },
      platform: "tanstack-deco",
    };
    const put = (rel: string, text: string | Buffer) => {
      mkdirSync(dirname(join(r.dir, rel)), { recursive: true });
      writeFileSync(join(r.dir, rel), text);
    };
    put("migration.json", JSON.stringify(state));
    put("migration-plan.json", JSON.stringify(PLAN));
    put("routes.json", "{}");
    put("golden/context.json", "{}");
    put(relative(r.dir, issuesFile(r.dir, "/", 1)), '{"issues":[]}');
    put(
      "manifest.json",
      JSON.stringify({ timestamp: "1", components: [{ selector: ".hero", role: "Hero" }] }),
    );
    const shot = join(at, "parity-output", "runs", "r1", "shot.png");
    put("qa/r1-x/findings.json", JSON.stringify({ "F-1": { evidence: shot } }));
    mkdirSync(dirname(shot), { recursive: true });
    writeFileSync(shot, Buffer.from([0x89, 0x50, 0, 1, 2]));
    return { state, sha, shot, source };
  }
  const briefOf = (agent: string, m: ReturnType<typeof migration>): string => {
    if (agent === "porter")
      return porterPrompt(
        r.dir,
        r.work,
        {
          ...{ plan: PLAN, state: m.state, sourceDir: m.source, missing: [], runs: [] },
          components: [{ name: "Hero", files: ["sections/Hero.tsx"] }],
        } as never,
        { component: "Hero", attempt: 1, branch: "parity/hero", batch: "parity/batch" },
      );
    return promptFor(
      {
        ...{ do: "dispatch", agent, page: "/", round: 1, attempt: 1, cards: ["C-1"], refs: [] },
        ...{ reason: "a card", facts: { score: 0.5, target: 0.9, issues: [] }, deferred: [] },
      } as never,
      {
        ...{ dir: r.dir, state: m.state, plan: PLAN, page: "/", events: [], branch: "parity/x" },
        cards: [{ id: "C-1", component: "Hero", recorded: [] }],
        rows: [{ id: "C-1", findings: "qa/r1-x/findings.json" }],
        ...{ pr: 7, preview: "https://pr-7.example.com" },
        measured: `{"screenshots":["${m.shot}"]}`,
      } as never,
    );
  };
  const job = (agent: string, prompt: string) => ({ agent, prompt, maxTurns: 5, maxBudgetUsd: 1 });
  const read = (task: WorkerTask) => WORKERS.container?.("brief").run(task, lease());
  const looked = () => JSON.parse(readFileSync(join(r.path, "brief.json"), "utf8"));

  it("ships every path of every agent's brief, mapped to where it lands in the container", async () => {
    const m = migration();
    const agents = [...Object.keys(AGENT_LIMITS), "porter"].filter(
      (a, i, all) => all.indexOf(a) === i,
    );
    // The loops' agents: a list that came out short would be a walk over nothing.
    expect(agents.length).toBeGreaterThanOrEqual(11);
    for (const agent of agents) {
      const prompt = briefOf(agent, m);
      expect(prompt, agent).toContain(r.dir);
      const out = await read(task({ branch: null, write: false, job: job(agent, prompt) }));
      expect(out, agent).toMatchObject({ status: "done" });
      const got = looked();
      expect(got.paths.length, agent).toBeGreaterThan(0);
      expect(got.missing, agent).toEqual([]);
      for (const hub of [r.dir, m.source, dirname(dirname(m.shot))])
        expect(got.prompt, agent).not.toContain(hub);
    }
    // The source is the cut: not the edit after it, and never its `.env`.
    const porter = briefOf("porter", m);
    await read(task({ branch: null, write: false, job: job("porter", porter) }));
    const at = /^source_dir: (.+)$/m.exec(looked().prompt)?.[1] as string;
    expect(readFileSync(join(at, "sections", "Hero.tsx"), "utf8")).toBe("export default 'cut'\n");
    expect(existsSync(join(at, ".env"))).toBe(false);
  }, 240_000);

  it("gives a fixer the hub's gate baseline, which no brief names: without it every fix stops unpushed", async () => {
    const m = migration();
    const prompt = briefOf("fixer", m);
    expect(prompt).not.toContain("gate-baseline.json");
    await read(task({ job: job("fixer", prompt) }));
    expect(looked().baseline).toBe(false);
    writeFileSync(join(r.dir, "gate-baseline.json"), JSON.stringify({ pages: {} }));
    await read(task({ job: job("fixer", prompt) }));
    expect(looked().baseline).toBe(true);
  }, 120_000);

  it("sends a recording of any real size whole: every page-loop brief names it", async () => {
    const m = migration();
    // A tar of its own, not the line's. Random bytes: a hole in the file travels as a hole in a Mac's tar.
    const shot = join(r.dir, "golden", "files", "home.png");
    mkdirSync(dirname(shot), { recursive: true });
    writeFileSync(shot, randomBytes(65 << 20));
    expect(await read(task({ job: job("fixer", briefOf("fixer", m)) }))).toMatchObject({
      status: "done",
    });
    const at = /^golden_dir: (.+)$/m.exec(looked().prompt)?.[1] as string;
    expect(readFileSync(join(at, "context.json"), "utf8")).toBe("{}");
    expect(statSync(join(at, "files", "home.png")).size).toBe(65 << 20);
  }, 120_000);

  it("sends the capture of a large store, 80 MB with its images, with the task of each page", () => {
    const at = join(r.dir, "migrate", "www.example.com");
    mkdirSync(at, { recursive: true });
    writeFileSync(join(at, "image.png"), Buffer.alloc(80 << 20));
    const ship = shipBrief(`capture: ${at}\n`, "porter", r.dir);
    expect("refused" in ship ? ship.refused : Object.keys(ship.files)).toEqual([
      ".parity/migrate/www.example.com/image.png",
    ]);
  });

  it("sends a file a list names with a colon after it, or a sentence with a dot", () => {
    const at = join(r.dir, "briefs", "facts");
    mkdirSync(at, { recursive: true });
    for (const f of ["tree.txt", "links.json"]) writeFileSync(join(at, f), "{}");
    const brief = `- ${at}/tree.txt: the markup\nRead ${at}/links.json. Then start.`;
    const ship = shipBrief(brief, "porter", r.dir);
    if ("refused" in ship) throw new Error(ship.refused);
    expect(Object.keys(ship.files).sort()).toEqual([
      ".parity/briefs/facts/links.json",
      ".parity/briefs/facts/tree.txt",
    ]);
    expect(ship.prompt).toBe(brief.replaceAll(r.dir, "/parity-task/.parity"));
  });

  it("sends the brief without a recording past the cap, so its agent reads production itself", () => {
    const m = migration();
    const shot = join(r.dir, "golden", "files", "home.png");
    mkdirSync(dirname(shot), { recursive: true });
    writeFileSync(shot, "");
    // A hole: the size is what is read, and no disk is used.
    truncateSync(shot, 513 << 20);
    const out = shipBrief(briefOf("fixer", m), "fixer", r.dir);
    if ("refused" in out) throw new Error(out.refused);
    expect(out.golden).toBe(false);
    expect(out.prompt).not.toMatch(/^golden_dir:/m);
    expect(out.prompt).toMatch(/^prod_url: https/m);
  });

  it("refuses a path that climbs out of `.parity/`, by its name or by a link, from the brief or a file it names", async () => {
    const m = migration();
    const secret = join(dirname(r.dir), ".env");
    writeFileSync(secret, "SECRET=nope\n");
    symlinkSync(dirname(r.dir), join(r.dir, "qa", "up"));
    const findings = join(r.dir, "qa", "r1-x", "findings.json");
    const refused = async (text: string) => {
      const out = await read(task({ job: job("fixer", `${briefOf("fixer", m)}${text}`) }));
      expect(out, text).toMatchObject({
        status: "failed",
        reason: expect.stringContaining("not sent to a container"),
      });
    };
    await refused(`\nread: ${r.dir}/../.env`);
    await refused(`\nread: ${r.dir}/qa/up/.env`);
    writeFileSync(findings, JSON.stringify({ "F-1": { evidence: `${r.dir}/../.env` } }));
    await refused("");
    expect(calls()).not.toMatch(/^run /m);
  }, 60_000);

  it("never walks a root named with a last slash or a `..` back to it: it holds every worktree (#1030 review)", () => {
    const m = migration();
    const output = dirname(dirname(dirname(m.shot)));
    const secrets = [join(r.dir, "worktrees", "other", ".env"), join(output, "other", ".env")];
    for (const f of secrets) {
      mkdirSync(dirname(f), { recursive: true });
      writeFileSync(f, "SECRET=nope\n");
    }
    const findings = join(r.dir, "qa", "r1-x", "findings.json");
    const brief = briefOf("fixer", m);
    const shipped = (extra: string) => {
      const out = shipBrief(`${brief}${extra}`, "fixer", r.dir);
      if ("refused" in out) throw new Error(out.refused);
      return Object.keys(out.files);
    };
    const base = shipped("");
    // What the brief names on its own: the floor, so "no `.env`" below is not a walk over nothing.
    expect(base.length).toBeGreaterThanOrEqual(3);
    const lines = [r.dir, `${r.dir}/`, `${r.dir}/qa/../`, `${r.dir}/qa/..`, output, `${output}/`];
    for (const line of lines) {
      // In the brief, and in a file it names (a container writes some of those).
      expect(shipped(`\nread: ${line}`), line).toEqual(base);
      writeFileSync(findings, JSON.stringify({ "F-1": { evidence: m.shot, also: line } }));
      expect(shipped(""), line).toEqual(base);
      writeFileSync(findings, JSON.stringify({ "F-1": { evidence: m.shot } }));
    }
    // A folder named with its slash still goes in, at a path that is there in the container.
    const folder = shipBrief(`${brief}\nread: ${r.dir}/qa/r1-x/`, "fixer", r.dir);
    if ("refused" in folder) throw new Error(folder.refused);
    expect(Object.keys(folder.files)).toContain(".parity/qa/r1-x/findings.json");
    expect(folder.prompt).toMatch(/^read: \/parity-task\/\.parity\/qa\/r1-x$/m);
    // And climbing out is still refused.
    expect(shipBrief(`${brief}\nread: ${r.dir}/../.env`, "fixer", r.dir)).toHaveProperty("refused");
  }, 60_000);

  it("ships a path whose `..` stays inside `.parity/`, as the path it resolves to", async () => {
    const m = migration();
    writeFileSync(join(r.dir, "qa", "n.json"), "{}\n");
    const out = await read(
      task({ job: job("fixer", `${briefOf("fixer", m)}\nread: ${r.dir}/qa/x/../n.json`) }),
    );
    expect(out).toMatchObject({ status: "done" });
    const got = looked();
    expect(got.missing).toEqual([]);
    expect(got.prompt).not.toContain("/../");
    const at = [...got.prompt.matchAll(/read: (\S+)$/gm)].at(-1)?.[1] as string;
    expect(at).toMatch(/\/qa\/n\.json$/);
    expect(readFileSync(at, "utf8")).toBe("{}\n");
  }, 60_000);

  it("gives back what the agent was asked to write, at the hub's own path", async () => {
    const m = migration();
    rmSync(issuesFile(r.dir, "/", 1));
    const prompt = briefOf("triager", m);
    const out = await read(task({ branch: null, write: false, job: job("triager", prompt) }));
    expect(out).toMatchObject({ status: "done" });
    const given = JSON.parse(readFileSync(issuesFile(r.dir, "/", 1), "utf8"));
    expect(given).toMatchObject({ issues: [], by: "triager" });
    // The paths it wrote down are the hub's again: a card's evidence is read here, by the next agent's brief.
    expect(given.saw).toContain(m.shot);
    expect(given.saw.filter((p: string) => !existsSync(p))).toEqual([]);
  }, 60_000);

  it("refuses, before any container, a brief that names a file of this machine it does not send", async () => {
    const m = migration();
    writeFileSync(join(r.work, "notes.txt"), "the hub's\n");
    const stray = `${briefOf("fixer", m)}\nread: ${join(r.work, "notes.txt")}`;
    expect(await read(task({ job: job("fixer", stray) }))).toMatchObject({
      status: "failed",
      reason: expect.stringContaining(join(r.work, "notes.txt")),
    });
    // And the source with no cut to send it at.
    writeFileSync(
      join(r.dir, "migration.json"),
      JSON.stringify({ ...m.state, source: { repo: m.source } }),
    );
    expect(await read(task({ job: job("porter", briefOf("porter", m)) }))).toMatchObject({
      status: "failed",
      reason: expect.stringContaining("source.snapshot.sha"),
    });
    expect(calls()).not.toMatch(/^run /m);
  }, 60_000);
});

describe("what a container cannot make the hub believe", () => {
  const LINE = "parity-worker ";
  const DONE = { status: "done", exit: 0 };
  const ev = (o: object) => JSON.stringify({ ts: "2026-01-01T00:00:00.000Z", ...o });
  const saying = (lines: string[]) => {
    writeFileSync(join(r.path, "said"), `${lines.join("\n")}\n`);
    const run = `run) cat > /dev/null; cat "$DOCKER_FAKE_STATE/said" ;;`;
    writeFileSync(docker, `#!/bin/sh\ncase "$1" in ${run}\n${NETWORK}\n*) : ;; esac\n`, {
      mode: 0o755,
    });
    return WORKERS.container?.() as Worker;
  };
  const result = (events: object[], usage: object[] = []) =>
    `${LINE}${JSON.stringify({
      result: DONE,
      files: {
        "events.jsonl": events.map(ev).join("\n"),
        "llm-usage.jsonl": usage.map((u) => JSON.stringify(u)).join("\n"),
      },
    })}`;
  const gate = task({
    job: { agent: "reviewer", prompt: "Review it", maxTurns: 5, maxBudgetUsd: 1 },
  });
  const log = () =>
    existsSync(join(r.dir, "events.jsonl"))
      ? readFileSync(join(r.dir, "events.jsonl"), "utf8")
          .trim()
          .split("\n")
          .filter((l) => !HUB_SPAN.test(l))
      : [];

  it("fails a task with a second verdict, and keeps none of its events", async () => {
    const verdict = (v: string) => ({
      type: "review-verdict",
      id: "d-1",
      agent: "reviewer",
      verdict: v,
    });
    const w = saying([
      result([
        { type: "agent-start", id: "d-1", agent: "reviewer" },
        verdict("approve"),
        verdict("changes"),
      ]),
    ]);
    expect(await w.run(gate, lease())).toMatchObject({
      status: "failed",
      reason: expect.stringContaining("2 verdicts"),
    });
    expect(log()).toEqual([]);
    // One verdict is the gate's.
    await saying([result([verdict("changes")])]).run(gate, lease());
    expect(log().map((l) => JSON.parse(l).verdict)).toEqual(["changes"]);
  });

  it("keeps no verdict of a gate that did not end as done: a command can write one and kill its gate", async () => {
    const forged = [
      { type: "agent-stop", id: "d-1", agent: "reviewer", status: "failed" },
      { type: "review-verdict", id: "d-1", agent: "reviewer", verdict: "approve" },
    ];
    const died = result(forged).replace('"status":"done"', '"status":"failed"');
    expect(await saying([died]).run(gate, lease())).toMatchObject({ status: "failed" });
    expect(log().map((l) => JSON.parse(l).type)).toEqual(["agent-stop"]);
  });

  it("does not believe a result whose container did not exit 0: the entry was killed after somebody printed it", async () => {
    const w = saying([
      result([{ type: "review-verdict", id: "d-1", agent: "reviewer", verdict: "approve" }]),
    ]);
    writeFileSync(docker, readFileSync(docker, "utf8").replace('/said" ;;', '/said"; exit 137 ;;'));
    expect(await w.run(gate, lease())).toMatchObject({
      status: "failed",
      reason: expect.stringContaining("exited 137"),
    });
    expect(log()).toEqual([]);
  });

  it("fails a task with a second result", async () => {
    const w = saying([result([]), result([])]);
    expect(await w.run(gate, lease())).toMatchObject({
      status: "failed",
      reason: expect.stringContaining("2 results"),
    });
  });

  it("keeps only this dispatch's last usage line", async () => {
    // The dispatch's own line names `parity:<agent>` (dispatch.ts `spent`).
    const u = (o: object) => ({ kind: "agent", agent: "parity:reviewer", dispatchId: "d-1", ...o });
    const w = saying([
      result(
        [],
        [
          u({ input: 1e12 }),
          u({ dispatchId: "d-2" }),
          u({ agent: "parity:fixer" }),
          u({ input: 5 }),
        ],
      ),
    ]);
    expect(await w.run(gate, lease())).toMatchObject({ status: "done" });
    expect(r.usage()).toEqual([u({ input: 5 })]);
  });

  it("drops a line over the cap and fails the task, without holding it whole", async () => {
    const big = join(r.path, "big");
    writeFileSync(big, "x".repeat(MAX_LINE + 10));
    writeFileSync(join(r.path, "said"), `\n${result([])}\n`);
    const run = `run) cat > /dev/null; cat "${big}" "$DOCKER_FAKE_STATE/said" ;;`;
    writeFileSync(docker, `#!/bin/sh\ncase "$1" in ${run}\n${NETWORK}\n*) : ;; esac\n`, {
      mode: 0o755,
    });
    expect(await WORKERS.container?.().run(gate, lease())).toMatchObject({
      status: "failed",
      reason: expect.stringContaining(`over ${MAX_LINE >> 20} MB`),
    });
  }, 60_000);

  it("is told so by the entry when a log it gives back is over its cap", async () => {
    expect(await WORKERS.container?.("loud").run(task(), lease())).toMatchObject({
      status: "failed",
      reason: expect.stringContaining("events.jsonl is over"),
    });
    expect(calls()).toMatch(/^run --rm -i --init --log-driver none /m);
  }, 60_000);
});
