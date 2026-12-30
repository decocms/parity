import { groupIssues } from "../report/group-issues.ts";
import { loadRun } from "../storage/fs.ts";
import type { Issue, Run } from "../types/schema.ts";

/**
 * `parity summary <run> [--vs <run>]`: the measurement, reduced to what an agent decides on.
 * It exists so nobody reads `report.json` (megabytes) or lists run directories to build this by hand.
 *
 * Two rules from the verdict apply here too. An `inconclusive` run prints no score (the 0 carries no
 * meaning) and exits 2, so "nothing was measured" never reads as a result. And a delta is only
 * computed between runs of the same `scoreVersion`: across formulas a score difference is not one.
 */
export interface SummaryOptions {
  output: string;
  vs?: string;
  limit?: number;
  json?: boolean;
}

interface SummaryTop {
  id: string;
  severity: Issue["severity"];
  check: string;
  /** Issues folded into this row (same root cause across pages and viewports). */
  count: number;
  pages: number;
  summary: string;
}

export interface Summary {
  run: string;
  status: Run["verdict"]["status"];
  /** null when inconclusive: the score of a run that measured too little means nothing. */
  score: number | null;
  severity: { critical: number; high: number; medium: number; low: number };
  checks: { run: number; judged: number | null; failed: number; skipped: number };
  notJudgedInScope: string[];
  modulesNotMeasured: string[];
  /** Issues per check, worst severity first. */
  byCheck: { check: string; count: number; worst: Issue["severity"] }[];
  top: SummaryTop[];
  delta?: {
    vs: string;
    /** null across different score formulas, or when either run is inconclusive. */
    score: number | null;
    scoreNote?: string;
    fixed: string[];
    added: string[];
    persisting: number;
  };
}

const RANK: Record<Issue["severity"], number> = { critical: 0, high: 1, medium: 2, low: 3 };
export const oneLine = (s: string, n = 140) => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

export function buildSummary(run: Run, prev?: Run, limit = 10): Summary {
  const v = run.verdict;
  const inconclusive = v.status === "inconclusive";
  const byCheck = new Map<string, { count: number; worst: Issue["severity"] }>();
  for (const i of run.issues) {
    const c = byCheck.get(i.check);
    if (!c) byCheck.set(i.check, { count: 1, worst: i.severity });
    else {
      c.count++;
      if (RANK[i.severity] < RANK[c.worst]) c.worst = i.severity;
    }
  }
  const s: Summary = {
    run: run.id,
    status: v.status,
    score: inconclusive ? null : v.score,
    severity: { critical: v.critical, high: v.high, medium: v.medium, low: v.low },
    checks: {
      run: v.checksRun,
      judged: v.checksJudged ?? null,
      failed: v.checksFailed,
      skipped: v.checksSkipped,
    },
    notJudgedInScope: v.notJudgedInScope ?? [],
    modulesNotMeasured: v.modulesNotMeasured ?? [],
    byCheck: [...byCheck]
      .map(([check, c]) => ({ check, ...c }))
      .sort((a, b) => RANK[a.worst] - RANK[b.worst] || b.count - a.count),
    top: groupIssues(run.issues)
      .slice(0, limit)
      .map((g) => ({
        id: g.sample.id,
        severity: g.severity,
        check: g.sample.check,
        count: g.count,
        pages: g.pages.length,
        summary: oneLine(g.sample.summary),
      })),
  };
  if (prev) {
    const before = new Set(prev.issues.map((i) => i.id));
    const now = new Set(run.issues.map((i) => i.id));
    const comparable =
      (v.scoreVersion ?? 1) === (prev.verdict.scoreVersion ?? 1) &&
      !inconclusive &&
      prev.verdict.status !== "inconclusive";
    s.delta = {
      vs: prev.id,
      score: comparable ? v.score - prev.verdict.score : null,
      ...(comparable
        ? {}
        : { scoreNote: "not comparable (different score formula or an inconclusive run)" }),
      fixed: [...before].filter((id) => !now.has(id)),
      added: [...now].filter((id) => !before.has(id)),
      persisting: [...now].filter((id) => before.has(id)).length,
    };
  }
  return s;
}

export function formatSummary(s: Summary): string {
  const L: string[] = [];
  L.push(
    s.score === null
      ? `${s.run}  INCONCLUSIVE (nothing or too little was measured; no score)`
      : `${s.run}  ${s.status}  score ${s.score}`,
  );
  const j = s.checks.judged === null ? "" : `, ${s.checks.judged} judged`;
  L.push(
    `severity: critical ${s.severity.critical} high ${s.severity.high} medium ${s.severity.medium} low ${s.severity.low}  |  checks: ${s.checks.run} run${j}, ${s.checks.failed} failed, ${s.checks.skipped} skipped`,
  );
  if (s.notJudgedInScope.length) L.push(`not judged: ${s.notJudgedInScope.join(", ")}`);
  if (s.modulesNotMeasured.length)
    L.push(`modules not measured (out of the score): ${s.modulesNotMeasured.join(", ")}`);
  if (s.byCheck.length)
    L.push(`by check: ${s.byCheck.map((c) => `${c.check} ${c.count} (${c.worst})`).join(", ")}`);
  if (s.top.length) {
    L.push("top issues:");
    for (const t of s.top)
      L.push(
        `  ${t.severity.padEnd(8)} ${t.check}  x${t.count} on ${t.pages} page(s)  ${t.id}  ${t.summary}`,
      );
  }
  if (s.delta) {
    const d = s.delta;
    const sc =
      d.score === null ? `score ${d.scoreNote}` : `score ${d.score >= 0 ? "+" : ""}${d.score}`;
    L.push(
      `vs ${d.vs}: ${sc}, fixed ${d.fixed.length}, new ${d.added.length}, persisting ${d.persisting}`,
    );
    if (d.added.length)
      L.push(`  new: ${d.added.slice(0, 10).join(", ")}${d.added.length > 10 ? ", …" : ""}`);
  }
  return L.join("\n");
}

export function summaryCommand(runId: string, opts: SummaryOptions): number {
  let s: Summary;
  try {
    s = buildSummary(
      loadRun(opts.output, runId),
      opts.vs ? loadRun(opts.output, opts.vs) : undefined,
      opts.limit,
    );
  } catch (err) {
    console.error((err as Error).message);
    return 2;
  }
  console.log(opts.json ? JSON.stringify(s, null, 2) : formatSummary(s));
  return s.status === "inconclusive" ? 2 : 0;
}
