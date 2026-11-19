import { describe, expect, it } from "vitest";
import {
  applyAcceptedFindings,
  matchExpectedDivergence,
  partitionExpectedSections,
  planDecisionRules,
} from "../../src/diff/expected-divergence.ts";
import type { CheckResult, ExpectedDivergence, Issue } from "../../src/types/schema.ts";

const SHELF: ExpectedDivergence = {
  match: "ProductShelf",
  note: "better shelf, brought over from the other storefront",
};

describe("matchExpectedDivergence", () => {
  it("returns null when nothing is configured", () => {
    expect(matchExpectedDivergence(["ProductShelf"], [])).toBeNull();
  });

  it("matches a section name case-insensitively", () => {
    expect(matchExpectedDivergence(["productshelf"], [SHELF])?.note).toContain("better shelf");
  });

  it("matches inside LLM prose, so one rule covers one decision", () => {
    expect(
      matchExpectedDivergence(
        ["the ProductShelf uses a different card layout in cand", "main"],
        [SHELF],
      ),
    ).toBe(SHELF);
  });

  it("does not match an unrelated finding", () => {
    expect(matchExpectedDivergence(["footer newsletter is missing", "footer"], [SHELF])).toBeNull();
  });

  it("ignores undefined haystacks instead of throwing", () => {
    expect(matchExpectedDivergence([undefined, undefined], [SHELF])).toBeNull();
  });

  it("never lets an empty `match` swallow every finding", () => {
    const sloppy: ExpectedDivergence[] = [{ match: "   ", note: "oops" }];
    expect(matchExpectedDivergence(["anything at all"], sloppy)).toBeNull();
  });

  it("returns the first matching entry when several could apply", () => {
    const first: ExpectedDivergence = { match: "shelf", note: "first" };
    const second: ExpectedDivergence = { match: "productshelf", note: "second" };
    expect(matchExpectedDivergence(["ProductShelf"], [first, second])?.note).toBe("first");
  });
});

describe("partitionExpectedSections", () => {
  it("splits decided sections from the ones still worth reporting", () => {
    const out = partitionExpectedSections(["ProductShelf", "Newsletter", "Footer"], [SHELF]);
    expect(out.reportable).toEqual(["Newsletter", "Footer"]);
    expect(out.accepted).toEqual([
      { section: "ProductShelf", note: "better shelf, brought over from the other storefront" },
    ]);
  });

  it("reports everything when nothing is configured", () => {
    const out = partitionExpectedSections(["A", "B"], []);
    expect(out.reportable).toEqual(["A", "B"]);
    expect(out.accepted).toEqual([]);
  });
});

describe("plan decisions (#541)", () => {
  const issue = (summary: string, severity: Issue["severity"] = "high"): Issue => ({
    id: summary,
    severity,
    category: "seo",
    check: "meta-seo-parity",
    summary,
  });
  const run = (issues: Issue[], rows: { name: string; status: string; note?: string }[]) => {
    const checks = [
      { name: "meta-seo-parity", status: "fail", severity: "high", durationMs: 0, summary: "", issues },
    ] as CheckResult[];
    const rules = planDecisionRules({
      components: rows.map((r) => ({
        ...r,
        reference: r.note ? { url: "", selector: null, note: r.note } : null,
      })),
    } as never);
    return { acceptance: applyAcceptedFindings(checks, [], rules), issues, rules };
  };

  it("accepts a finding naming a decided component, keeping it in the report with the note", () => {
    const { acceptance, issues } = run(
      [issue("Header menu differs"), issue("Footer links differ")],
      [{ name: "Header", status: "upgrade", note: "better mega menu" }],
    );
    expect(acceptance.accepted).toBe(1);
    expect(issues[0]?.accepted?.note).toBe("plan upgrade: better mega menu");
    expect(issues[1]?.accepted).toBeUndefined();
  });

  it("never accepts without a decision: pending/partial/done rows yield no rule", () => {
    const { acceptance, rules } = run(
      [issue("Header menu differs")],
      [
        { name: "Header", status: "pending" },
        { name: "Header", status: "partial" },
        { name: "Header", status: "done" },
      ],
    );
    expect(rules).toEqual([]);
    expect(acceptance.accepted).toBe(0);
  });

  it("does not accept on a substring of another word, or a critical finding", () => {
    const { acceptance } = run(
      [issue("Subheader spacing differs"), issue("Header is missing", "critical")],
      [{ name: "Header", status: "as-is", note: "tolerated" }],
    );
    expect(acceptance.accepted).toBe(0);
  });

  it("a decided component with no findings is not reported as a stale acceptance", () => {
    const { acceptance } = run([issue("Footer links differ")], [{ name: "Header", status: "skipped" }]);
    expect(acceptance.stale).toEqual([]);
  });
});
