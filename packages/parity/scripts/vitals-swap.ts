// Swap test for `web-vitals-mobile`: re-score report.json files as-is and with
// prod/cand swapped. On a same-deployment pair a calibrated detector flags ~0
// pages either way; one that fires about equally in both directions is
// measuring noise, not regressions. Prints the ratio-only thresholds (before
// the floor and good-band guards) next to the current ones so a threshold change can be
// judged on the same captures.
//
//   bun scripts/vitals-swap.ts <runDir|report.json>...
import { readFileSync } from "node:fs";
import { pairCaptures } from "../src/checks/lib/pairing.ts";
import { DEFAULT_THRESHOLDS, type VitalsThresholds, diffVitals } from "../src/diff/vitals.ts";
import type { PageCapture } from "../src/types/schema.ts";

const RATIO_ONLY: VitalsThresholds = {
  ...DEFAULT_THRESHOLDS,
  minDeltaMs: { lcp: 0, fcp: 0, ttfb: 0, inp: 0 },
  good: { lcp: 0, fcp: 0, ttfb: 0, inp: 0, cls: 0 },
};
const METRICS = ["lcp", "fcp", "ttfb", "inp", "cls"] as const;

function flagged(prod: PageCapture[], cand: PageCapture[], t: VitalsThresholds): string[] {
  return pairCaptures(prod, cand)
    .pairs.filter((p) => p.viewport === "mobile")
    .flatMap((p) => {
      const d = diffVitals(p.prod.vitals, p.cand.vitals, t);
      const failed = METRICS.filter((k) => !d[k].passed);
      return failed.length ? [`${p.key} ${failed.join(",")}`] : [];
    });
}

const sum: { pairs: number; "ratio-only": [number, number]; current: [number, number] } = {
  pairs: 0,
  "ratio-only": [0, 0],
  current: [0, 0],
};
for (const arg of process.argv.slice(2)) {
  const path = arg.endsWith(".json") ? arg : `${arg}/report.json`;
  const run = JSON.parse(readFileSync(path, "utf8"));
  // Push order mirrors run.ts, so pairCaptures' last-wins picks the same capture.
  const pages: PageCapture[] = run.flowCaptures.flatMap((f: { pages: PageCapture[] }) => f.pages);
  const prod = pages.filter((p) => p.side === "prod");
  const cand = pages.filter((p) => p.side === "cand");
  const total = pairCaptures(prod, cand).pairs.filter((p) => p.viewport === "mobile").length;
  console.log(`${path} — ${total} mobile pair(s)`);
  if (total === 0) {
    // Nothing paired is not "0 findings": say so instead of printing 0/0.
    console.log("  nothing to compare");
    process.exitCode = 1;
    continue;
  }
  sum.pairs += total;
  for (const [label, t] of [
    ["ratio-only", RATIO_ONLY],
    ["current", DEFAULT_THRESHOLDS],
  ] as const) {
    const fwd = flagged(prod, cand, t);
    const rev = flagged(cand, prod, t);
    sum[label][0] += fwd.length;
    sum[label][1] += rev.length;
    console.log(
      `  ${label.padEnd(10)} cand-regressed ${fwd.length}/${total}  prod-regressed ${rev.length}/${total}`,
    );
    for (const f of fwd) console.log(`    cand: ${f}`);
    for (const r of rev) console.log(`    prod: ${r}`);
  }
}
console.log(`TOTAL ${sum.pairs} mobile pair(s)`);
for (const label of ["ratio-only", "current"] as const) {
  console.log(
    `  ${label.padEnd(10)} cand-regressed ${sum[label][0]}  prod-regressed ${sum[label][1]}`,
  );
}
