import type { CheckResult, Issue } from "../types/schema.ts";
import { isLocalhost } from "../util/localhost.ts";
import type { CheckContext } from "./index.ts";
import { ownedBy } from "./lib/scenario-owners.ts";
import { NO_SCENARIO, finish, noPairs, scenarioPairs, skipped, unread } from "./lib/scenario-pairs.ts";

const NAME = "slow-network-ux";

/** LCP worse by both this factor and this many ms before it is a finding: one noisy 3G sample is not. */
const LCP_FACTOR = 1.5;
const LCP_MIN_DELTA_MS = 1_000;
const CLS_DELTA = 0.1;

/**
 * On a slow link, does cand load as well as prod does ON THE SAME LINK? Never against an
 * unthrottled number: 3G is slow for both sides, and only the difference is the migration's.
 * Flagged: LCP much later than prod's, layout shift well above prod's (late images, no reserved
 * space, a skeleton that collapses). A side with no LCP reading is not judged.
 */
export function slowNetworkUx(ctx: CheckContext): CheckResult {
  const start = Date.now();
  const { pairs, captured, requested } = scenarioPairs(ctx, ownedBy(NAME));
  if (!captured && requested.length === 0) return skipped(NAME, start, NO_SCENARIO);
  if (pairs.length === 0) return noPairs(NAME, start, requested, "nothing compared: no slow-network scenario requested (slow-4g, slow-3g)");
  const issues: Issue[] = [];
  const unjudged: string[] = [];
  let judged = 0;
  for (const { prod, cand, key, scenario } of pairs) {
    const why = unread(prod) ?? unread(cand);
    const pl = prod.vitals.lcp;
    const cl = cand.vitals.lcp;
    if (why || pl == null || cl == null) {
      unjudged.push(`${key} (${why ?? "no LCP reading on one side"})`);
      continue;
    }
    judged++;
    // A local dev server is not a CDN: its timings say nothing about production on a slow link.
    const local = isLocalhost(cand.finalUrl || cand.url);
    if (cl > pl * LCP_FACTOR && cl - pl > LCP_MIN_DELTA_MS) {
      issues.push({
        id: `slow-network-ux:lcp:${scenario.id}:${key}`,
        severity: "medium",
        category: "performance",
        page: key,
        check: NAME,
        summary: `Em "${scenario.label}", o LCP da candidata é ${Math.round(cl)} ms contra ${Math.round(pl)} ms da prod na mesma rede`,
        ...(local ? { inconclusive: true, details: "candidata local (dev server): tempo não comparável com a prod" } : {}),
      });
    }
    const pc = prod.vitals.cls;
    const cc = cand.vitals.cls;
    if (pc != null && cc != null && cc - pc > CLS_DELTA) {
      issues.push({
        id: `slow-network-ux:cls:${scenario.id}:${key}`,
        severity: "medium",
        category: "visual",
        page: key,
        check: NAME,
        summary: `Em "${scenario.label}", a página da candidata se desloca mais (CLS ${cc.toFixed(2)} contra ${pc.toFixed(2)} da prod): conteúdo chegando tarde sem espaço reservado`,
        evidence: [{ kind: "screenshot", path: cand.screenshotPath, label: "cand" }],
      });
    }
  }
  return finish(NAME, start, issues, judged, unjudged, "slow-network");
}
