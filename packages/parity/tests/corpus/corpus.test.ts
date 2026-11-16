import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { checkCase } from "./check-case.ts";
import { discoverCases } from "./discover.ts";

/**
 * Regression suite over real recordings kept in a separate private repository (they hold full
 * page HTML of real sites): $PARITY_CORPUS_DIR/cases/<name>/{context.json,fetch.json,files/,expected.json}.
 * See docs/reports.md. Unset, the suite is visibly skipped — never a green file with no tests.
 */
const root = process.env.PARITY_CORPUS_DIR;

if (!root) {
  describe.skip("corpus suite SKIPPED: PARITY_CORPUS_DIR was not provided", () => {
    it("replays every case against its expected.json", () => {});
  });
} else {
  const { cases, errors } = discoverCases(resolve(root));
  describe("corpus", () => {
    // Its own test: `it.each([])` over zero cases generates nothing, which renders as green.
    it("holds at least one reviewed case", () => {
      expect(errors).toEqual([]);
      expect(cases.length).toBeGreaterThan(0);
    });
    it.each(cases.map((c) => [c.name, c] as const))(
      "%s replays to its expected.json",
      async (_n, c) => checkCase(c),
      120_000,
    );
  });
}
