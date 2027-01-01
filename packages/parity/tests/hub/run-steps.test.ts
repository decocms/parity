import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readEvents } from "../../src/hub/data.ts";
import { runSteps } from "../../src/hub/run-steps.ts";
import { readQuestions } from "../../src/questions.ts";
import { liveProgress } from "../../src/step-progress.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const porting = vi.hoisted(() => ({ impl: async (): Promise<unknown> => ({}) }));
const verify = vi.hoisted(() => ({ impl: async (): Promise<unknown> => ({}) }));
vi.mock("../../src/hub/round-hunt.ts", async (real) => ({
  ...(await real<typeof import("../../src/hub/round-hunt.ts")>()),
  verifyRound: () => verify.impl(),
}));
const thrown = vi.hoisted(() => ({
  message: "",
  throws: async (): Promise<never> => {
    throw new Error(thrown.message);
  },
}));
vi.mock("../../src/hub/go-live-sources.ts", async (real) => ({
  ...(await real<typeof import("../../src/hub/go-live-sources.ts")>()),
  runGoLiveSources: () => thrown.throws(),
}));
vi.mock("../../src/hub/go-live-perf.ts", async (real) => ({
  ...(await real<typeof import("../../src/hub/go-live-perf.ts")>()),
  runPerfOptimization: () => thrown.throws(),
}));
vi.mock("../../src/hub/go-live.ts", async (real) => ({
  ...(await real<typeof import("../../src/hub/go-live.ts")>()),
  runGoLive: () => thrown.throws(),
}));
vi.mock("../../src/hub/porting.ts", async (real) => ({
  ...(await real<typeof import("../../src/hub/porting.ts")>()),
  runPortingIn: () => porting.impl(),
}));

const target = vi.hoisted(() => ({
  // biome-ignore lint/suspicious/noExplicitAny: the step's own deps
  impl: async (_dir: string, _deps?: any): Promise<unknown> => ({}),
  calls: 0,
}));
vi.mock("../../src/hub/target-repo.ts", async (real) => ({
  ...(await real<typeof import("../../src/hub/target-repo.ts")>()),
  runTargetRepo: (o: { dir: string }, deps: unknown) => {
    target.calls++;
    return target.impl(o.dir, deps);
  },
}));

const seen = vi.hoisted(() => ({ GH_TOKEN: undefined as string | undefined }));
vi.mock("../../src/hub/discovery.ts", async (real) => {
  const { gitChildEnv } = await import("../../src/hub/org-git.ts");
  return {
    ...(await real<typeof import("../../src/hub/discovery.ts")>()),
    runDiscovery: async () => {
      seen.GH_TOKEN = gitChildEnv({ GH_TOKEN: "operator" }).GH_TOKEN;
    },
  };
});

let cleanup = () => {};
afterEach(() => cleanup());

describe("porting, bound for the run", () => {
  const ends = (dir: string) =>
    readEvents(dir).filter((e) => e.type === "porting-start" || e.type === "porting-end");

  it("writes an end for a porting that returned or threw before its loop recorded one", async () => {
    const t = makeTmpDir();
    cleanup = t.cleanup;
    const step = runSteps(t.path, {}).steps.porting as (s: AbortSignal) => Promise<unknown>;
    // Its lock held by another porting: it returns `paused` with no record of its own.
    porting.impl = async () => ({
      end: "paused",
      reason: "another porting loop runs this migration",
    });
    await step(new AbortController().signal);
    porting.impl = async () => {
      throw new Error("the organization has no GitHub credential");
    };
    await step(new AbortController().signal);
    const seen = ends(t.path);
    expect(seen.map((e) => [e.type, e.end ?? null])).toEqual([
      ["porting-start", null],
      ["porting-end", "paused"],
      ["porting-start", null],
      ["porting-end", "failed"],
    ]);
    expect(seen[3]?.reason).toContain("no GitHub credential");
  });

  it("adds nothing when the porting wrote its own end", async () => {
    const t = makeTmpDir();
    cleanup = t.cleanup;
    const { emitEvent } = await import("../../src/events.ts");
    porting.impl = async () => {
      emitEvent(t.path, "porting-start", { id: "p1" });
      emitEvent(t.path, "porting-end", { id: "p1", end: "stop", why: "ported", reason: "ok" });
      return { end: "stop", why: "ported", reason: "ok" };
    };
    await (runSteps(t.path, {}).steps.porting as (s: AbortSignal) => Promise<unknown>)(
      new AbortController().signal,
    );
    expect(ends(t.path).map((e) => e.id)).toEqual(["p1", "p1"]);
  });
});

describe("the repository step, bound for the run", () => {
  it("says the git it runs by its verb, with no flag and no path, and nothing once it ended", async () => {
    const t = makeTmpDir();
    cleanup = t.cleanup;
    let live: unknown;
    target.impl = async (dir, deps) => {
      const o = { cwd: dir, env: process.env, signal: new AbortController().signal };
      const argv = [
        "git",
        "-c",
        "core.hooksPath=/dev/null",
        "-C",
        dir,
        "-c",
        "a.b=c",
        "status",
        "-q",
      ];
      const ran = deps.run(argv, o);
      live = liveProgress(dir);
      await ran;
    };
    await runSteps(t.path, {}).steps["target-repo"]?.(new AbortController().signal);
    target.impl = async () => ({});
    expect(live).toMatchObject({ "target-repo": { what: "command", label: "git status" } });
    expect(liveProgress(t.path)).toEqual({});
  });
});

describe("discovery, bound for the run", () => {
  it("runs its git on the organization's GitHub, never the operator's login", async () => {
    const t = makeTmpDir();
    cleanup = t.cleanup;
    const { steps } = runSteps(t.path, { git: () => ({ token: "org-token" }) });
    await steps.discovery?.(new AbortController().signal);
    expect(seen.GH_TOKEN).toBe("org-token");
  });
});

describe("the perf optimization, bound for the run", () => {
  it("runs on the configured worker: one that cannot start is its end, never a fall back to local", async () => {
    const t = makeTmpDir();
    cleanup = t.cleanup;
    vi.stubEnv("PARITY_WORKER", "container");
    vi.stubEnv("PARITY_WORKER_IMAGE", "");
    const { steps } = runSteps(t.path, {});
    await steps["perf-optimization"]?.(new AbortController().signal);
    vi.unstubAllEnvs();
    expect(readEvents(t.path)).toMatchObject([
      {
        type: "perf-opt-end",
        status: "inconclusive",
        reason: expect.stringContaining("PARITY_WORKER_IMAGE"),
      },
    ]);
  });
});

describe("the round's verification, bound for the run", () => {
  it("records each try under the round's key, and an error as its end instead of failing the run", async () => {
    const t = makeTmpDir();
    cleanup = t.cleanup;
    writeFileSync(
      join(t.path, "migration.json"),
      JSON.stringify({ round: 2, activeMilestone: "m1" }),
    );
    const step = runSteps(t.path, {}).steps.verification as (s: AbortSignal) => Promise<unknown>;
    verify.impl = async () => {
      throw new Error("readiness could not read the plan");
    };
    await step(new AbortController().signal);
    const seen = readEvents(t.path).filter((e) => /^verify-round-/.test(e.type));
    expect(seen.map((e) => [e.type, e.key])).toEqual([
      ["verify-round-start", "r2:m1"],
      ["verify-round-end", "r2:m1"],
    ]);
    expect(seen[1]?.reason).toContain("readiness");
  });
});

describe("the go-live, bound for the run", () => {
  it("writes what threw as the step's own end, which the router reads as a try that ended nothing", async () => {
    const t = makeTmpDir();
    cleanup = t.cleanup;
    writeFileSync(join(t.path, "migration.json"), JSON.stringify({ round: 3 }));
    const { steps } = runSteps(t.path, {});
    const names = ["go-live-sources", "perf-optimization", "go-live"] as const;
    for (const n of names) {
      thrown.message = `${n} broke`;
      await (steps[n] as (s: AbortSignal) => Promise<unknown>)(new AbortController().signal);
    }
    const seen = readEvents(t.path).filter((e) => /^(golive-|perf-opt-)/.test(e.type));
    expect(seen.map((e) => [e.type, e.status ?? e.key, e.reason ?? null])).toEqual([
      ["golive-sources-start", "g3", null],
      ["golive-sources-error", "g3", "go-live-sources broke"],
      ["perf-opt-end", "inconclusive", "perf-optimization broke"],
      ["golive-end", "failed", "go-live broke"],
    ]);
    const { loadRunInput } = await import("../../src/hub/run-router-input.ts");
    const g = loadRunInput(t.path, { now: Date.now() }).goLive;
    expect(g.sources).toMatchObject({
      next: null,
      tries: [{ end: "killed", reason: "go-live-sources broke" }],
    });
    expect(g.perf).toMatchObject([{ status: "inconclusive" }]);
    expect(g.ends).toMatchObject([{ status: "failed" }]);
  });
});

describe("a step without a usable GitHub credential, for a signed-in organization", () => {
  const SECRET = "github_pat_RECOGNIZABLE_OF_THE_ORG";
  const REFUSAL = "gh: Bad credentials (HTTP 401)";
  const run = (dir: string, git?: () => { token: string } | { error: string }) =>
    (runSteps(dir, { git }).steps["target-repo"] as (s: AbortSignal) => Promise<unknown>)(
      new AbortController().signal,
    );
  const githubQuestions = (dir: string) =>
    readQuestions(dir).filter((q) => q.blocks === "run: github credential");
  const lastEnd = async (dir: string) => {
    writeFileSync(join(dir, "migration.json"), "{}");
    const { loadRunInput } = await import("../../src/hub/run-router-input.ts");
    return loadRunInput(dir, { now: Date.now() }).steps["target-repo"]?.at(-1);
  };

  it("none at all: the step does not start, and waits on one question that names what is missing", async () => {
    const t = makeTmpDir();
    cleanup = t.cleanup;
    target.calls = 0;
    const none = () => ({ error: "a organização não tem credencial do GitHub" });
    await run(t.path, none);
    await run(t.path, none);
    expect(target.calls).toBe(0);
    const qs = githubQuestions(t.path);
    // Asked once: a second visit waits on the same question, it does not pile up another.
    expect(qs).toHaveLength(1);
    expect(qs[0]).toMatchObject({ status: "open", kind: "hard-stop" });
    expect(qs[0]?.question).toContain("não tem credencial do GitHub");
    // What the router reads: a wait on that question, not a failure it would try again.
    expect(await lastEnd(t.path)).toMatchObject({ status: "waiting", question: qs[0]?.id });
  });

  it("revoked in the middle of the run: GitHub's refusal ends in the same question, not in a retry", async () => {
    const t = makeTmpDir();
    cleanup = t.cleanup;
    const { emitEvent } = await import("../../src/events.ts");
    target.impl = async (dir) =>
      emitEvent(dir, "target-repo-end", { status: "failed", reason: REFUSAL });
    let access: { token: string } | { error: string } = { token: SECRET };
    await run(t.path, () => access);
    expect(await lastEnd(t.path)).toMatchObject({ status: "waiting" });
    // Then the admin removes it: still that one question.
    access = { error: "a organização não tem credencial do GitHub" };
    await run(t.path, () => access);
    const qs = githubQuestions(t.path);
    expect(qs).toHaveLength(1);
    expect(qs[0]?.question).toContain("Bad credentials");
    expect(await lastEnd(t.path)).toMatchObject({ status: "waiting", question: qs[0]?.id });
    const written = readFileSync(join(t.path, "events.jsonl"), "utf8") + JSON.stringify(qs);
    expect(written).not.toContain(SECRET);
  });

  it("sign-in off: the same refusal is the failure it always was, and nothing is asked", async () => {
    const t = makeTmpDir();
    cleanup = t.cleanup;
    const { emitEvent } = await import("../../src/events.ts");
    target.impl = async (dir) =>
      emitEvent(dir, "target-repo-end", { status: "failed", reason: REFUSAL });
    await run(t.path);
    expect(await lastEnd(t.path)).toMatchObject({ status: "failed", reason: REFUSAL });
    expect(readQuestions(t.path)).toEqual([]);
  });

  it("a refusal that is not GitHub's is the failure it is, and asks nothing about the credential", async () => {
    const t = makeTmpDir();
    cleanup = t.cleanup;
    const { emitEvent } = await import("../../src/events.ts");
    const other =
      "fatal: Authentication failed for 'https://git.example.com/acme/shop.git' (HTTP 401)";
    target.impl = async (dir) =>
      emitEvent(dir, "target-repo-end", { status: "failed", reason: other });
    await run(t.path, () => ({ token: SECRET }));
    expect(await lastEnd(t.path)).toMatchObject({ status: "failed", reason: other });
    expect(readQuestions(t.path)).toEqual([]);
  });

  it("porting waits on it too, with the question in its end", async () => {
    const t = makeTmpDir();
    cleanup = t.cleanup;
    let ran = false;
    porting.impl = async () => {
      ran = true;
      return {};
    };
    const step = runSteps(t.path, { git: () => ({ error: "sem credencial do GitHub" }) }).steps
      .porting as (s: AbortSignal) => Promise<unknown>;
    await step(new AbortController().signal);
    expect(ran).toBe(false);
    const qs = githubQuestions(t.path);
    expect(qs).toHaveLength(1);
    expect(readEvents(t.path).filter((e) => e.type === "porting-end")).toMatchObject([
      { end: "waiting", questions: [qs[0]?.id] },
    ]);
  });
});

describe("the verification and the go-live without a usable GitHub credential", () => {
  const LATE = ["verification", "go-live-sources", "perf-optimization", "go-live"] as const;
  type Late = (typeof LATE)[number];
  const SECRET = "github_pat_RECOGNIZABLE_OF_THE_ORG";
  const githubQuestions = (dir: string) =>
    readQuestions(dir).filter((q) => q.blocks === "run: github credential");
  /** Every late step throws `message` (the verification's `verifyRound` included). */
  const fail = (message: string) => {
    thrown.message = message;
    verify.impl = thrown.throws;
  };
  const step = (dir: string, n: Late, git?: () => { token: string } | { error: string }) =>
    (runSteps(dir, { git }).steps[n] as (s: AbortSignal) => Promise<unknown>)(
      new AbortController().signal,
    );
  const fresh = () => {
    const t = makeTmpDir();
    cleanup = t.cleanup;
    writeFileSync(join(t.path, "migration.json"), JSON.stringify({ round: 1 }));
    return t.path;
  };

  it("none at all: none of them starts, and each waits on the one question the other steps park", async () => {
    expect(LATE).toHaveLength(4);
    const throws = thrown.throws;
    try {
      for (const n of LATE) {
        const dir = fresh();
        let ran = false;
        verify.impl = async () => {
          ran = true;
        };
        thrown.throws = async () => {
          ran = true;
          throw new Error("ran");
        };
        await step(dir, n, () => ({ error: "a organização não tem credencial do GitHub" }));
        await step(dir, n, () => ({ error: "a organização não tem credencial do GitHub" }));
        expect(ran, n).toBe(false);
        // No try on record: nothing for the router to count as a failure.
        expect(
          readEvents(dir).filter((e) => !e.type.startsWith("question-")),
          n,
        ).toEqual([]);
        const qs = githubQuestions(dir);
        expect(qs, n).toHaveLength(1);
        expect(qs[0], n).toMatchObject({ status: "open", kind: "hard-stop", step: n });
        expect(qs[0]?.question, n).toContain("não tem credencial do GitHub");
        cleanup();
      }
    } finally {
      thrown.throws = throws;
    }
  });

  it("refused in the middle: the try is recorded as it was, and the question is asked once", async () => {
    for (const n of LATE) {
      const dir = fresh();
      fail("gh: Bad credentials (HTTP 401)");
      await step(dir, n, () => ({ token: SECRET }));
      await step(dir, n, () => ({ token: SECRET }));
      const qs = githubQuestions(dir);
      expect(qs, n).toHaveLength(1);
      expect(qs[0]?.question, n).toContain("Bad credentials");
      const written = readFileSync(join(dir, "events.jsonl"), "utf8") + JSON.stringify(qs);
      expect(written, n).not.toContain(SECRET);
      cleanup();
    }
  });

  // The false-positive fixture: a failure on the way to GitHub that is not about the credential.
  it.each([
    "fatal: unable to access 'https://github.com/acme/shop.git/': Could not resolve host: github.com",
    "fatal: couldn't find remote ref refs/heads/parity/perf",
    "CONFLICT (content): Merge conflict in src/sections/Header.tsx",
    "gh: Not Found (HTTP 404)",
  ])("%s: the failure it is, and nothing asked about the credential", async (message) => {
    for (const n of LATE) {
      const dir = fresh();
      fail(message);
      await step(dir, n, () => ({ token: SECRET }));
      expect(readQuestions(dir), n).toEqual([]);
      expect(JSON.stringify(readEvents(dir)), n).toContain(message.slice(0, 30));
      cleanup();
    }
  });

  it("sign-in off: a refusal is a failure as before, and nothing is asked", async () => {
    for (const n of LATE) {
      const dir = fresh();
      fail("gh: Bad credentials (HTTP 401)");
      await step(dir, n);
      expect(readQuestions(dir), n).toEqual([]);
      cleanup();
    }
  });
});

describe("the preflight before a write, without a usable GitHub credential", () => {
  it("parks the steps' one question, naming what it guards, instead of a preflight question of its own", async () => {
    const t = makeTmpDir();
    cleanup = t.cleanup;
    const { preflight } = runSteps(t.path, {
      git: () => ({ error: "a organização não tem credencial do GitHub" }),
    });
    const signal = new AbortController().signal;
    expect(await preflight(signal, "template")).toContain("não tem credencial");
    expect(await preflight(signal, "page /b")).toContain("não tem credencial");
    const qs = readQuestions(t.path);
    expect(qs).toHaveLength(1);
    expect(qs[0]).toMatchObject({ blocks: "run: github credential", status: "open" });
    expect(qs[0]?.question).toContain("so template cannot reach");
    // A step of the run's table ends waiting on it, as when the step itself finds no credential.
    expect(readEvents(t.path).filter((e) => e.type === "template-end")).toMatchObject([
      { status: "waiting", question: qs[0]?.id },
    ]);
  });

  it("a refusal that is not about the credential is its own, signed in or not, and asks nothing here", async () => {
    const t = makeTmpDir();
    cleanup = t.cleanup;
    // No migration.json: the preflight refuses for a reason that has nothing to do with GitHub.
    for (const git of [undefined, () => ({ token: "github_pat_RECOGNIZABLE_OF_THE_ORG" })]) {
      const { preflight } = runSteps(t.path, { git });
      expect(await preflight(new AbortController().signal, "template")).toContain("cannot read");
    }
    expect(readQuestions(t.path)).toEqual([]);
  });
});
