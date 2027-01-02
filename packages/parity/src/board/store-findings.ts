import { MODULES } from "../checks/modules.ts";
import { STORE_PROBES } from "../engine/flows/adversarial.ts";
import type { SiteProfile } from "../learned/platform.ts";
import { type SiteKind, isAnswer } from "../qa/site-kind.ts";
import type { FlowName, Issue } from "../types/schema.ts";

/**
 * Which findings only mean something on a store, so a content site never gets them as cards.
 *
 * Derived, not listed: a new check in the `e2e` module is a store check unless it is named in
 * `ANY_SITE_E2E_CHECKS` below, and a new store flow or adversarial probe is covered the moment it
 * joins `STORE_FLOWS` or `STORE_PROBES`, which also decide what a content sweep runs. A duplicate
 * list here would drift from those, and the drift would put a portal's "add to cart failed" on its
 * board again.
 */

/** Flows that only mean something on a store: a purchase, a catalogue, an account. */
export const STORE_FLOWS: ReadonlySet<FlowName> = new Set<FlowName>([
  "plp",
  "pdp",
  "purchase-journey",
  "search",
  "cart-interactions",
  "login",
  "account-area",
  "checkout",
]);

export interface SkippedFlow {
  flow: string;
  reason: string;
}

/** A flow an off capability owns, as `flowsSkipped` lists it. */
export const offFlowSkip = (flow: string, o: { capability: string; reason: string }): SkippedFlow => ({
  flow,
  reason: `capability ${o.capability} is off (${o.reason})`,
});

/**
 * Drop the store flows on a site with no commerce marker, and say which and why. A content portal
 * has no cart to fill: running the journey there produced a third of a sweep's cards as "not
 * applicable". The skip is RETURNED, not just dropped, so the report can carry it — a flow that did
 * not run must read as skipped, never as a pass. `turnedOn` holds the flows a decision in
 * capabilities.json asks for: that beats the profile, as it does in `run` and readiness.
 * Pure, exported for the test.
 */
export function splitFlowsByProfile(
  flows: string[],
  profile: SiteProfile,
  evidence = "no commerce backend or storefront platform signal in the home HTML",
  turnedOn: ReadonlySet<string> = new Set(),
): { run: string[]; skipped: SkippedFlow[] } {
  if (profile !== "content") return { run: flows, skipped: [] };
  const run: string[] = [];
  const skipped: SkippedFlow[] = [];
  const reason = `site profile is content (${evidence}); no store to exercise`;
  for (const f of flows) {
    if (STORE_FLOWS.has(f as FlowName) && !turnedOn.has(f)) skipped.push({ flow: f, reason });
    else run.push(f);
  }
  // The adversarial flow stays (search, newsletter and the malformed path apply anywhere) but its
  // cart/PLP/PDP/checkout probes are dropped inside it: list them, a probe that did not run must
  // read as skipped.
  if (run.includes("adversarial"))
    for (const p of STORE_PROBES) skipped.push({ flow: `adversarial/${p}`, reason });
  return { run, skipped };
}

/**
 * `e2e`-module checks that judge any site. `spa-navigation` is not a store flow (a content sweep
 * runs it), the server-function checks read the network of any page, and `datalayer-diff` is
 * tracking. Search holds on a portal too (articles, specialties): a broken search box is a real
 * card there, so its findings are filed whatever the kind. `sweep-flows` carries every sweep probe,
 * store or not, so it is judged per finding (`storeFindingReason`), never as a whole.
 */
export const ANY_SITE_E2E_CHECKS: ReadonlySet<string> = new Set([
  "search-presence",
  "search-autocomplete",
  "search-results",
  "search-no-results",
  "spa-navigation-flow",
  "serverfn-hover-flood",
  "serverfn-error-body",
  "datalayer-diff",
  "sweep-flows",
]);

/**
 * Store checks outside the `e2e` module. `plp-pagination` sits in `seo` because pagination is an
 * indexing question, but it pages a PLP, and it already skips itself on a content site
 * (src/checks/plp-pagination.ts); a report written before the run knew the kind still carries it.
 */
const STORE_CHECKS_OUTSIDE_E2E = ["plp-pagination"];

export const STORE_ONLY_CHECKS: ReadonlySet<string> = new Set([
  ...MODULES.e2e.checks.filter((c) => !ANY_SITE_E2E_CHECKS.has(c)),
  ...STORE_CHECKS_OUTSIDE_E2E,
]);

/**
 * Why this finding only applies to a store, or null when it applies to any site. Pure.
 *
 * `sweep-flows` ids are `sweep:<flow>:<step>[:page]` (src/checks/sweep-flows.ts): the account area
 * and the checkout are store flows; in the adversarial flow only the `STORE_PROBES` are (a
 * malformed path or a bad newsletter email is a bug on any site). The menu audit's empty-category
 * finding and the minicart overlay are the store halves of probes that otherwise hold anywhere.
 */
export function storeFindingReason(issue: Pick<Issue, "id" | "check">): string | null {
  if (STORE_ONLY_CHECKS.has(issue.check)) return `check ${issue.check} exercises the store`;
  if (issue.check === "sweep-flows") {
    const [, flow, step] = issue.id.split(":");
    if (flow && STORE_FLOWS.has(flow as FlowName)) return `sweep flow ${flow} exercises the store`;
    if (flow === "adversarial" && step && STORE_PROBES.has(step))
      return `adversarial probe ${step} exercises the store`;
    return null;
  }
  if (issue.check === "menu-links" && issue.id.endsWith(":empty"))
    return "an empty category (filters, no product) only means something on a store";
  if (issue.check === "overlay-layout-shift" && issue.id === "sweep:overlay:minicart")
    return "the minicart overlay only exists on a store";
  return null;
}

export interface SkippedFinding {
  id: string;
  check: string;
  summary: string;
  reason: string;
}

/**
 * Drop the store findings when somebody ANSWERED that the site is content, and return each one with
 * its reason: a finding that is not filed is said out loud, never dropped in silence. A store, no
 * kind at all, or a content kind that is only a READING (detected, golden, default) keeps every
 * finding. On a detected-content sweep the store flows never ran, so the only store findings left
 * are the ones that contradict the detection (an explicit `--flows`, the sweeper's own findings):
 * a headless store misread as content would lose exactly its broken add-to-cart card. Those are
 * filed, with `note` saying the site was detected as content. A finding of a check or flow that
 * capabilities.json turned ON (`turnedOn`) is kept whatever the kind: the run was told to measure it.
 * Pure, exported for the test.
 */
export function splitStoreFindings(
  issues: Issue[],
  site: SiteKind | null,
  /** The flag that overrides the kind on the command that files (`--profile`, or `--site` on `qa file`). */
  flagName = "--profile",
  turnedOn: { checks: ReadonlySet<string>; flows: ReadonlySet<string> } = { checks: new Set(), flows: new Set() },
): { keep: Issue[]; skipped: SkippedFinding[]; note?: string } {
  if (site?.kind !== "content") return { keep: issues, skipped: [] };
  if (!isAnswer(site)) {
    const store = issues.filter((i) => storeFindingReason(i)).length;
    return {
      keep: issues,
      skipped: [],
      ...(store
        ? {
            note: `site detected as content (${site.source}: ${site.evidence}), but nobody answered: ${store} store finding(s) filed anyway, since only an answer drops one; pass ${flagName} content to leave them out`,
          }
        : {}),
    };
  }
  const keep: Issue[] = [];
  const skipped: SkippedFinding[] = [];
  for (const i of issues) {
    const why = storeFindingReason(i);
    const asked =
      turnedOn.checks.has(i.check) || (i.check === "sweep-flows" && turnedOn.flows.has(i.id.split(":")[1] ?? ""));
    if (!why || asked) {
      keep.push(i);
      continue;
    }
    skipped.push({
      id: i.id,
      check: i.check,
      summary: i.summary,
      reason: `site kind is content (${site.source}: ${site.evidence}); ${why}. if this site sells, pass ${flagName} commerce`,
    });
  }
  return { keep, skipped };
}
