import type { CheckResult, Issue } from "../types/schema.ts";
import type { CheckContext } from "./index.ts";
import { ownedBy } from "./lib/scenario-owners.ts";
import { NO_SCENARIO, finish, noPairs, scenarioPairs, skipped, unread } from "./lib/scenario-pairs.ts";

const NAME = "inapp-arrival";

/**
 * A link shared on Instagram, Facebook or WhatsApp opens inside the app's own browser, with the
 * app's user agent and tracking params (`fbclid`, `utm_source`…). Does cand land where prod lands?
 * Flagged: cand ends on another path (a redirect that loses the product or the search), or a
 * redirect drops arrival params prod keeps (attribution lost). A param both sides drop is the
 * site's choice, not a migration regression.
 */
export function inappArrival(ctx: CheckContext): CheckResult {
  const start = Date.now();
  const { pairs, captured, requested } = scenarioPairs(ctx, ownedBy(NAME));
  if (!captured && requested.length === 0) return skipped(NAME, start, NO_SCENARIO);
  if (pairs.length === 0) return noPairs(NAME, start, requested, "nothing compared: no in-app scenario requested (inapp-instagram, inapp-facebook, inapp-whatsapp)");
  const issues: Issue[] = [];
  const unjudged: string[] = [];
  let judged = 0;
  for (const { prod, cand, key, scenario } of pairs) {
    const why = unread(prod) ?? unread(cand);
    if (why || !prod.scenarioProbe?.droppedParams || !cand.scenarioProbe?.droppedParams) {
      unjudged.push(`${key} (${why ?? "arrival params not read"})`);
      continue;
    }
    judged++;
    const path = (u: string) => {
      try {
        return new URL(u).pathname.replace(/\/$/, "") || "/";
      } catch {
        return u;
      }
    };
    const prodLanded = path(prod.finalUrl);
    const candLanded = path(cand.finalUrl);
    const prodAsked = path(prod.scenarioProbe.requestedUrl ?? prod.url);
    const candAsked = path(cand.scenarioProbe?.requestedUrl ?? cand.url);
    if (prodLanded === prodAsked && candLanded !== candAsked) {
      issues.push({
        id: `inapp-arrival:landed-elsewhere:${scenario.id}:${key}`,
        severity: "high",
        category: "functional",
        page: key,
        check: NAME,
        summary: `Link aberto em "${scenario.label}": a prod fica em ${prodLanded}, a candidata vai para ${candLanded}`,
        details: `cand pediu: ${cand.scenarioProbe?.requestedUrl}\ncand chegou: ${cand.finalUrl}`,
        evidence: [{ kind: "screenshot", path: cand.screenshotPath, label: "cand" }],
      });
    }
    const prodDropped = new Set(prod.scenarioProbe.droppedParams);
    const lost = cand.scenarioProbe.droppedParams.filter((p) => !prodDropped.has(p));
    if (lost.length) {
      issues.push({
        id: `inapp-arrival:params-dropped:${scenario.id}:${key}`,
        severity: "medium",
        category: "network",
        page: key,
        check: NAME,
        summary: `Em "${scenario.label}", a candidata perde ${lost.join(", ")} no redirect; a prod mantém (atribuição de campanha perdida)`,
        details: `prod chegou: ${prod.finalUrl}\ncand chegou: ${cand.finalUrl}`,
      });
    }
  }
  return finish(NAME, start, issues, judged, unjudged, "in-app");
}
