import type { CheckResult, Issue } from "../types/schema.ts";
import type { CheckContext } from "./index.ts";
import { uncapturedPairs, uncapturedSummary } from "./lib/captured.ts";
import { unitCounts } from "./lib/counts.ts";
import { captureKey, pairCaptures } from "./lib/pairing.ts";

export function httpStatusParity(ctx: CheckContext): CheckResult {
  const start = Date.now();
  // Single-site mode (parity e2e: prod slot empty by convention). With no prod
  // baseline, every captured cand page would otherwise be flagged as "missing
  // in prod" — pure noise. Skip when prod is the empty side. If cand is the
  // empty side (legitimate regression: prod captured but cand didn't), keep
  // the existing comparative behaviour so we still surface the regression.
  if (ctx.prodPages.length === 0 && ctx.candPages.length > 0) {
    return {
      name: "http-status-parity",
      status: "skipped",
      severity: "critical",
      durationMs: Date.now() - start,
      summary: "comparativo desabilitado: rodando em single-site (sem baseline prod)",
      issues: [],
      data: { pairs: 0, orphansProd: 0, orphansCand: 0 },
    };
  }
  const { pairs, orphansProd, orphansCand } = pairCaptures(ctx.prodPages, ctx.candPages);
  const issues: Issue[] = [];

  // Orphan findings below are about pages one side never captured, not units compared: only the
  // pair findings feed the counts.
  const pairIssues: Issue[] = [];
  // status 0 is "never answered", not a status: one inconclusive finding per such pair, and the
  // pair is not counted as compared (see lib/captured.ts).
  const uncaptured = uncapturedPairs(pairs);
  const skip = new Set(uncaptured.map((u) => u.pair.key));
  for (const { pair, sides } of uncaptured) {
    const durationMs = sides.map((s) => pair[s].durationMs).find(Boolean);
    issues.push({
      id: `http-status:not-captured:${pair.key}`,
      severity: "medium",
      inconclusive: true,
      category: "functional",
      page: pair.key,
      check: "http-status-parity",
      summary: uncapturedSummary(pair.key, sides, durationMs),
      details:
        "The capture recorded no HTTP answer (status 0: timeout or refused connection), so there is no status to compare. This is a measurement gap, not a status divergence; re-run the page against a warm server.",
      evidence: [
        { kind: "screenshot", path: pair.prod.screenshotPath, label: "prod" },
        { kind: "screenshot", path: pair.cand.screenshotPath, label: "cand" },
      ],
    });
  }

  for (const pair of pairs) {
    if (skip.has(pair.key)) continue;
    if (pair.prod.status !== pair.cand.status) {
      pairIssues.push({
        id: `http-status:${pair.key}`,
        severity: "critical",
        category: "functional",
        page: pair.key,
        check: "http-status-parity",
        summary: `Status divergente em ${pair.key}: prod=${pair.prod.status} cand=${pair.cand.status}`,
        evidence: [
          { kind: "screenshot", path: pair.prod.screenshotPath, label: "prod" },
          { kind: "screenshot", path: pair.cand.screenshotPath, label: "cand" },
        ],
      });
    }
  }
  issues.push(...pairIssues);

  for (const p of orphansProd) {
    issues.push({
      id: `http-status:missing-cand:${p.url}`,
      severity: "high",
      category: "functional",
      page: captureKey(p),
      details: `Page URL: ${p.url}`,
      check: "http-status-parity",
      summary: `Página presente em prod mas não capturada em cand: ${p.url}`,
      evidence: [{ kind: "screenshot", path: p.screenshotPath, label: "prod" }],
    });
  }
  for (const p of orphansCand) {
    issues.push({
      id: `http-status:missing-prod:${p.url}`,
      severity: "low",
      category: "functional",
      page: captureKey(p),
      details: `Page URL: ${p.url}`,
      check: "http-status-parity",
      summary: `Página presente em cand mas não em prod: ${p.url}`,
      evidence: [{ kind: "screenshot", path: p.screenshotPath, label: "cand" }],
    });
  }

  return {
    name: "http-status-parity",
    status: issues.some((i) => i.severity === "critical")
      ? "fail"
      : issues.length
        ? "warn"
        : "pass",
    severity: "critical",
    durationMs: Date.now() - start,
    summary: `${pairs.length - skip.size} pares verificados, ${issues.length} divergência(s)${skip.size ? `, ${skip.size} par(es) não capturado(s)` : ""}`,
    issues,
    // An uncaptured pair is not judged: it is `inconclusive`, in neither compared nor passed.
    ...unitCounts({
      unit: "page-pair",
      judged: pairs.filter((p) => !skip.has(p.key)).map((p) => p.key),
      unjudged: skip,
      issues: pairIssues,
    }),
    data: {
      pairs: pairs.length - skip.size,
      uncaptured: skip.size,
      orphansProd: orphansProd.length,
      orphansCand: orphansCand.length,
    },
  };
}
