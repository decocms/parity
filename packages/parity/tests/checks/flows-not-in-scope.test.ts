import { describe, expect, it } from "vitest";
import { getCheckByName } from "../../src/checks/index.ts";
import { MODULES } from "../../src/checks/modules.ts";
import { makeContext } from "../helpers/make-context.ts";
import { makePageCapture } from "../helpers/make-page-capture.ts";

/**
 * `parity run --flows none` captures no flow. The checks that read a flow must say `skipped`
 * ("not in scope"), never `pass`: a green purchase-journey line over a journey that never ran is
 * the empty result rendered as a pass.
 */
describe("a run with no flow captured", () => {
  const e2eChecks = MODULES.e2e.checks;

  it("has a module of e2e checks to judge (floor: the loop below is not vacuous)", () => {
    expect(e2eChecks.length).toBeGreaterThanOrEqual(10);
  });

  it.each(e2eChecks)(
    "%s is skipped, not passed, even with pages captured on both sides",
    async (name) => {
      const check = getCheckByName(name);
      expect(check, `${name} is registered`).toBeDefined();
      const ctx = makeContext({
        prodPages: [makePageCapture({ side: "prod" })],
        candPages: [makePageCapture({ side: "cand" })],
        prodFlows: [],
        candFlows: [],
      });
      const r = await check!(ctx);
      expect(r.status).toBe("skipped");
      expect(r.issues).toEqual([]);
    },
  );
});
