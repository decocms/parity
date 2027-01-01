import type { CheckResult, Issue } from "../types/schema.ts";
import type { CheckContext } from "./index.ts";
import { ownedBy } from "./lib/scenario-owners.ts";
import { NO_SCENARIO, finish, noPairs, scenarioPairs, skipped, unread } from "./lib/scenario-pairs.ts";

const NAME = "reduced-motion-respect";

/**
 * With prefers-reduced-motion on (battery saver, a vestibular-disorder setting), prod stops its
 * looping animations; does cand? Read from the browser's animation engine
 * (`document.getAnimations()`), not from declared CSS. Flagged only when prod runs NO infinite
 * animation and cand runs some — a carousel both sides keep spinning is the design, not a
 * regression.
 */
export function reducedMotionRespect(ctx: CheckContext): CheckResult {
  const start = Date.now();
  const { pairs, captured, requested } = scenarioPairs(ctx, ownedBy(NAME));
  if (!captured && requested.length === 0) return skipped(NAME, start, NO_SCENARIO);
  if (pairs.length === 0) return noPairs(NAME, start, requested, "nothing compared: no reduced-motion scenario requested (low-power)");
  const issues: Issue[] = [];
  const unjudged: string[] = [];
  let judged = 0;
  for (const { prod, cand, key, scenario } of pairs) {
    const pm = prod.scenarioProbe?.motion;
    const cm = cand.scenarioProbe?.motion;
    const why = unread(prod) ?? unread(cand);
    if (why || !pm || !cm) {
      unjudged.push(`${key} (${why ?? "animations not read"})`);
      continue;
    }
    judged++;
    if (pm.infinite === 0 && cm.infinite > 0) {
      issues.push({
        id: `reduced-motion-respect:${scenario.id}:${key}`,
        severity: "medium",
        category: "a11y",
        page: key,
        check: NAME,
        summary: `Com reduced-motion, a prod para as animações em loop e a candidata mantém ${cm.infinite} rodando`,
        details: `cand: ${cm.samples.join(", ")}`,
        suggestedFix: "Envolver as animações em loop em @media (prefers-reduced-motion: no-preference), como a prod faz",
      });
    }
  }
  return finish(NAME, start, issues, judged, unjudged, "reduced-motion");
}
