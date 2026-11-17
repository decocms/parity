import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { acceptAdd, acceptRemove } from "../../src/commands/accept.ts";
import { evaluateFailOnGate } from "../../src/commands/run.ts";
import { applyAcceptedFindings, withoutAccepted } from "../../src/diff/expected-divergence.ts";
import { computeVerdict } from "../../src/engine/verdict.ts";
import { type CheckResult, ExpectedDivergence, type Issue } from "../../src/types/schema.ts";
import { makeIssue } from "../helpers/make-run.ts";

function check(name: string, issues: Issue[], status: CheckResult["status"] = "warn"): CheckResult {
  return { name, status, severity: "high", durationMs: 1, summary: name, issues };
}

/** Third-party tracker origins on two pages, plus one real SEO gap. */
function fixture(): CheckResult[] {
  return [
    check("third-party-scripts-parity", [
      makeIssue({
        id: "tp:a",
        check: "third-party-scripts-parity",
        severity: "high",
        page: "/::desktop",
        summary: "origin hotjar.com only in prod",
      }),
      makeIssue({
        id: "tp:b",
        check: "third-party-scripts-parity",
        severity: "high",
        page: "/p::desktop",
        summary: "origin hotjar.com only in prod",
      }),
    ]),
    check("meta-seo-parity", [
      makeIssue({
        id: "seo:a",
        check: "meta-seo-parity",
        severity: "medium",
        page: "/::desktop",
        summary: "title differs",
      }),
    ]),
  ];
}

describe("applyAcceptedFindings (#481)", () => {
  it("headline score leaves accepted findings out; raw keeps them", () => {
    const checks = fixture();
    const raw = computeVerdict(
      checks,
      checks.flatMap((c) => c.issues),
      { pagesAnalyzed: 2 },
    );

    const { accepted, stale } = applyAcceptedFindings(checks, [
      { check: "network", match: "hotjar", note: "tracker dropped on purpose" },
    ]);
    const remaining = withoutAccepted(checks);
    const headline = computeVerdict(
      remaining,
      remaining.flatMap((c) => c.issues),
      { pagesAnalyzed: 2 },
    );

    expect(accepted).toBe(2);
    expect(stale).toEqual([]);
    expect(headline.score).toBeGreaterThan(raw.score);
    expect(headline.high).toBe(0);
    // The real gap is still counted — accepting trackers did not hide the SEO finding.
    expect(headline.medium).toBe(1);
    // Accepted findings stay in the report, tagged with the user's reason.
    expect(checks[0]!.issues.every((i) => i.accepted?.note === "tracker dropped on purpose")).toBe(
      true,
    );
    // A check whose every finding was accepted stops failing the headline.
    expect(remaining[0]!.status).toBe("pass");
  });

  it("does not change the score when nothing is accepted", () => {
    const checks = fixture();
    const before = computeVerdict(
      checks,
      checks.flatMap((c) => c.issues),
      { pagesAnalyzed: 2 },
    );
    expect(applyAcceptedFindings(checks, []).accepted).toBe(0);
    const after = withoutAccepted(checks);
    expect(
      computeVerdict(
        after,
        after.flatMap((c) => c.issues),
        { pagesAnalyzed: 2 },
      ).score,
    ).toBe(before.score);
  });

  it("a fail left resting only on inconclusive findings stops capping the headline", () => {
    const tp = (id: string, extra: Partial<Issue> = {}) =>
      makeIssue({
        id,
        check: "third-party-scripts-parity",
        severity: "high",
        page: "/::desktop",
        summary: id,
        ...extra,
      });
    const checks = [
      check(
        "third-party-scripts-parity",
        [tp("real"), tp("info", { severity: "low", inconclusive: true })],
        "fail",
      ),
    ];
    applyAcceptedFindings(checks, [{ id: "real", note: "decided" }]);
    const [after] = withoutAccepted(checks);
    // Not "pass": the check still could not judge something, and that stays visible.
    expect(after!.status).toBe("warn");
    expect(after!.issues.map((i) => i.id)).toEqual(["info"]);
    expect(computeVerdict([after!], after!.issues, { pagesAnalyzed: 1 }).status).not.toBe("fail");
  });

  it("false positive: a live finding next to inconclusive ones keeps the check failing", () => {
    const tp = (id: string, extra: Partial<Issue> = {}) =>
      makeIssue({
        id,
        check: "third-party-scripts-parity",
        severity: "high",
        page: "/::desktop",
        summary: id,
        ...extra,
      });
    const checks = [
      check(
        "third-party-scripts-parity",
        [tp("decided"), tp("open"), tp("info", { severity: "low", inconclusive: true })],
        "fail",
      ),
    ];
    applyAcceptedFindings(checks, [{ id: "decided", note: "decided" }]);
    expect(withoutAccepted(checks)[0]!.status).toBe("fail");
  });

  it("false positive: a page-scoped acceptance does not hide the same check on another page", () => {
    const checks = fixture();
    const { accepted } = applyAcceptedFindings(checks, [
      { check: "third-party-scripts-parity", page: "/::desktop", note: "home only" },
    ]);
    expect(accepted).toBe(1);
    expect(checks[0]!.issues.find((i) => i.page === "/p::desktop")?.accepted).toBeUndefined();
  });

  it("an unscoped (visual-only) rule is not applied to other checks", () => {
    const checks = fixture();
    expect(applyAcceptedFindings(checks, [{ match: "hotjar", note: "visual rule" }]).accepted).toBe(
      0,
    );
  });

  it("reports an acceptance that matched nothing as stale — but only when its scope ran", () => {
    const rule = { check: "meta-seo-parity", match: "canonical", note: "gone now" };
    expect(applyAcceptedFindings(fixture(), [rule]).stale).toEqual([rule]);
    // Under `--only network` the seo check never ran: not evidence the difference is gone.
    const networkOnly = [fixture()[0]!];
    expect(applyAcceptedFindings(networkOnly, [rule]).stale).toEqual([]);
    // A typo'd scope can never match, so it is stale every run instead of silently inert.
    const typo = { check: "meta-seo-parit", note: "typo" };
    expect(applyAcceptedFindings(fixture(), [typo]).stale).toEqual([typo]);
  });

  it("a NEW critical under a check-wide acceptance stays counted and trips --fail-on", () => {
    const checks = fixture();
    const critical = makeIssue({
      id: "tp:crit",
      check: "third-party-scripts-parity",
      severity: "critical",
      page: "/::desktop",
      summary: "checkout script missing in cand",
    });
    checks[0]!.issues.push(critical);
    const { accepted, bySeverity } = applyAcceptedFindings(checks, [
      { check: "network", note: "trackers dropped" },
    ]);
    expect(accepted).toBe(2);
    expect(bySeverity).toEqual({ critical: 0, high: 2, medium: 0, low: 0 });
    expect(critical.accepted).toBeUndefined();

    const remaining = withoutAccepted(checks);
    const remainingIssues = remaining.flatMap((c) => c.issues);
    const headline = computeVerdict(remaining, remainingIssues, { pagesAnalyzed: 2 });
    expect(headline.critical).toBe(1);
    expect(headline.status).toBe("fail");
    expect(evaluateFailOnGate(remainingIssues, ["critical"], headline.status).exitCode).toBe(1);
  });

  it("the same critical accepted by explicit id is excluded", () => {
    const checks = fixture();
    checks[0]!.issues.push(
      makeIssue({ id: "tp:crit", check: "third-party-scripts-parity", severity: "critical" }),
    );
    const { bySeverity } = applyAcceptedFindings(checks, [
      { check: "network", note: "trackers dropped" },
      { id: "tp:crit", note: "decided with the user: this script is not ported" },
    ]);
    expect(bySeverity.critical).toBe(1);
    const remaining = withoutAccepted(checks);
    const remainingIssues = remaining.flatMap((c) => c.issues);
    expect(computeVerdict(remaining, remainingIssues, { pagesAnalyzed: 2 }).critical).toBe(0);
    expect(evaluateFailOnGate(remainingIssues, ["critical"]).exitCode).toBe(0);
  });

  it("rejects an entry with no scope at all", () => {
    expect(ExpectedDivergence.safeParse({ note: "no scope" }).success).toBe(false);
  });
});

describe("parity accept", () => {
  it("records a scoped entry next to the user's existing keys, and removes it by index", () => {
    const dir = mkdtempSync(join(tmpdir(), "parity-accept-"));
    writeFileSync(join(dir, ".parityignore"), JSON.stringify({ ignoreMetaKeys: ["og:image"] }));
    expect(acceptAdd({ check: "network", match: "hotjar", note: "tracker dropped" }, dir)).toBe(0);
    const written = JSON.parse(readFileSync(join(dir, ".parityignore"), "utf8"));
    expect(written.ignoreMetaKeys).toEqual(["og:image"]);
    expect(written.expectedDivergences).toEqual([
      { check: "network", match: "hotjar", note: "tracker dropped" },
    ]);

    expect(acceptRemove(0, dir)).toBe(0);
    expect(
      JSON.parse(readFileSync(join(dir, ".parityignore"), "utf8")).expectedDivergences,
    ).toEqual([]);
  });

  it("refuses an acceptance without a note or with an unknown check", () => {
    const dir = mkdtempSync(join(tmpdir(), "parity-accept-"));
    expect(acceptAdd({ check: "network", note: "  " }, dir)).toBe(2);
    expect(acceptAdd({ check: "not-a-check", note: "x" }, dir)).toBe(2);
    expect(acceptAdd({ note: "x" }, dir)).toBe(2);
  });
});
