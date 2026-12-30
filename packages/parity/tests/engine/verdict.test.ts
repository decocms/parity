import { describe, expect, it } from "vitest";
import { runCheckTimed } from "../../src/checks/index.ts";
import {
  FAIL_SCORE_CAP,
  SCORE_VERSION,
  capTriggers,
  computeCompositeVerdict,
  computeModuleVerdicts,
  computeScore,
  computeVerdict,
  derivePagesAnalyzed,
  explainCompositeScore,
} from "../../src/engine/verdict.ts";
import { scoreChecks } from "../../src/engine/score-run.ts";
import type { CheckResult, Issue } from "../../src/types/schema.ts";
import { makeContext } from "../helpers/make-context.ts";
import { makeIssue } from "../helpers/make-run.ts";

function makeCheck(over: Partial<CheckResult> = {}): CheckResult {
  return {
    name: "demo-check",
    status: "pass",
    severity: "medium",
    durationMs: 10,
    summary: "demo",
    issues: [],
    ...over,
  };
}

/**
 * Issue mix shaped like the real store-e migration run #1 (122 issues:
 * 18 critical / 50 high / 40 medium / 14 low) spread over 20 page-keys —
 * the workload where the old linear formula sat at score 0 for 15 runs.
 */
function largeMigrationFixture(): { issues: Issue[]; pages: number } {
  const pages = Array.from({ length: 20 }, (_, i) => `/page-${i}::mobile`);
  const issues: Issue[] = [];
  const push = (severity: Issue["severity"], count: number) => {
    for (let i = 0; i < count; i++) {
      issues.push(
        makeIssue({
          id: `${severity}-${i}`,
          severity,
          page: pages[issues.length % pages.length],
        }),
      );
    }
  };
  push("critical", 18);
  push("high", 50);
  push("medium", 40);
  push("low", 14);
  return { issues, pages: pages.length };
}

/** Deterministic shuffle (LCG) — random-ish removal order without flakiness. */
function shuffled<T>(items: T[], seed = 42): T[] {
  const arr = [...items];
  let s = seed;
  for (let i = arr.length - 1; i > 0; i--) {
    s = (s * 1664525 + 1013904223) % 4294967296;
    const j = s % (i + 1);
    [arr[i], arr[j]] = [arr[j]!, arr[i]!];
  }
  return arr;
}

describe("computeScore", () => {
  it("clean run scores 100", () => {
    expect(computeScore([], { pagesAnalyzed: 20 }).score).toBe(100);
  });

  it("score is non-decreasing as issues are fixed one at a time (monotonicity)", () => {
    const { issues, pages } = largeMigrationFixture();
    let remaining = shuffled(issues);
    let prev = computeScore(remaining, { pagesAnalyzed: pages }).score;
    while (remaining.length > 0) {
      remaining = remaining.slice(1);
      const next = computeScore(remaining, { pagesAnalyzed: pages }).score;
      expect(next).toBeGreaterThanOrEqual(prev);
      prev = next;
    }
    expect(prev).toBe(100);
  });

  it("real-world scale: mid-migration runs land in a useful mid-range, not 0", () => {
    // store-e run #1 (122 issues, 18 crit) — old formula: 0
    const start = largeMigrationFixture();
    const startScore = computeScore(start.issues, { pagesAnalyzed: start.pages }).score;
    expect(startScore).toBeGreaterThanOrEqual(10);
    expect(startScore).toBeLessThanOrEqual(35);

    // store-e run #15 (~40 issues, 0 crit: 15H/18M/7L) — old formula: 0
    const later: Issue[] = [];
    for (let i = 0; i < 15; i++)
      later.push(makeIssue({ id: `h${i}`, severity: "high", page: `/p${i % 20}::mobile` }));
    for (let i = 0; i < 18; i++)
      later.push(makeIssue({ id: `m${i}`, severity: "medium", page: `/p${i % 20}::mobile` }));
    for (let i = 0; i < 7; i++)
      later.push(makeIssue({ id: `l${i}`, severity: "low", page: `/p${i % 20}::mobile` }));
    const laterScore = computeScore(later, { pagesAnalyzed: 20 }).score;
    expect(laterScore).toBeGreaterThanOrEqual(60);
    expect(laterScore).toBeLessThanOrEqual(90);

    // The migration progress must be VISIBLE: ≥30 points of movement.
    expect(laterScore - startScore).toBeGreaterThanOrEqual(30);
  });

  it("is sample-size invariant: same per-page issue density → same score", () => {
    const mkDensity = (pages: number): Issue[] => {
      const issues: Issue[] = [];
      for (let p = 0; p < pages; p++) {
        issues.push(makeIssue({ id: `h-${p}`, severity: "high", page: `/p${p}::mobile` }));
        issues.push(makeIssue({ id: `m-${p}`, severity: "medium", page: `/p${p}::mobile` }));
      }
      return issues;
    };
    const at10 = computeScore(mkDensity(10), { pagesAnalyzed: 10 }).score;
    const at30 = computeScore(mkDensity(30), { pagesAnalyzed: 30 }).score;
    expect(at10).toBe(at30);
  });

  it("computeScore is the pure density formula — the fail cap lives in computeVerdict", () => {
    const one = [makeIssue({ severity: "critical", page: "/p1::mobile" })];
    const { score } = computeScore(one, { pagesAnalyzed: 20 });
    expect(score).toBeGreaterThan(FAIL_SCORE_CAP);
  });

  it("pageless (site-level) issues still lower the score", () => {
    const site = [
      makeIssue({ id: "s1", severity: "high", page: undefined }),
      makeIssue({ id: "s2", severity: "high", page: undefined }),
    ];
    const { score } = computeScore(site, { pagesAnalyzed: 1 });
    expect(score).toBeLessThan(100);
  });

  it("inconclusive issues contribute nothing to the penalty", () => {
    const issues = [
      makeIssue({ severity: "critical", inconclusive: true, page: "/p1::mobile" }),
      makeIssue({ id: "i2", severity: "high", inconclusive: true }),
    ];
    expect(computeScore(issues, { pagesAnalyzed: 5 }).score).toBe(100);
  });
});

describe("derivePagesAnalyzed", () => {
  it("prefers the max data.pairs recorded by checks", () => {
    const checks = [
      makeCheck({ data: { pairs: 4 } }),
      makeCheck({ name: "b", data: { pairs: 12 } }),
      makeCheck({ name: "c" }),
    ];
    expect(derivePagesAnalyzed(checks, [])).toBe(12);
  });

  it("falls back to distinct issue.page values", () => {
    const issues = [
      makeIssue({ id: "1", page: "/a::mobile" }),
      makeIssue({ id: "2", page: "/a::mobile" }),
      makeIssue({ id: "3", page: "/b::mobile" }),
    ];
    expect(derivePagesAnalyzed([], issues)).toBe(2);
  });

  it("returns 1 when nothing is known", () => {
    expect(derivePagesAnalyzed([], [])).toBe(1);
  });
});

/**
 * #350: a run that died in the launch phase reported `score: 100, status: pass, checksRun: 0`.
 * Zero checks is no evidence, not a clean bill of health.
 */
describe("computeVerdict — a run that measured nothing", () => {
  it("zero checks is inconclusive, never pass", () => {
    const v = computeVerdict([], []);
    expect(v.status).toBe("inconclusive");
    expect(v.checksRun).toBe(0);
  });

  it("does not report a score for a run with no checks", () => {
    // The old formula returned 100 here: no issues → no penalty → 100·e⁰.
    expect(computeVerdict([], []).score).toBe(0);
  });

  it("one passing check is still a real pass — the guard only fires on nothing at all", () => {
    const v = computeVerdict([makeCheck({ status: "pass" })], []);
    expect(v.status).toBe("pass");
    expect(v.score).toBe(100);
  });
});

describe("computeVerdict", () => {
  it("keeps the status logic: critical or failed check → fail", () => {
    const v = computeVerdict(
      [makeCheck({ status: "fail" })],
      [makeIssue({ severity: "critical", page: "/p::mobile" })],
      { pagesAnalyzed: 10 },
    );
    expect(v.status).toBe("fail");
    expect(v.critical).toBe(1);
  });

  it("any critical issue caps the score at FAIL_SCORE_CAP", () => {
    const v = computeVerdict(
      [makeCheck()],
      [makeIssue({ severity: "critical", page: "/p1::mobile" })],
      { pagesAnalyzed: 20 },
    );
    expect(v.status).toBe("fail");
    expect(v.score).toBe(FAIL_SCORE_CAP);
  });

  // v2 capped every FAIL, and its test passed the issue beside the check instead of on it — so it
  // was really exercising "a check failed with no finding", the case that still caps.
  it("a check failing on its own high findings keeps status FAIL but the score is the formula", () => {
    const issues = [makeIssue({ severity: "high", page: "/p1::mobile" })];
    const v = computeVerdict([makeCheck({ status: "fail", issues })], issues, {
      pagesAnalyzed: 20,
    });
    expect(v.status).toBe("fail");
    expect(v.score).toBe(computeScore(issues, { pagesAnalyzed: 20 }).score);
    expect(v.score).toBeGreaterThan(FAIL_SCORE_CAP);
  });

  it("a check that failed with no finding (it threw) caps the score: zero penalty is not health", () => {
    const v = computeVerdict([makeCheck({ status: "fail", issues: [] })], [], {
      pagesAnalyzed: 20,
    });
    expect(v.status).toBe("fail");
    expect(v.score).toBe(FAIL_SCORE_CAP);
  });

  it("an inconclusive or accepted critical does not cap", () => {
    const issues = [
      makeIssue({ id: "a", severity: "critical", inconclusive: true }),
      makeIssue({ id: "b", severity: "critical", accepted: { note: "decided" } }),
    ];
    expect(capTriggers([makeCheck({ issues })], issues)).toEqual([]);
  });

  it("an empty run stays inconclusive at 0 — the cap change does not touch it", () => {
    const v = computeVerdict([], []);
    expect(v.status).toBe("inconclusive");
    expect(v.score).toBe(0);
  });

  it("warn verdicts are not capped", () => {
    const v = computeVerdict([makeCheck()], [makeIssue({ severity: "high", page: "/p::mobile" })], {
      pagesAnalyzed: 20,
    });
    expect(v.status).toBe("warn");
    expect(v.score).toBeGreaterThan(FAIL_SCORE_CAP);
  });

  it("high issues or warn checks → warn; otherwise pass", () => {
    expect(computeVerdict([makeCheck()], [makeIssue({ severity: "high" })]).status).toBe("warn");
    expect(computeVerdict([makeCheck()], []).status).toBe("pass");
  });

  it("stamps scoreVersion and pagesAnalyzed on the verdict", () => {
    const v = computeVerdict([makeCheck()], [], { pagesAnalyzed: 7 });
    expect(v.scoreVersion).toBe(SCORE_VERSION);
    expect(v.pagesAnalyzed).toBe(7);
  });

  it("counts all severities in the verdict counters (including inconclusive)", () => {
    const v = computeVerdict(
      [makeCheck()],
      [
        makeIssue({ id: "1", severity: "high" }),
        makeIssue({ id: "2", severity: "high", inconclusive: true }),
        makeIssue({ id: "3", severity: "low" }),
      ],
    );
    expect(v.high).toBe(2);
    expect(v.low).toBe(1);
  });
});

describe("computeModuleVerdicts", () => {
  it("a module with no checks present is absent from the result (not zero-scored)", () => {
    const checks = [makeCheck({ name: "cache-coverage" })];
    const verdicts = computeModuleVerdicts(checks, []);
    expect(verdicts.map((v) => v.module)).toEqual(["cache"]);
  });

  it("checks not registered to any module are ignored (no crash, no bogus module)", () => {
    const checks = [makeCheck({ name: "some-unregistered-future-check" })];
    const verdicts = computeModuleVerdicts(checks, []);
    expect(verdicts).toEqual([]);
  });

  it("scopes issues to their owning module via issue.check, independent of other modules' issues", () => {
    const checks = [makeCheck({ name: "cache-coverage" }), makeCheck({ name: "meta-seo-parity" })];
    const issues = [
      makeIssue({ id: "1", check: "cache-coverage", severity: "critical", page: "/p::mobile" }),
      makeIssue({ id: "2", check: "meta-seo-parity", severity: "low", page: "/p::mobile" }),
    ];
    const verdicts = computeModuleVerdicts(checks, issues);
    const cache = verdicts.find((v) => v.module === "cache")!;
    const seo = verdicts.find((v) => v.module === "seo")!;
    expect(cache.critical).toBe(1);
    expect(cache.status).toBe("fail");
    expect(cache.score).toBeLessThanOrEqual(FAIL_SCORE_CAP);
    expect(seo.critical).toBe(0);
    expect(seo.low).toBe(1);
    expect(seo.status).toBe("pass");
    expect(seo.score).toBeGreaterThan(FAIL_SCORE_CAP);
  });

  it("derives pagesAnalyzed per-module from that module's own checks/issues", () => {
    const checks = [
      makeCheck({ name: "cache-coverage", data: { pairs: 5 } }),
      makeCheck({ name: "meta-seo-parity", data: { pairs: 20 } }),
    ];
    const verdicts = computeModuleVerdicts(checks, []);
    expect(verdicts.find((v) => v.module === "cache")!.pagesAnalyzed).toBe(5);
    expect(verdicts.find((v) => v.module === "seo")!.pagesAnalyzed).toBe(20);
  });

  it("a module with all-pass checks and zero issues still appears (empty issue list, not absent)", () => {
    const checks = [makeCheck({ name: "cache-coverage", status: "pass" })];
    const verdicts = computeModuleVerdicts(checks, []);
    expect(verdicts).toHaveLength(1);
    expect(verdicts[0]!.status).toBe("pass");
    expect(verdicts[0]!.score).toBe(100);
  });

  it("result is sorted by module name (deterministic order)", () => {
    const checks = [
      makeCheck({ name: "web-vitals-mobile" }),
      makeCheck({ name: "cache-coverage" }),
    ];
    const verdicts = computeModuleVerdicts(checks, []);
    expect(verdicts.map((v) => v.module)).toEqual(["cache", "vitals"]);
  });
});

describe("computeCompositeVerdict", () => {
  // Same defect as computeVerdict's, in the sibling function: `weightSum > 0 ? … : 100`.
  it("no modules and no checks is inconclusive, not a perfect score", () => {
    const composite = computeCompositeVerdict([], [], []);
    expect(composite.status).toBe("inconclusive");
    expect(composite.score).toBe(0);
  });

  it("single-module case degenerates to that module's own score", () => {
    const checks = [makeCheck({ name: "cache-coverage" })];
    const issues = [
      makeIssue({ id: "1", check: "cache-coverage", severity: "high", page: "/p::mobile" }),
    ];
    const moduleVerdicts = computeModuleVerdicts(checks, issues);
    const composite = computeCompositeVerdict(moduleVerdicts, checks, issues);
    expect(composite.score).toBe(moduleVerdicts[0]!.score);
    expect(composite.modulesRun).toEqual(["cache"]);
  });

  it("weights modules by pagesAnalyzed (a bigger module dominates the composite)", () => {
    const checks = [
      makeCheck({ name: "cache-coverage", data: { pairs: 1 } }), // small, bad score
      makeCheck({ name: "web-vitals-mobile", data: { pairs: 99 } }), // huge, clean
    ];
    const issues = [
      makeIssue({ id: "1", check: "cache-coverage", severity: "high", page: "/p::mobile" }),
    ];
    const moduleVerdicts = computeModuleVerdicts(checks, issues);
    const composite = computeCompositeVerdict(moduleVerdicts, checks, issues);
    // vitals module is clean (score 100) and has 99x the weight of cache's
    // slightly-dinged module — composite should land close to 100, not a
    // plain average of the two (which would be ~90).
    expect(composite.score).toBeGreaterThan(90);
  });

  it("plain average when weights are equal", () => {
    const checks = [
      makeCheck({ name: "cache-coverage", data: { pairs: 10 } }),
      makeCheck({ name: "console-errors-baseline", data: { pairs: 10 } }),
    ];
    const issues = [
      makeIssue({ id: "1", check: "cache-coverage", severity: "high", page: "/p::mobile" }),
    ];
    const moduleVerdicts = computeModuleVerdicts(checks, issues);
    const composite = computeCompositeVerdict(moduleVerdicts, checks, issues);
    const consoleMv = moduleVerdicts.find((v) => v.module === "console")!;
    const cacheMv = moduleVerdicts.find((v) => v.module === "cache")!;
    expect(consoleMv.score).toBe(100);
    expect(composite.score).toBe(Math.round((consoleMv.score + cacheMv.score) / 2));
  });

  it("a check that failed with no finding caps the composite, even if the weighted average would be higher", () => {
    const checks = [
      makeCheck({ name: "cache-coverage", status: "fail", data: { pairs: 1 } }),
      makeCheck({ name: "web-vitals-mobile", data: { pairs: 1 } }),
    ];
    const composite = computeCompositeVerdict(computeModuleVerdicts(checks, []), checks, []);
    expect(composite.status).toBe("fail");
    expect(composite.score).toBe(FAIL_SCORE_CAP);
  });

  /** Shaped like a real run that froze at 79 under v2: FAIL checks carrying only high findings. */
  function highOnlyRun(extra: Issue[] = []) {
    const vitals = Array.from({ length: 5 }, (_, n) =>
      makeIssue({ id: `v${n}`, check: "web-vitals-mobile", severity: "high", page: `/${n}` }),
    );
    const consoleIssues = [
      makeIssue({ id: "c", check: "console-errors-baseline", severity: "high" }),
      ...extra,
    ];
    const checks = [
      makeCheck({ name: "web-vitals-mobile", status: "fail", issues: vitals, data: { pairs: 40 } }),
      makeCheck({
        name: "console-errors-baseline",
        status: "fail",
        issues: consoleIssues,
        data: { pairs: 40 },
      }),
    ];
    const issues = checks.flatMap((c) => c.issues);
    const mv = computeModuleVerdicts(checks, issues);
    return { mv, verdict: computeCompositeVerdict(mv, checks, issues) };
  }

  it("high-only FAIL run: status fail, score is the weighted formula (not 79)", () => {
    const { mv, verdict } = highOnlyRun();
    expect(mv.length).toBe(2);
    expect(mv.every((m) => m.status === "fail" && m.score === m.uncappedScore)).toBe(true);
    expect(verdict.status).toBe("fail");
    expect(verdict.score).toBe(Math.round((mv[0]!.score + mv[1]!.score) / 2));
    expect(verdict.score).toBeGreaterThan(FAIL_SCORE_CAP);
    expect(verdict.scoreVersion).toBe(4);
  });

  it("a live critical anywhere caps the composite at 79", () => {
    const { verdict } = highOnlyRun([
      makeIssue({ id: "x", check: "console-errors-baseline", severity: "critical" }),
    ]);
    expect(verdict.status).toBe("fail");
    expect(verdict.score).toBe(FAIL_SCORE_CAP);
  });

  it("modulesRun is populated and sorted", () => {
    const checks = [
      makeCheck({ name: "web-vitals-mobile" }),
      makeCheck({ name: "cache-coverage" }),
    ];
    const composite = computeCompositeVerdict(computeModuleVerdicts(checks, []), checks, []);
    expect(composite.modulesRun).toEqual(["cache", "vitals"]);
  });

  it("checksRun/checksPassed/etc stay GLOBAL counts across all checks passed in, not just scored ones", () => {
    const checks = [
      makeCheck({ name: "cache-coverage", status: "pass" }),
      makeCheck({ name: "unregistered-check", status: "fail" }),
    ];
    const composite = computeCompositeVerdict(computeModuleVerdicts(checks, []), checks, []);
    expect(composite.checksRun).toBe(2);
    expect(composite.checksFailed).toBe(1);
  });
});

describe("a module that measured nothing", () => {
  const seoIssues = Array.from({ length: 3 }, (_, n) =>
    makeIssue({ id: `s${n}`, check: "meta-seo-parity", severity: "high" }),
  );
  const seo = makeCheck({ name: "meta-seo-parity", status: "fail", issues: seoIssues });
  const score = (checks: CheckResult[]) => scoreChecks(checks, {}, { prodPages: [], candPages: [] });
  const alone = score([seo]).verdict;

  const nothing: Array<[string, CheckResult[]]> = [
    [
      "every check skipped",
      ["login-flow", "search-results"].map((name) => makeCheck({ name, status: "skipped" })),
    ],
    [
      "nothing compared, units withheld",
      [makeCheck({ name: "plp-sorting", status: "skipped", compared: 0, inconclusive: 1 })],
    ],
    [
      "a warn that compared nothing, carrying only an inconclusive finding",
      [
        makeCheck({
          name: "plp-sorting",
          status: "warn",
          compared: 0,
          inconclusive: 1,
          issues: [makeIssue({ check: "plp-sorting", severity: "high", inconclusive: true })],
        }),
      ],
    ],
  ];

  it.each(nothing)("%s: does not move the composite, is not a pass, is named", (_, e2e) => {
    const { verdict, moduleVerdicts } = score([seo, ...e2e]);
    expect(alone.score).toBe(50);
    expect(verdict.score).toBe(50);
    expect(verdict.status).toBe("fail");
    expect(moduleVerdicts.map((m) => m.module)).toEqual(["seo"]);
    expect(verdict.modulesRun).toEqual(["seo"]);
    expect(verdict.modulesNotMeasured).toEqual(["e2e"]);
  });

  it.each(nothing)("%s: alone, the run is inconclusive with score 0", (_, e2e) => {
    const { verdict } = score(e2e);
    expect(verdict.status).toBe("inconclusive");
    expect(verdict.score).toBe(0);
    expect(verdict.modulesNotMeasured).toEqual(["e2e"]);
  });

  it("one real pass among skips keeps the module in the score (false-positive guard)", () => {
    const { verdict, moduleVerdicts } = score([
      seo,
      makeCheck({ name: "login-flow" }),
      makeCheck({ name: "search-results", status: "skipped" }),
    ]);
    expect(verdict.score).toBe(75);
    expect(moduleVerdicts.map((m) => [m.module, m.status, m.score])).toEqual([
      ["e2e", "pass", 100],
      ["seo", "fail", 50],
    ]);
    expect(verdict.modulesNotMeasured).toBeUndefined();
  });

  it("a failed check or a live finding is evidence even with nothing compared", () => {
    const threw = score([makeCheck({ name: "login-flow", status: "fail", compared: 0 })]);
    expect(threw.moduleVerdicts.map((m) => [m.status, m.score])).toEqual([["fail", 79]]);
    expect(threw.verdict.status).toBe("fail");
    const issues = [makeIssue({ check: "login-flow", severity: "high" })];
    const live = score([makeCheck({ name: "login-flow", status: "skipped", issues })]);
    expect(live.moduleVerdicts.length).toBe(1);
    expect(live.moduleVerdicts[0]!.score).toBeLessThan(100);
  });
});

describe("explainCompositeScore", () => {
  /** Several modules, uneven weights, a FAIL verdict whose average is already under the cap. */
  function mixedRun() {
    const checks = [
      makeCheck({ name: "meta-seo-parity", status: "fail", data: { pairs: 23 } }),
      makeCheck({ name: "console-errors-baseline", status: "warn", data: { pairs: 4 } }),
      makeCheck({ name: "cache-coverage", data: { pairs: 1 } }),
      makeCheck({ name: "web-vitals-mobile", data: { pairs: 7 } }),
    ];
    const issues = [
      ...Array.from({ length: 30 }, (_, n) =>
        makeIssue({ id: `s${n}`, check: "meta-seo-parity", severity: "critical", page: `/${n}` }),
      ),
      ...Array.from({ length: 6 }, (_, n) =>
        makeIssue({ id: `c${n}`, check: "console-errors-baseline", severity: "high" }),
      ),
      makeIssue({ id: "v", check: "web-vitals-mobile", severity: "medium" }),
    ];
    const mv = computeModuleVerdicts(checks, issues);
    return { checks, mv, verdict: computeCompositeVerdict(mv, checks, issues) };
  }

  it("the per-module deductions add up to the headline", () => {
    const { checks, mv, verdict } = mixedRun();
    const ex = explainCompositeScore(mv, verdict, checks);
    // Floor first: an empty module list would make the sum below trivially 100 − 0.
    expect(ex).not.toBeNull();
    expect(ex!.modules.length).toBe(4);
    const lost = ex!.modules.reduce((s, m) => s + m.pointsLost, 0);
    expect(Math.abs(100 - lost - verdict.score)).toBeLessThanOrEqual(0.5);
    expect(ex!.modules.reduce((s, m) => s + m.weightShare, 0)).toBeCloseTo(1, 10);
    expect(verdict.status).toBe("fail");
    expect(verdict.score).toBeLessThan(FAIL_SCORE_CAP);
    expect(ex!.capped).toBe(false);
  });

  it("sorts modules by points lost, biggest first", () => {
    const { checks, mv, verdict } = mixedRun();
    const lost = explainCompositeScore(mv, verdict, checks)!.modules.map((m) => m.pointsLost);
    expect(lost.length).toBeGreaterThan(0);
    expect(lost).toEqual([...lost].sort((a, b) => b - a));
  });

  it("labels the FAIL cap and its trigger when the cap sets the headline", () => {
    // One failed check with no issues: every module scores 100 on issues alone, so only the cap
    // can explain a 79.
    const checks = [
      makeCheck({ name: "cache-coverage", status: "fail", data: { pairs: 1 } }),
      makeCheck({ name: "web-vitals-mobile", data: { pairs: 20 } }),
    ];
    const mv = computeModuleVerdicts(checks, []);
    const verdict = computeCompositeVerdict(mv, checks, []);
    const ex = explainCompositeScore(mv, verdict, checks)!;
    expect(verdict.score).toBe(FAIL_SCORE_CAP);
    expect(ex.capped).toBe(true);
    expect(ex.uncappedScore).toBeGreaterThan(FAIL_SCORE_CAP);
    expect(ex.failedBy).toEqual(["cache-coverage"]);
    expect(ex.modules.find((m) => m.module === "cache")!.cappedBy).toEqual(["cache-coverage"]);
    expect(ex.modules.find((m) => m.module === "vitals")!.cappedBy).toEqual([]);
  });

  it("a report from before uncappedScore existed infers the module cap from sitting on 79", () => {
    const checks = [makeCheck({ name: "cache-coverage", status: "fail" })];
    const fresh = computeModuleVerdicts(checks, []);
    const legacy = fresh.map(({ uncappedScore: _, ...rest }) => rest);
    const verdict = computeCompositeVerdict(fresh, checks, []);
    expect(explainCompositeScore(legacy, verdict, checks)!.modules[0]!.cappedBy).toEqual([
      "cache-coverage",
    ]);
  });

  it("a FAIL that does not cap names its failing checks and reports no cap", () => {
    const issues = [makeIssue({ id: "h", check: "web-vitals-mobile", severity: "high" })];
    const checks = [
      makeCheck({ name: "web-vitals-mobile", status: "fail", issues, data: { pairs: 20 } }),
    ];
    const mv = computeModuleVerdicts(checks, issues);
    const verdict = computeCompositeVerdict(mv, checks, issues);
    const ex = explainCompositeScore(mv, verdict, checks)!;
    expect(verdict.score).toBeGreaterThan(FAIL_SCORE_CAP);
    expect(ex.capped).toBe(false);
    expect(ex.capBy).toEqual([]);
    expect(ex.failedBy).toEqual(["web-vitals-mobile"]);
  });

  it("a v2 report (capped by any FAIL) still reproduces its own headline", () => {
    const issues = [makeIssue({ id: "h", check: "web-vitals-mobile", severity: "high" })];
    const checks = [
      makeCheck({ name: "web-vitals-mobile", status: "fail", issues, data: { pairs: 20 } }),
    ];
    const v2mv = computeModuleVerdicts(checks, issues).map((m) => ({
      ...m,
      score: FAIL_SCORE_CAP,
    }));
    const v2 = { ...computeCompositeVerdict(v2mv, checks, issues), scoreVersion: 2 };
    const ex = explainCompositeScore(v2mv, v2, checks)!;
    expect(ex).not.toBeNull();
    expect(ex.score).toBe(FAIL_SCORE_CAP);
    expect(ex.modules[0]!.cappedBy).toEqual(["web-vitals-mobile"]);
  });

  it("returns null rather than a breakdown that doesn't reproduce the headline", () => {
    const { checks, mv, verdict } = mixedRun();
    expect(explainCompositeScore(mv, { ...verdict, score: verdict.score + 3 }, checks)).toBeNull();
    expect(explainCompositeScore(mv, { ...verdict, status: "inconclusive" }, checks)).toBeNull();
    expect(explainCompositeScore([], verdict, checks)).toBeNull();
  });
});

// Real module members, so the composite path (which drops unregistered names) is exercised.
const REAL_NAMES = ["meta-seo-parity", "seo-deep-audit", "web-vitals-mobile", "cache-coverage"];

describe("verdict coverage — a run that judged too little is not a pass", () => {
  const outOfScope = (name: string) =>
    makeCheck({ name, status: "skipped", summary: "plp flow não estava no escopo do run" });
  const judgedChecks = (n: number) =>
    Array.from({ length: n }, (_, i) =>
      makeCheck({
        name: REAL_NAMES[i % REAL_NAMES.length] + (i >= REAL_NAMES.length ? `-${i}` : ""),
        status: "pass",
        compared: 4,
        passed: 4,
        unit: "page-pair",
      }),
    );
  const both = (c: CheckResult[], i: Issue[] = []) => [
    computeVerdict(c, i),
    computeCompositeVerdict(computeModuleVerdicts(c, i), c, i),
  ];

  it("the reported shape (2 judged, plp-sorting in scope but nothing compared) is inconclusive", () => {
    const checks = [
      ...judgedChecks(2),
      makeCheck({
        name: "plp-sorting",
        status: "skipped",
        summary: "nothing compared: prod not judged (listing is client-rendered)",
        compared: 0,
        inconclusive: 1,
        unit: "listing",
      }),
      ...Array.from({ length: 12 }, (_, i) => outOfScope(`flow-${i}`)),
    ];
    for (const v of both(checks)) {
      expect(v.status).toBe("inconclusive");
      expect(v.score).toBe(0);
      expect(v.checksJudged).toBe(2);
      expect(v.notJudgedInScope).toEqual(["plp-sorting"]);
    }
  });

  it("--flows none: many judged checks + out-of-scope flow skips is still a pass (false-positive fixture)", () => {
    const checks = [
      ...judgedChecks(25),
      ...Array.from({ length: 14 }, (_, i) => outOfScope(`flow-${i}`)),
    ];
    for (const v of both(checks)) {
      expect(v.status).toBe("pass");
      expect(v.score).toBe(100);
      expect(v.checksJudged).toBe(25);
      expect(v.notJudgedInScope).toEqual([]);
    }
  });

  it("many checks, almost all skipped out of scope, is inconclusive on the floor alone", () => {
    const checks = [
      ...judgedChecks(2),
      ...Array.from({ length: 13 }, (_, i) => outOfScope(`f-${i}`)),
    ];
    expect(computeVerdict(checks, []).status).toBe("inconclusive");
  });

  it("a deliberately narrow run is held to what it ran, but an all-skipped one is not a pass", () => {
    expect(computeVerdict(judgedChecks(1), []).status).toBe("pass");
    expect(computeVerdict([outOfScope("a"), outOfScope("b")], []).status).toBe("inconclusive");
  });

  it("a real fail stays fail even with a nothing-compared check beside it", () => {
    const checks = [
      ...judgedChecks(2),
      makeCheck({ name: "x", status: "fail", compared: 0 }),
      makeCheck({ name: "plp-sorting", status: "skipped", compared: 0 }),
    ];
    expect(computeVerdict(checks, []).status).toBe("fail");
  });

  it("a counting check handed no units (compared 0, nothing withheld) is neutral, not a hole", () => {
    const checks = [
      ...judgedChecks(5),
      makeCheck({ name: "web-vitals", status: "skipped", compared: 0, inconclusive: 0 }),
    ];
    const v = computeVerdict(checks, []);
    expect(v.status).toBe("pass");
    expect(v.notJudgedInScope).toEqual([]);
  });
});

describe("runCheckTimed — pass over zero units is skipped", () => {
  const ctx = makeContext();
  it("files compared: 0 with nothing withheld as skipped", async () => {
    const r = await runCheckTimed(
      async () => makeCheck({ status: "pass", compared: 0, unit: "page-pair" }),
      ctx,
    );
    expect(r.status).toBe("skipped");
  });
  it("leaves a real pass alone", async () => {
    const r = await runCheckTimed(
      async () => makeCheck({ status: "pass", compared: 2, passed: 2 }),
      ctx,
    );
    expect(r.status).toBe("pass");
  });
});
