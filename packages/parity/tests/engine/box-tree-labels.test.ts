import { describe, expect, it } from "vitest";
import { isGeneratedId } from "../../src/engine/box-tree.ts";

/**
 * The only non-deterministic thing in the box tree. Two consecutive reads of
 * the same build of the same page produced `only in cand (_r_2_)` and
 * `only in cand (_r_a_)` — the only two rows out of 715 that differed.
 * Everything that diffs one run against another inherits that as permanent
 * noise, and it scales with how many generated ids the page has.
 */
describe("isGeneratedId", () => {
  it("recognises React 19's underscore form", () => {
    for (const id of ["_r_2_", "_r_a_", "_R_1a_", "_r_2_H1_"]) {
      expect(isGeneratedId(id), id).toBe(true);
    }
  });

  it("recognises React 18's colon form", () => {
    for (const id of [":r0:", ":R2m:", ":r:"]) {
      expect(isGeneratedId(id), id).toBe(true);
    }
  });

  // An id a person typed is the strongest label on the page, so the pattern has
  // to stay narrow: rejecting `_root_` or `r2` would throw away real identity.
  it("leaves an authored id alone", () => {
    for (const id of ["overlay", "shop-header", "navigationContainer", "_root_", "r2", "region-1"]) {
      expect(isGeneratedId(id), id).toBe(false);
    }
  });
});
