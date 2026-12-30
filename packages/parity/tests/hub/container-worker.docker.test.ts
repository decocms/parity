/**
 * The container worker against a real Docker and a real worker image (`Dockerfile.worker`). It needs both, so
 * it runs only when `PARITY_WORKER_TEST_IMAGE` names an image this machine has:
 *
 *   docker build -t parity-worker:local -f packages/parity/Dockerfile.worker .
 *   PARITY_WORKER_TEST_IMAGE=parity-worker:local bunx vitest run tests/hub/container-worker.docker.test.ts
 *
 * An agent task cannot get to work here: its transport is the target's real remote, and the rig's is a path
 * on this disk. What is checked is that it fails as a result, with none of what it was handed in the reason.
 */
import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { containerPreflight, containerWorker, ownerOf } from "../../src/hub/container-worker.ts";
import type { WorkerTask } from "../../src/hub/worker.ts";
import { rig } from "./dispatch.rig.ts";

const image = process.env.PARITY_WORKER_TEST_IMAGE?.trim();
const why = image
  ? await containerPreflight(image)
  : "PARITY_WORKER_TEST_IMAGE is not set, so there is no worker image to run";
if (why) console.warn(`container-worker.docker.test.ts skipped: ${why}`);

let r: ReturnType<typeof rig>;
beforeEach(() => {
  vi.stubEnv("PARITY_HUB_URL", "");
  r = rig("trunk", "trunk");
});
afterEach(() => {
  vi.unstubAllEnvs();
  r.cleanup();
});

const mine = () =>
  execFileSync("docker", ["ps", "-aq", "--filter", `label=parity.worker.owner=${ownerOf(r.dir)}`], {
    encoding: "utf8",
  }).trim();
const argv = (cmd: string[]): WorkerTask => ({
  ...{ id: "d-1", isolation: "gate", branch: null, write: false },
  job: { argv: cmd },
});

describe.skipIf(!!why)(`a real container${why ? ` (skipped: ${why})` : ""}`, () => {
  const make = () =>
    containerWorker({
      dir: r.dir,
      repoDir: r.work,
      image: image as string,
      stopSeconds: 2,
      beatMs: 500,
    });

  it("runs the target's code on a checkout it got as a bundle, as the sandbox user, and leaves nothing", async () => {
    vi.stubEnv("GH_TOKEN", `ghp_${"Zz9".repeat(12)}`);
    let beats = 0;
    const script = "git log -1 --format=%s; id -un; cat a.txt; env | grep -c -i token || true";
    const out = await make().run(argv(["sh", "-c", script]), {
      signal: new AbortController().signal,
      beat: () => beats++,
    });
    expect(out).toMatchObject({ status: "done", exit: 0 });
    expect(out.output?.split("\n")).toEqual(["first", "sandbox", "a", "0"]);
    expect(beats).toBeGreaterThan(0);
    expect(mine()).toBe("");
  }, 180_000);

  it("stops and removes a container whose lease ends", async () => {
    const stop = new AbortController();
    const run = make().run(argv(["sleep", "600"]), { signal: stop.signal, beat: () => {} });
    for (let i = 0; i < 120 && !mine(); i++) await new Promise((f) => setTimeout(f, 500));
    expect(mine()).not.toBe("");
    stop.abort();
    expect((await run).status).toBe("aborted");
    expect(mine()).toBe("");
  }, 180_000);

  it("ends an agent task it cannot fetch for as a failure that names none of its credentials", async () => {
    const token = `ghp_${"Yy8".repeat(12)}`;
    const key = `sk-ant-test-${"w".repeat(24)}`;
    vi.stubEnv("GH_TOKEN", token);
    const w = containerWorker({
      ...{ dir: r.dir, repoDir: r.work, image: image as string },
      credential: () => ({ label: "org", env: { ANTHROPIC_API_KEY: key } }),
    });
    const out = await w.run(
      {
        ...{ id: "d-2", isolation: "component:hero", branch: "parity/hero", write: true },
        job: { agent: "fixer", prompt: "Fix it", maxTurns: 1, maxBudgetUsd: 0.01 },
      },
      { signal: new AbortController().signal, beat: () => {} },
    );
    expect(out).toMatchObject({ status: "failed", reason: expect.stringContaining("git fetch") });
    expect(JSON.stringify(out)).not.toContain(token);
    expect(JSON.stringify(out)).not.toContain(key);
    expect(mine()).toBe("");
  }, 180_000);
});
