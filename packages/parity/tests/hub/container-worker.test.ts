import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  bindWorker,
  containerWorker,
  ownerOf,
  removeOrphans,
  workerRefusal,
} from "../../src/hub/container-worker.ts";
import { type Worker, type WorkerTask, localWorker } from "../../src/hub/worker.ts";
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
  run)
    env > "$state/run-env"
    prev=; for a; do [ "$prev" = --name ] && name=$a; prev=$a; done
    echo $$ > "$state/$name.pid"
    cat > "$state/stdin"
    PARITY_WORKER_ROOT=$(mktemp -d "$state/root.XXXXXX") exec bun "$DOCKER_FAKE_ENTRY" < "$state/stdin" ;;
esac
`;

const CLAUDE = { ANTHROPIC_API_KEY: `sk-ant-test-${"q".repeat(24)}` };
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
  it("hands credentials over on stdin: never in argv, docker's environment or a mount", async () => {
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
    // Where they are: the one line on its stdin.
    const stdin = readFileSync(join(r.path, "stdin"), "utf8");
    expect(stdin).toContain(GH);
    expect(stdin).toContain(CLAUDE.ANTHROPIC_API_KEY);
    for (const where of [run, env]) {
      expect(where).not.toContain(GH);
      expect(where).not.toContain(CLAUDE.ANTHROPIC_API_KEY);
    }
    // Inside, the agent got exactly the organization's credential, and an approval it cannot redeem.
    const got = JSON.parse(readFileSync(join(r.path, "agent.json"), "utf8"));
    expect(got.credential).toEqual({ label: "container", env: CLAUDE });
    expect(got.approvals).toMatch(/container/);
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
    expect(await removeOrphans(r.dir, docker)).toEqual(["dead"]);
    expect(calls()).toContain(`ps -a --filter label=parity.worker.owner=${owner}`);
    expect(calls()).toMatch(/^rm -f dead$/m);
    expect(calls()).not.toMatch(/^rm -f alive$/m);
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

  /** A container whose stdout is `lines`, then `after`. */
  const saying = (lines: string[], after = "") => {
    writeFileSync(join(r.path, "said"), `${lines.join("\n")}\n`);
    const run = `run) cat > /dev/null; cat "$DOCKER_FAKE_STATE/said"; ${after} ;;`;
    writeFileSync(docker, `#!/bin/sh\ncase "$1" in ${run}\n*) : ;; esac\n`, { mode: 0o755 });
    return WORKERS.container?.() as Worker;
  };
  const LINE = "parity-worker ";
  const DONE = { status: "done", exit: 0 };

  it("takes back only what this task's agent says about itself: the code in there can print too", async () => {
    const ev = (o: object) => JSON.stringify({ ts: "2026-01-01T00:00:00.000Z", ...o });
    const files = {
      "events.jsonl": [
        ev({ type: "agent-stop", id: "d-1", agent: "fixer" }),
        ev({ type: "agent-stop", id: "d-2", agent: "fixer" }),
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
    const log = () => readFileSync(join(r.dir, "events.jsonl"), "utf8").trim().split("\n");
    expect(log().map((l) => JSON.parse(l))).toMatchObject([{ type: "agent-stop", id: "d-1" }]);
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
    // Many of the hub's own ticks (20 ms) fit in the second it says nothing.
    await run;
    expect(beats).toBeLessThan(15);
  });
});
