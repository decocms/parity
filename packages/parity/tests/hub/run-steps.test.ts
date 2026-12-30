import { afterEach, describe, expect, it, vi } from "vitest";
import { readEvents } from "../../src/hub/data.ts";
import { runSteps } from "../../src/hub/run-steps.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const porting = vi.hoisted(() => ({ impl: async (): Promise<unknown> => ({}) }));
vi.mock("../../src/hub/porting.ts", async (real) => ({
  ...(await real<typeof import("../../src/hub/porting.ts")>()),
  runPortingIn: () => porting.impl(),
}));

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
