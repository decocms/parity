/**
 * The version guard at the top of `runWorkerTask` (#920): the stdin line is the hub's internal types, so a task
 * written by another parity is refused before anything of it lands. The control case is the same line with this
 * build's version: it gets past the guard and makes a task folder, which is what "nothing ran" is measured by.
 */
import { readdirSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type TaskInput, runWorkerTask } from "../../src/hub/worker-task.ts";
import { getPackageVersion } from "../../src/util/version.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";
import { rig } from "./dispatch.rig.ts";

let tmp: ReturnType<typeof makeTmpDir>;
beforeEach(() => {
  tmp = makeTmpDir("parity-worker-task-");
});
afterEach(() => tmp.cleanup());

const line = (over: Partial<Record<keyof TaskInput, unknown>>) =>
  Buffer.from(
    `${JSON.stringify({
      ...{ v: 1, version: getPackageVersion(), base: "main", files: {} },
      author: { name: "qa", email: "qa@example.com" },
      remote: "/nonexistent/acme.git",
      task: {
        ...{ id: "d-1", isolation: "component:hero", branch: "parity/hero", write: true },
        job: { agent: "fixer", prompt: "Fix it", maxTurns: 1, maxBudgetUsd: 0.01 },
      },
      ...over,
    })}\n`,
  );

const start = (raw: Buffer) => {
  const dispatch = vi.fn();
  const say = vi.fn();
  const deadline = vi.fn();
  const ran = runWorkerTask(raw, {
    ...{ root: tmp.path, signal: new AbortController().signal },
    ...{ say, dispatch, deadline },
  });
  return { ran, dispatch, say, deadline };
};

describe("runWorkerTask refuses a task written by another version", () => {
  it.each([
    ["another parity", { version: "0.0.0-other", ttlMs: 60_000 }, "0.0.0-other"],
    ["another line format", { v: 2, ttlMs: 60_000 }, getPackageVersion()],
  ])("%s: failed with its reason, and nothing ran", async (_, over, hub) => {
    const { ran, dispatch, say, deadline } = start(line(over));
    const out = await ran;
    expect(out).toEqual({
      result: {
        status: "failed",
        reason: `this image has parity ${getPackageVersion()} and the hub ${hub}: build the image from the hub's checkout`,
      },
      files: {},
    });
    expect(dispatch).not.toHaveBeenCalled();
    expect(say).not.toHaveBeenCalled();
    // Not even its deadline was taken: the command would otherwise keep the process up for it.
    expect(deadline).not.toHaveBeenCalled();
    expect(readdirSync(tmp.path)).toEqual([]);
  });

  it("the same line from this version gets past the guard (the control: the checks above can fail)", async () => {
    const { ran, deadline } = start(line({ ttlMs: 60_000 }));
    // It fails later, on a remote that is not there; what matters is that it started.
    const out = await ran.catch((e: Error) => ({ thrown: e.message }));
    expect(out).toBeDefined();
    expect(deadline).toHaveBeenCalledWith(60_000);
    expect(readdirSync(tmp.path).filter((f) => f.startsWith("task-"))).toHaveLength(1);
  });
});

describe("runWorkerTask and a joined worker's own account", () => {
  const LOGIN = { CLAUDE_CODE_OAUTH_TOKEN: `sk-ant-oat01-${"o".repeat(30)}` };
  const heard = async (
    over: Record<string, unknown>,
    ownAccount?: () => { label: string; env: Record<string, string> },
  ) => {
    const r = rig("trunk", "trunk");
    try {
      const seen: unknown[] = [];
      await runWorkerTask(line({ remote: r.remote, base: "trunk", ...over }), {
        ...{ root: tmp.path, signal: new AbortController().signal, say: () => {} },
        ownAccount,
        dispatch: async (i) => {
          seen.push({ credential: i.credential?.(), relay: !!i.modelRelay });
          return {
            status: "done",
            dispatchId: String(i.id),
            sessionId: null,
            costUsd: null,
            stepsLost: 0,
          };
        },
      });
      return seen;
    } finally {
      r.cleanup();
    }
  };

  it("hands the agent the login it holds, for a task the hub sent for it, and not through the relay", async () => {
    const seen = await heard({ ownAccount: true }, () => ({ label: "own", env: LOGIN }));
    expect(seen).toEqual([{ credential: { label: "own", env: LOGIN }, relay: false }]);
  });

  it("runs on the account the hub lent, before its own, and as a login the agent's shell must not see", async () => {
    const own = () => ({ label: "own", env: { CLAUDE_CODE_OAUTH_TOKEN: "mine" } });
    const seen = await heard({ lent: LOGIN }, own);
    // `relay: false`: the dispatch scrubs it from the shell's environment (`CLAUDE_CODE_SUBPROCESS_ENV_SCRUB`).
    expect(seen).toEqual([{ credential: { label: "hub", env: LOGIN }, relay: false }]);
  });

  it("never falls back to this machine's login when it brought none", async () => {
    const seen = await heard({ ownAccount: true });
    expect(seen).toEqual([
      { credential: { error: expect.stringContaining("brought none") }, relay: false },
    ]);
  });

  it("does not use it for a task the hub sent through the relay", async () => {
    const relay = { ANTHROPIC_BASE_URL: "http://127.0.0.1:9/x", ANTHROPIC_AUTH_TOKEN: "t" };
    const seen = await heard({ claude: relay }, () => ({ label: "own", env: LOGIN }));
    expect(seen).toEqual([{ credential: { label: "container", env: relay }, relay: true }]);
  });
});
