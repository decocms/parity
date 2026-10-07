import { describe, expect, it } from "vitest";
import { planExtractComponents } from "../../src/commands/extract.ts";
import type { DetectedComponent } from "../../src/types/extract.ts";

/**
 * Regression for issue #414: `extract` treated every `<li>` inside a
 * carousel as its own component (55 vs `migrate`'s 10 on the same page)
 * because it never ran the `planComponentDedup` collapse `migrate` uses.
 * `planExtractComponents` is the glue extract's capture loop calls —
 * unit-tested here since the real detector needs a live `Page`.
 */
describe("planExtractComponents", () => {
  it("collapses a carousel's near-identical <li> siblings into one component with repeated: N", () => {
    const detected: DetectedComponent[] = [
      { role: "carousel", selector: "#c > ul > li:nth-of-type(1)", boundingBox: null },
      { role: "carousel", selector: "#c > ul > li:nth-of-type(2)", boundingBox: null },
      { role: "carousel", selector: "#c > ul > li:nth-of-type(3)", boundingBox: null },
      { role: "header", selector: "header", boundingBox: null },
    ];
    const signatures = ["LI|card|2", "LI|card|2", "LI|card|2", "HEADER||3"];

    const plan = planExtractComponents(detected, signatures);

    expect(plan).toHaveLength(2);
    expect(plan[0]).toEqual({ component: detected[0], repeated: 3 });
    expect(plan[1]).toEqual({ component: detected[3], repeated: 1 });
  });

  it("does not collapse components with different signatures under the same role", () => {
    const detected: DetectedComponent[] = [
      { role: "carousel", selector: "#a", boundingBox: null },
      { role: "carousel", selector: "#b", boundingBox: null },
    ];
    const plan = planExtractComponents(detected, ["DIV|hero|1", "DIV|shelf|4"]);
    expect(plan).toHaveLength(2);
  });
});
