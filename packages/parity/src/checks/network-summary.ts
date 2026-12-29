import { diffNetwork } from "../diff/network.ts";
import type { CheckResult, Issue } from "../types/schema.ts";
import type { CheckContext } from "./index.ts";
import { asDevServerInconclusive, isCandDevServer } from "./lib/dev-server.ts";
import { unitCounts } from "./lib/counts.ts";
import { pairCaptures } from "./lib/pairing.ts";
import { UNBOUNDED_NOTE, pairIsUnbounded } from "./lib/unbounded.ts";
import { TOLERANCES } from "./tolerances.ts";

export function networkSummaryDelta(ctx: CheckContext): CheckResult {
  const start = Date.now();
  const { pairs } = pairCaptures(ctx.prodPages, ctx.candPages);
  const issues: Issue[] = [];
  // A dev server serves every module unbundled, so request volume (the only thing `anyFailed`
  // judges) measures the toolchain. A deco section that prod rendered and cand did not is a
  // functional gap and stays live.
  const devServer = isCandDevServer(ctx.candPages, ctx.candIsProduction);

  for (const pair of pairs) {
    const diff = diffNetwork(pair.prod.network, pair.cand.network, {
      ignorePatterns: ctx.ignore.ignoreRequestPatterns,
      maxTotalPct: TOLERANCES.network.maxTotalPct.value,
    });

    if (diff.anyFailed) {
      const volume: Issue = {
        id: `network:volume:${pair.key}`,
        severity: "medium",
        category: "network",
        page: pair.key,
        check: "network-summary-delta",
        summary: `Volume de requests divergente em ${pair.key}: prod=${diff.prod.total}, cand=${diff.cand.total} (Δ ${(diff.delta.totalPct * 100).toFixed(0)}%)`,
        details: [
          `Bytes Δ ${(diff.delta.bytesPct * 100).toFixed(0)}%`,
          `Cache hit rate prod=${(diff.prod.cacheHitRate * 100).toFixed(0)}%, cand=${(diff.cand.cacheHitRate * 100).toFixed(0)}%`,
          `URLs apenas em prod (${diff.urls.onlyProd.length} primeiras 5): ${diff.urls.onlyProd.slice(0, 5).join(", ")}`,
          `URLs apenas em cand (${diff.urls.onlyCand.length} primeiras 5): ${diff.urls.onlyCand.slice(0, 5).join(", ")}`,
        ].join("\n"),
      };
      // Fewer requests on the candidate is not a regression to block on: a port that drops a
      // tracker or bundles better makes fewer (seen live: cand=302, prod=574, read as a -47% "perf
      // regression"). It can also mean something never loaded, so it stays visible as a note, not
      // silently dropped; a deco section that vanished is its own `high` issue below.
      const fewer = diff.delta.totalPct < 0;
      // Request count and bytes grow with every batch the scroll triggered: on a page that appends
      // on scroll they measure the batch count, so the delta is a note and not a verdict.
      issues.push(
        pairIsUnbounded(pair)
          ? {
              ...volume,
              severity: "low",
              inconclusive: true,
              details: `${UNBOUNDED_NOTE}.\n${volume.details}`,
            }
          : devServer
            ? asDevServerInconclusive(volume)
            : fewer
              ? {
                  ...volume,
                  severity: "low",
                  inconclusive: true,
                  details: `A candidata faz menos requests que a prod: melhora provável (bundle, tracker removido) ou algo que não carregou; confira as URLs só em prod. Não é uma regressão a bloquear.\n${volume.details}`,
                }
              : volume,
      );
    }

    // Critical endpoint disappearance
    const prodApi = new Set(diff.prod.decoSectionsHit);
    for (const sec of prodApi) {
      if (!diff.cand.decoSectionsHit.includes(sec)) {
        issues.push({
          id: `network:deco-section-gone:${pair.key}:${sec}`,
          severity: "high",
          category: "network",
          page: pair.key,
          check: "network-summary-delta",
          summary: `Deco section renderizada em prod ausente em cand: "${sec}" (${pair.key})`,
        });
      }
    }
  }

  return {
    name: "network-summary-delta",
    // Inconclusive issues lift the status off `pass` too: "nothing judged" is not a clean run.
    status: issues.length > 0 ? "warn" : "pass",
    severity: "medium",
    durationMs: Date.now() - start,
    summary: `${issues.length} divergência(s) de network`,
    issues,
    ...unitCounts({ unit: "page-pair", judged: pairs.map((p) => p.key), issues }),
  };
}
