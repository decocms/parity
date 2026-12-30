import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readEvents } from "../../src/hub/data.ts";
import { runSteps } from "../../src/hub/run-steps.ts";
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
