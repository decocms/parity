import type { CheckResult, Issue } from "../types/schema.ts";
import type { CheckContext } from "./index.ts";
import { ownedBy } from "./lib/scenario-owners.ts";
import { NO_SCENARIO, finish, noPairs, scenarioPairs, skipped, unread } from "./lib/scenario-pairs.ts";

const NAME = "returning-visit";

/**
 * Does what the site stored on the first visit (cart, session, CEP, consent) survive the second?
 * Each side is judged against ITSELF: the two stacks name their cookies differently, so comparing
 * names across sides would flag every migration. Flagged: cand loses keys it wrote on visit one
 * while prod keeps all of its own.
 */
export function returningVisit(ctx: CheckContext): CheckResult {
  const start = Date.now();
  const { pairs, captured, requested } = scenarioPairs(ctx, ownedBy(NAME));
  if (!captured && requested.length === 0) return skipped(NAME, start, NO_SCENARIO);
  if (pairs.length === 0) return noPairs(NAME, start, requested, "nothing compared: the returning scenario was not requested");
  const issues: Issue[] = [];
  const unjudged: string[] = [];
  let judged = 0;
  const lostOf = (s: { firstVisit: string[]; returning: string[] }) => {
    const now = new Set(s.returning);
    return s.firstVisit.filter((k) => !now.has(k));
  };
  for (const { prod, cand, key, scenario } of pairs) {
    const ps = prod.scenarioProbe?.storage;
    const cs = cand.scenarioProbe?.storage;
    const why = unread(prod) ?? unread(cand);
    if (why || !ps || !cs) {
      unjudged.push(`${key} (${why ?? "storage not read"})`);
      continue;
    }
    if (cs.firstVisit.length === 0) {
      unjudged.push(`${key} (cand stored nothing on the first visit)`);
      continue;
    }
    judged++;
    const candLost = lostOf(cs);
    if (candLost.length && lostOf(ps).length === 0) {
      issues.push({
        id: `returning-visit:${scenario.id}:${key}`,
        severity: "medium",
        category: "functional",
        page: key,
        check: NAME,
        summary: `Na volta à página, a candidata perde ${candLost.length} dado(s) que ela mesma gravou na primeira visita; a prod mantém todos`,
        details: candLost.slice(0, 10).join("\n"),
      });
    }
  }
  return finish(NAME, start, issues, judged, unjudged, "returning");
}
