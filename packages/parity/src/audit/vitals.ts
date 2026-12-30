import type { Issue, WebVitals } from "../types/schema.ts";
import type { VitalMetric } from "../types/vitals.ts";
import { VITAL_LABELS, VITAL_THRESHOLDS, classifyVital, formatVital } from "./thresholds.ts";

/**
 * Audit Web Vitals against Core Web Vitals absolute thresholds.
 *
 * One issue per metric that's NOT in the "good" zone. `null` values (the
 * page didn't surface that metric — typical for INP/CLS when there are
 * no user interactions or layout shifts) are silently skipped: we can't
 * meaningfully judge what we didn't measure.
 *
 * Severity mapping (from thresholds.ts):
 *   good             → no issue
 *   needs improvement → medium
 *   poor              → high
 *   poor × 2          → critical  (LCP/CLS/INP only)
 *
 * `vitals` is `PageCapture.vitals` — a single sample by default, or the
 * per-metric median across `--runs` repeats when the capture opted into
 * repeat sampling (issue #179), which is what's classified here.
 */
export function auditVitals(pageKey: string, vitals: WebVitals): Issue[] {
  const out: Issue[] = [];
  const metrics: Array<VitalMetric> = ["lcp", "fcp", "cls", "inp", "ttfb"];
  for (const metric of metrics) {
    const v = vitals[metric];
    if (v === null || v === undefined) continue;
    const cls = classifyVital(metric, v);
    if (cls.severity === "ok") continue;
    const label = VITAL_LABELS[metric];
    const formatted = formatVital(metric, v);
    const goodCutoff = formatVital(metric, VITAL_THRESHOLDS[metric].goodMax);
    out.push({
      id: `audit:vitals:${metric}:${pageKey}`,
      severity: cls.severity,
      category: "performance",
      page: pageKey,
      check: "audit-vitals",
      summary: `${label} ${cls.label} em ${pageKey}: ${formatted} (good ≤ ${goodCutoff})`,
      details: detailsFor(metric, v, cls.label),
    });
  }
  return out;
}

function detailsFor(
  metric: VitalMetric,
  value: number,
  label: "good" | "needs-improvement" | "poor" | "critical",
): string {
  const t = VITAL_THRESHOLDS[metric];
  const lines = [
    `Métrica: ${VITAL_LABELS[metric]}`,
    `Valor medido: ${formatVital(metric, value)}`,
    `Faixa "good" (Core Web Vitals): ≤ ${formatVital(metric, t.goodMax)}`,
    `Faixa "needs improvement": ${formatVital(metric, t.goodMax)} - ${formatVital(metric, t.niMax)}`,
    `Faixa "poor": > ${formatVital(metric, t.niMax)}`,
    `Classificação: ${label}`,
  ];
  return lines.join("\n");
}
