import { DEFAULT_THRESHOLDS, diffVitals } from "../diff/vitals.ts";
import type { CheckResult, Issue, Viewport } from "../types/schema.ts";
import type { CheckContext } from "./index.ts";
import { unitCounts } from "./lib/counts.ts";
import { asDevServerInconclusive, isCandDevServer } from "./lib/dev-server.ts";
import { pairCaptures } from "./lib/pairing.ts";

const TTFB_NOTE_PREFIX = "vitals-ttfb:";

export const webVitalsMobile = (ctx: CheckContext): CheckResult => webVitals(ctx, "mobile");
/** Same judgement for desktop pairs; only `parity vitals` runs it (the flow-based `run` stays mobile). */
export const webVitalsDesktop = (ctx: CheckContext): CheckResult => webVitals(ctx, "desktop");

function webVitals(ctx: CheckContext, viewport: Viewport): CheckResult {
  const start = Date.now();
  const { pairs } = pairCaptures(ctx.prodPages, ctx.candPages);
  const mobilePairs = pairs.filter((p) => p.viewport === viewport);
  const issues: Issue[] = [];
  // LCP/FCP/TTFB/CLS of an unminified, uncached build with a cold compile are the dev server's,
  // not the migration's: kept visible, but inconclusive.
  const devServer = isCandDevServer(ctx.candPages, ctx.candIsProduction);

  // Pairs whose TTFB was cache-served on a side: the delta is not a judgement (`inconclusive`), and
  // `passed: true` alone would make it read as one. Counted and said in the summary.
  let ttfbNotCompared = 0;

  for (const pair of mobilePairs) {
    const diff = diffVitals(pair.prod.vitals, pair.cand.vitals, DEFAULT_THRESHOLDS);
    const ttfbNote = diff.ttfb.inconclusive ? diff.ttfb.reason : undefined;
    if (ttfbNote) ttfbNotCompared++;
    if (!diff.anyFailed) {
      // TTFB is the only thing left unjudged on this pair: file it as a low, inconclusive note so
      // the board shows "not compared" instead of nothing. A side note on a pair whose other
      // metrics were judged (see `informational` below), never a failure.
      if (ttfbNote)
        issues.push({
          id: `${TTFB_NOTE_PREFIX}${pair.key}`,
          severity: "low",
          category: "performance",
          page: pair.key,
          check: `web-vitals-${viewport}`,
          summary: `TTFB não comparado em ${pair.key} (cache do navegador)`,
          details: ttfbNote,
          inconclusive: true,
        });
      continue;
    }

    const failed = (["lcp", "fcp", "ttfb", "inp", "cls"] as const).filter((k) => !diff[k].passed);
    const details = failed
      .map((k) => {
        const v = diff[k];
        return `${k.toUpperCase()}: prod=${fmt(v.prod)}, cand=${fmt(v.cand)} (${v.reason})`;
      })
      .join("\n");
    const regression: Issue = {
      id: `vitals:${pair.key}`,
      severity: "high",
      category: "performance",
      page: pair.key,
      check: `web-vitals-${viewport}`,
      summary: `Regressão Web Vitals ${viewport} em ${pair.key}: ${failed.map((f) => f.toUpperCase()).join(", ")}`,
      details,
      evidence: [
        { kind: "screenshot", path: pair.prod.screenshotPath, label: "prod" },
        { kind: "screenshot", path: pair.cand.screenshotPath, label: "cand" },
      ],
    };
    issues.push(devServer ? asDevServerInconclusive(regression) : regression);
  }

  const live = issues.filter((i) => !i.inconclusive);
  // The status follows the metrics that WERE judged: a TTFB note alone must not turn it to warn.
  const regressions = issues.filter((i) => !i.id.startsWith(TTFB_NOTE_PREFIX));
  const ttfbSummary =
    ttfbNotCompared === 0
      ? ""
      : ttfbNotCompared === mobilePairs.length
        ? ` · TTFB nunca comparado (cache do navegador em todas as páginas)`
        : ` · TTFB não comparado em ${ttfbNotCompared} página(s) (cache do navegador)`;
  return {
    name: `web-vitals-${viewport}`,
    status: live.length > 0 ? "fail" : regressions.length > 0 ? "warn" : "pass",
    severity: "high",
    durationMs: Date.now() - start,
    summary: `${mobilePairs.length} página(s) ${viewport}, ${regressions.length} regressão(ões)${ttfbSummary}`,
    issues,
    ...unitCounts({
      unit: "page-pair",
      judged: mobilePairs.map((p) => p.key),
      issues,
      informational: (i) => i.id.startsWith(TTFB_NOTE_PREFIX),
    }),
  };
}

function fmt(n: number | null): string {
  if (n == null) return "—";
  if (n >= 100) return `${n.toFixed(0)}ms`;
  return n.toFixed(3);
}
