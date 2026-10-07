import type { Run } from "../types/schema.ts";

/**
 * Score variance across repeated runs of unchanged code.
 *
 * The score is the product's central claim, so its worst failure is moving when
 * nothing changed. Today nothing measures that: a run reports a number, the
 * next run reports a different number, and there is no way to tell a real
 * regression from a flaky check. The ROADMAP already documents one instance of
 * this being read the wrong way round — cold-start variance on a route taken as
 * a slow page, with a transform written for it.
 *
 * A check whose verdict flips between two runs of the SAME code is not
 * measuring the code. Until it is named, every score it contributes to is
 * unfalsifiable, so this reports per-check instability rather than a single
 * "±3 points" figure: the number is a symptom, the check is the cause.
 *
 * Pure: it consumes saved runs. Repeating a capture is the caller's job
 * (`parity run` twice), which also keeps the expensive part out of this module.
 */

export interface CheckInstability {
  name: string;
  /** Distinct statuses observed, e.g. `["pass", "fail"]`. */
  statuses: string[];
  /** How many of the runs the check appeared in. */
  runsSeen: number;
  /** Issue counts per run, in run order. */
  issueCounts: number[];
  /** A status flip is worse than a count wobble: it changes the verdict. */
  flipsStatus: boolean;
}

export interface VarianceReport {
  runIds: string[];
  /** True when every run compared the same host pair — a prerequisite for the rest. */
  comparable: boolean;
  incomparableReason?: string;
  scores: number[];
  scoreSpread: number;
  /** Checks that did not report identically across every run, worst first. */
  unstable: CheckInstability[];
  /** Checks that appeared in some runs and not others — a selection difference, not noise. */
  inconsistentlyRun: string[];
}

const uniq = <T>(xs: T[]): T[] => [...new Set(xs)];
const host = (url: string): string => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

/**
 * Compare two or more saved runs that should be identical.
 *
 * Runs of different host pairs are refused rather than reported as unstable:
 * a spread between two different sites is not variance, it is a mistake, and
 * silently averaging it would manufacture a reassuring number.
 */
export function computeVariance(runs: Run[]): VarianceReport {
  const runIds = runs.map((r) => r.id);
  const base: VarianceReport = {
    runIds,
    comparable: true,
    scores: runs.map((r) => r.verdict.score),
    scoreSpread: 0,
    unstable: [],
    inconsistentlyRun: [],
  };

  if (runs.length < 2) {
    return {
      ...base,
      comparable: false,
      incomparableReason: "need at least two runs to measure variance",
    };
  }

  const pairs = uniq(runs.map((r) => `${host(r.prodUrl)} × ${host(r.candUrl)}`));
  if (pairs.length > 1) {
    return {
      ...base,
      comparable: false,
      incomparableReason: `runs compare different host pairs (${pairs.join(", ")}) — that is not variance`,
    };
  }
  const versions = uniq(runs.map((r) => r.verdict.scoreVersion ?? 1));
  if (versions.length > 1) {
    return {
      ...base,
      comparable: false,
      incomparableReason: `runs used different score versions (${versions.join(", ")}) — scores are not on the same scale`,
    };
  }

  const scores = runs.map((r) => r.verdict.score);
  const scoreSpread = Math.round((Math.max(...scores) - Math.min(...scores)) * 100) / 100;

  // Index each run's checks by name so a check missing from one run is visible
  // as missing rather than silently compared against undefined.
  const perRun = runs.map((r) => new Map(r.checks.map((c) => [c.name, c])));
  const allNames = uniq(runs.flatMap((r) => r.checks.map((c) => c.name))).sort();

  const unstable: CheckInstability[] = [];
  const inconsistentlyRun: string[] = [];

  for (const name of allNames) {
    const seen = perRun.filter((m) => m.has(name));
    if (seen.length !== runs.length) {
      // Not noise: the check ran in some runs and not others, which is a module
      // selection or precondition difference. Reporting it as flaky would send
      // someone debugging a check that behaved correctly.
      inconsistentlyRun.push(name);
      continue;
    }
    const statuses = uniq(seen.map((m) => m.get(name)?.status ?? "?"));
    const issueCounts = seen.map((m) => m.get(name)?.issues.length ?? 0);
    const countsDiffer = uniq(issueCounts).length > 1;
    if (statuses.length > 1 || countsDiffer) {
      unstable.push({
        name,
        statuses,
        runsSeen: seen.length,
        issueCounts,
        flipsStatus: statuses.length > 1,
      });
    }
  }

  // A status flip changes the verdict; a count wobble only changes the score.
  unstable.sort(
    (a, b) =>
      Number(b.flipsStatus) - Number(a.flipsStatus) ||
      Math.max(...b.issueCounts) - Math.min(...b.issueCounts) -
        (Math.max(...a.issueCounts) - Math.min(...a.issueCounts)) ||
      a.name.localeCompare(b.name),
  );

  return { ...base, scores, scoreSpread, unstable, inconsistentlyRun };
}

/** True when the score held and no check flipped. */
export function isStable(report: VarianceReport, scoreBudget = 1): boolean {
  return (
    report.comparable &&
    report.scoreSpread <= scoreBudget &&
    report.unstable.every((u) => !u.flipsStatus)
  );
}

export function formatVariance(report: VarianceReport, opts: { scoreBudget?: number } = {}): string {
  const budget = opts.scoreBudget ?? 1;
  if (!report.comparable) {
    return `variance: cannot compare — ${report.incomparableReason}`;
  }

  const lines = [
    `runs      ${report.runIds.join(", ")}`,
    `scores    ${report.scores.join(", ")}  (spread ${report.scoreSpread}, budget ${budget})`,
  ];

  if (report.unstable.length === 0) {
    lines.push("checks    every check reported identically across all runs");
  } else {
    lines.push("", "unstable checks (identical code, different result):");
    for (const u of report.unstable) {
      const what = u.flipsStatus
        ? `status flips ${u.statuses.join(" / ")}`
        : `issue count varies ${u.issueCounts.join(", ")}`;
      lines.push(`  ${u.flipsStatus ? "FLIP" : "wobble"}  ${u.name} — ${what}`);
    }
  }

  if (report.inconsistentlyRun.length > 0) {
    lines.push(
      "",
      "ran in some runs and not others (module selection or a precondition, not noise):",
      ...report.inconsistentlyRun.map((n) => `  ${n}`),
    );
  }

  lines.push(
    "",
    isStable(report, budget)
      ? "STABLE — a score change on this pair can be attributed to the code"
      : "UNSTABLE — a score change on this pair cannot yet be attributed to the code",
  );
  return lines.join("\n");
}
