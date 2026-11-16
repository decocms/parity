import { describe, expect, it } from "vitest";
import { notComparedText } from "../../src/report/visual-split.ts";
import type { VisualDiffPage } from "../../src/types/schema.ts";

const r = (
  verdict: VisualDiffPage["verdict"],
  notComparedKind?: VisualDiffPage["notComparedKind"],
) => ({ verdict, notComparedKind }) as VisualDiffPage;

describe("notComparedText", () => {
  it("splits not-compared pages by reason; pre-split reports count as other", () => {
    const results = [
      r("pass"),
      r("diffs"),
      r("failed", "height-differs"),
      r("failed", "height-differs"),
      r("failed", "not-captured"),
      r("failed"),
    ];
    expect(notComparedText({ results, pagesFailed: 4 })).toBe(
      "4 not compared (height differs: 2, not captured: 1, other: 1)",
    );
  });

  it("is empty when every page was compared", () => {
    expect(notComparedText({ results: [r("pass"), r("diffs")], pagesFailed: 0 })).toBe("");
  });
});
