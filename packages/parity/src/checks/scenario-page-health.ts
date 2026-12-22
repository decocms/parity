import type { CheckResult, Issue } from "../types/schema.ts";
import type { CheckContext } from "./index.ts";
import { NO_SCENARIO, finish, noPairs, scenarioPairs, unread } from "./lib/scenario-pairs.ts";

const NAME = "scenario-page-health";

/**
 * Does the page still work under each requested scenario? Paired: cand is judged against prod
 * under the SAME scenario, so a page both sides fail to serve on 3G is the network, not the
 * migration (inconclusive). Flagged: cand errors (>= 400) where prod answered, and uncaught page
 * errors cand throws once the network is cut that prod does not.
 */
export function scenarioPageHealth(ctx: CheckContext): CheckResult {
  const start = Date.now();
  const { pairs, captured, requested } = scenarioPairs(ctx, () => true);
  if (!captured) return noPairs(NAME, start, requested, NO_SCENARIO);
  const issues: Issue[] = [];
  const unjudged: string[] = [];
  let judged = 0;
  for (const { prod, cand, key, scenario } of pairs) {
    const why = unread(prod) ?? unread(cand);
    if (why) {
      unjudged.push(`${key} (${why})`);
      continue;
    }
    judged++;
    const page = key;
    if (cand.status >= 400 && prod.status < 400) {
      issues.push({
        id: `scenario-page-health:status:${scenario.id}:${key}`,
        severity: "high",
        category: "functional",
        page,
        check: NAME,
        summary: `Em "${scenario.label}", a candidata responde ${cand.status} onde a prod responde ${prod.status}`,
        details: `prod: ${prod.finalUrl}\ncand: ${cand.finalUrl}`,
        evidence: [{ kind: "screenshot", path: cand.screenshotPath, label: "cand" }],
      });
    } else if (cand.status >= 400 && prod.status >= 400) {
      issues.push({
        id: `scenario-page-health:both-fail:${scenario.id}:${key}`,
        severity: "medium",
        category: "functional",
        page,
        check: NAME,
        summary: `Em "${scenario.label}", prod (${prod.status}) e candidata (${cand.status}) falham: condição do cenário, não da migração`,
        inconclusive: true,
      });
    }
    const prodErr = new Set(prod.scenarioProbe?.offlineErrors ?? []);
    const newErr = (cand.scenarioProbe?.offlineErrors ?? []).filter((e) => !prodErr.has(e));
    if (newErr.length && (prod.scenarioProbe?.offlineErrors?.length ?? 0) === 0) {
      issues.push({
        id: `scenario-page-health:offline-errors:${scenario.id}:${key}`,
        severity: "medium",
        category: "console",
        page,
        check: NAME,
        summary: `Sem rede depois de carregar, a candidata lança ${newErr.length} erro(s) não tratado(s); a prod nenhum`,
        details: newErr.slice(0, 5).join("\n"),
      });
    }
  }
  return finish(NAME, start, issues, judged, unjudged, "scenario");
}
