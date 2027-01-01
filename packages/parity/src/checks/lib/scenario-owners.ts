import type { Scenario } from "../../engine/scenarios.ts";

/**
 * Which scenarios each scenario check answers the question of: the one table the checks select their pairs with
 * and the hub reads "is anything judging this?" from. A scenario no entry claims is captured but judged only by
 * "did the page open" (`scenario-page-health` reads every pair, yet a keyboard or accessibility-tree question is
 * not a page load): the hub keeps it out of the default ask and the go-live, and an explicit ask reads as not
 * judged. A new check that adds its entry here brings its scenarios back with no other change.
 */
export const SCENARIO_OWNERS: Readonly<Record<string, (s: Scenario) => boolean>> = {
  // A page load IS the question of a clean context, and its offline-errors rule is the one for a cut network.
  "scenario-page-health": (s) => s.storage === "fresh" || !!s.network?.offlineAfterLoad,
  "inapp-arrival": (s) => s.kind === "in-app",
  "slow-network-ux": (s) => !!s.network && !s.network.offlineAfterLoad,
  "reduced-motion-respect": (s) => !!s.media?.reducedMotion,
  "returning-visit": (s) => s.storage === "returning",
};

const never = () => false;
/** The pairs a scenario check selects: its own entry, so the table and the check can never disagree. */
export const ownedBy = (check: string): ((s: Scenario) => boolean) =>
  SCENARIO_OWNERS[check] ?? never;

/** Whether some check answers this scenario's own question. */
export const isJudged = (s: Scenario, owners = SCENARIO_OWNERS): boolean =>
  Object.values(owners).some((wants) => wants(s));
