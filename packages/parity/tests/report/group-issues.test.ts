import { describe, expect, it } from "vitest";
import { groupIssues, normalizeSummary, rankTopIssues } from "../../src/report/group-issues.ts";
import { makeIssue } from "../helpers/make-run.ts";

describe("normalizeSummary", () => {
  it("strips paths, viewports and numbers so page variants collide", () => {
    const a = normalizeSummary("Status divergente em /granado/aniversario::mobile: prod=200");
    const b = normalizeSummary("Status divergente em /outra/pagina::desktop: prod=404");
    expect(a).toBe(b);
  });

  it("keeps genuinely different messages apart", () => {
    expect(normalizeSummary("title ausente no cand")).not.toBe(
      normalizeSummary("canonical divergente no cand"),
    );
  });
});

describe("groupIssues", () => {
  it("collapses the same root cause across 10 pages into one group", () => {
    const issues = Array.from({ length: 10 }, (_, i) =>
      makeIssue({
        id: `meta-seo:/page-${i}::mobile`,
        check: "meta-seo",
        severity: "high",
        page: `/page-${i}::mobile`,
        summary: `description ausente em /page-${i}::mobile`,
      }),
    );
    const groups = groupIssues(issues);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.count).toBe(10);
    expect(groups[0]?.pages).toHaveLength(10);
  });

  it("never merges issues from different checks", () => {
    const groups = groupIssues([
      makeIssue({ id: "a", check: "meta-seo", summary: "campo ausente em /x" }),
      makeIssue({ id: "b", check: "image-health", summary: "campo ausente em /x" }),
    ]);
    expect(groups).toHaveLength(2);
  });

  it("never merges different severities of the same message", () => {
    const groups = groupIssues([
      makeIssue({ id: "a", severity: "high", summary: "diff em /x" }),
      makeIssue({ id: "b", severity: "medium", summary: "diff em /y" }),
    ]);
    expect(groups).toHaveLength(2);
  });

  it("sorts by severity rank, then by group size", () => {
    const groups = groupIssues([
      makeIssue({ id: "l1", severity: "low", summary: "low issue" }),
      makeIssue({ id: "c1", severity: "critical", summary: "critical issue" }),
      makeIssue({ id: "m1", severity: "medium", summary: "med A em /a" }),
      makeIssue({ id: "m2", severity: "medium", summary: "med A em /b", page: "/b" }),
      makeIssue({ id: "m3", severity: "medium", summary: "med B única" }),
    ]);
    expect(groups[0]?.severity).toBe("critical");
    expect(groups[1]?.severity).toBe("medium");
    expect(groups[1]?.count).toBe(2);
    expect(groups[groups.length - 1]?.severity).toBe("low");
  });
});

describe("rankTopIssues", () => {
  // The fallback this replaced sorted raw issues by severity and cut at 10: one structural diff
  // repeated on every page filled all ten slots and buried everything else.
  const shot = { kind: "screenshot" as const, path: "screenshots/home-mobile-cand.png" };
  const repeated = Array.from({ length: 10 }, (_, i) =>
    makeIssue({
      id: `html-structural-diff:/p-${i}::mobile`,
      check: "html-structural-diff",
      severity: "high",
      page: `/p-${i}::mobile`,
      summary: `h2 count differs on /p-${i}::mobile`,
      evidence: [shot],
    }),
  );
  const critical = makeIssue({
    id: "add-to-cart:/pdp::mobile",
    check: "add-to-cart",
    severity: "critical",
    page: "/pdp::mobile",
    summary: "add to cart failed",
  });
  const narrowHigh = makeIssue({
    id: "meta-seo:/::mobile",
    check: "meta-seo",
    severity: "high",
    page: "/::mobile",
    summary: "canonical differs",
  });
  const low = makeIssue({
    id: "image-alt:/",
    check: "image-alt",
    severity: "low",
    summary: "alt missing",
  });

  it("keeps one representative per root cause, by severity then pages hit", () => {
    const top = rankTopIssues([low, ...repeated, narrowHigh, critical]);
    expect(top.length).toBe(4);
    expect(top.map((i) => i.check)).toEqual([
      "add-to-cart",
      "html-structural-diff", // high on 10 pages outranks high on 1
      "meta-seo",
      "image-alt",
    ]);
  });

  it("returns the original issues — real ids and evidence, not a rewrite", () => {
    const top = rankTopIssues(repeated);
    expect(top.length).toBe(1);
    expect(top[0]?.id).toBe("html-structural-diff:/p-0::mobile");
    expect(top[0]?.evidence).toEqual([shot]);
  });

  it("caps at the limit", () => {
    const many = Array.from({ length: 15 }, (_, i) =>
      makeIssue({ id: `c${i}`, check: `check-${i}`, summary: "x" }),
    );
    expect(rankTopIssues(many).length).toBe(10);
  });
});

describe("groupIssues: rootCause", () => {
  const mk = (
    check: string,
    severity: "high" | "low",
    id: string,
    summary: string,
    rootCause?: string,
  ) => ({ id, check, severity, category: "functional", summary, rootCause }) as never;

  it("folds two checks that name one defect into one group, ranked by the worst, neither suppressed", () => {
    const g = groupIssues([
      mk("plp-sorting", "low", "a", "same order for every option", "plp-sort-no-reorder:/x"),
      mk("plp-controls", "high", "b", "sort does not reorder", "plp-sort-no-reorder:/x"),
      mk("plp-controls", "high", "c", "sort does not reorder", "plp-sort-no-reorder:/other"),
    ]);
    expect(g).toHaveLength(2);
    const folded = g.find((x) => x.count === 2)!;
    expect(folded.severity).toBe("high");
    expect(folded.sample.id).toBe("b");
  });

  it("leaves issues without a rootCause on the old key", () => {
    expect(groupIssues([mk("c", "low", "1", "x"), mk("d", "low", "2", "x")])).toHaveLength(2);
  });
});
