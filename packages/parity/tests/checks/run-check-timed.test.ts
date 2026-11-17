import { describe, expect, it } from "vitest";
import { type Check, runCheckTimed } from "../../src/checks/index.ts";
import { makeContext } from "../helpers/make-context.ts";

const result = (name: string, durationMs = 0) => ({
  name,
  status: "pass" as const,
  severity: "low" as const,
  durationMs,
  summary: "",
  issues: [],
});

describe("runCheckTimed: a check is charged for its own work, not its siblings'", () => {
  it("a trivial synchronous check started before a blocking one is not billed for the block", async () => {
    const quick: Check = () => result("quick");
    const blocker: Check = () => {
      const end = performance.now() + 60;
      while (performance.now() < end) {
        /* block the event loop, as a heavy synchronous check does */
      }
      return result("blocker");
    };
    const ctx = makeContext();
    // The way runAllChecks starts them: all in one tick, results awaited afterwards.
    const [q, b] = await Promise.all([runCheckTimed(quick, ctx), runCheckTimed(blocker, ctx)]);
    expect(q.syncMs).toBeLessThan(20);
    expect(q.durationMs).toBeLessThan(20);
    expect(b.syncMs).toBeGreaterThanOrEqual(55);
    expect(b.durationMs).toBeGreaterThanOrEqual(55);
  });

  it("keeps a duration the check reported itself", async () => {
    const reported: Check = () => result("reported", 1234);
    const r = await runCheckTimed(reported, makeContext());
    expect(r.durationMs).toBe(1234);
    expect(typeof r.syncMs).toBe("number");
  });
});
