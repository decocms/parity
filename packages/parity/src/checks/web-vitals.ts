import { DEFAULT_THRESHOLDS, diffVitals } from "../diff/vitals.ts";
import type { CheckResult, Issue, Viewport } from "../types/schema.ts";
import type { CheckContext } from "./index.ts";
import { unitCounts } from "./lib/counts.ts";
import { asDevServerInconclusive, isCandDevServer } from "./lib/dev-server.ts";
import { pairCaptures } from "./lib/pairing.ts";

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

  for (const pair of mobilePairs) {
    const diff = diffVitals(pair.prod.vitals, pair.cand.vitals, DEFAULT_THRESHOLDS);
    if (!diff.anyFailed) continue;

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
  return {
    name: `web-vitals-${viewport}`,
    status: live.length > 0 ? "fail" : issues.length > 0 ? "warn" : "pass",
    severity: "high",
    durationMs: Date.now() - start,
    summary: `${mobilePairs.length} página(s) ${viewport}, ${issues.length} regressão(ões)`,
    issues,
    ...unitCounts({ unit: "page-pair", judged: mobilePairs.map((p) => p.key), issues }),
  };
}

function fmt(n: number | null): string {
  if (n == null) return "—";
  if (n >= 100) return `${n.toFixed(0)}ms`;
  return n.toFixed(3);
}
