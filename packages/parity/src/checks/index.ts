import type { CaptureResult } from "../commands/heatmap.ts";
import type {
  CheckResult,
  ExpectedDivergence,
  FlowCapture,
  Issue,
  PageCapture,
  ParityIgnore,
  ParityRc,
  Viewport,
} from "../types/schema.ts";
import { a11yStructure as a11yStructureRaw } from "./a11y-structure.ts";
import { inappArrival } from "./inapp-arrival.ts";
import { reducedMotionRespect } from "./reduced-motion-respect.ts";
import { returningVisit } from "./returning-visit.ts";
import { scenarioPageHealth } from "./scenario-page-health.ts";
import { slowNetworkUx } from "./slow-network-ux.ts";
import { analyticsBeaconParity as analyticsBeaconParityRaw } from "./analytics-beacon-parity.ts";
import { bannerAspectRatio as bannerAspectRatioRaw } from "./banner-aspect-ratio.ts";
import { cacheCoverage } from "./cache-coverage.ts";
import { cartInteractionsFlow } from "./cart-interactions-flow.ts";
import { cartRevealModeDivergence } from "./cart-reveal-mode.ts";
import { checkoutPanels } from "./checkout-panels.ts";
import { clickBlockerParity as clickBlockerParityRaw } from "./click-blocker-parity.ts";
import { consoleErrorsBaseline as consoleErrorsBaselineRaw } from "./console-errors.ts";
import { contentStructureParity as contentStructureParityRaw } from "./content-structure.ts";
import { cookieCepModalCls as cookieCepModalClsRaw } from "./cookie-cep-modal-cls.ts";
import { datalayerDiff } from "./datalayer-diff.ts";
import { datalayerOnAction } from "./datalayer-on-action.ts";
import { datalayerOnLoad } from "./datalayer-on-load.ts";
import { faviconParity as faviconParityRaw } from "./favicon-parity.ts";
import { firstViewportSsr as firstViewportSsrRaw } from "./first-viewport-ssr.ts";
import { fixedStyleParity as fixedStyleParityRaw } from "./fixed-style-parity.ts";
import { fontParity as fontParityRaw } from "./font-parity.ts";
import { footerLinksHealth as footerLinksHealthRaw } from "./footer-links-health.ts";
import { htmlStructuralDiff as htmlStructuralDiffRaw } from "./html-structural.ts";
import { httpStatusParity } from "./http-status.ts";
import { imageLoadingHealth as imageLoadingHealthRaw } from "./image-health.ts";
import { lazySectionPresence as lazySectionPresenceRaw } from "./lazy-sections.ts";
import { withHealthyCand } from "./lib/cand-degraded.ts";
import { withRouteScope } from "./lib/route-scope.ts";
import type { RoutesScope } from "../scope/routes.ts";
import { type CapabilitiesOff, offOwner } from "../scope/capabilities.ts";
import { stepProgress } from "../step-progress.ts";
import { withCapturedPairs } from "./lib/captured.ts";
import { withHtmlSnapshot } from "./lib/html-snapshot.ts";
import { withSameVariant } from "./lib/variant-guard.ts";
import { linkDestination as linkDestinationRaw } from "./link-destination.ts";
import { linkTargetContent as linkTargetContentRaw } from "./link-target-content.ts";
import { loginFlow } from "./login-flow.ts";
import { metaSeoParity as metaSeoParityRaw } from "./meta-seo.ts";
import { missingCta as missingCtaRaw } from "./missing-cta.ts";
import { navLinksHealth as navLinksHealthRaw } from "./nav-links-health.ts";
import { networkSummaryDelta as networkSummaryDeltaRaw } from "./network-summary.ts";
import { notFoundParity as notFoundParityRaw } from "./not-found-parity.ts";
import { pdpBreadcrumbs as pdpBreadcrumbsRaw } from "./pdp-breadcrumbs.ts";
import { pdpGalleryRelated as pdpGalleryRelatedRaw } from "./pdp-gallery-related.ts";
import { pictureMissingDims as pictureMissingDimsRaw } from "./picture-missing-dims.ts";
import { plpControls } from "./plp-controls.ts";
import { foldMissingListing, plpPagination } from "./plp-pagination.ts";
import { plpSorting } from "./plp-sorting.ts";
import { purchaseJourneyFlow } from "./purchase-journey-flow.ts";
import { redirectsParity as redirectsParityRaw } from "./redirects-parity.ts";
import { searchAutocomplete } from "./search-autocomplete.ts";
import { searchNoResults } from "./search-no-results.ts";
import { searchPresence } from "./search-presence.ts";
import { searchResults } from "./search-results.ts";
import { sectionOrderParity as sectionOrderParityRaw } from "./section-order-parity.ts";
import { seoDeepAudit as seoDeepAuditRaw } from "./seo-deep-audit.ts";
import { serverfnErrorBody } from "./serverfn-error-body.ts";
import { serverHtmlParity as serverHtmlParityRaw } from "./server-html.ts";
import { serverFnHoverFlood } from "./serverfn-hover-flood.ts";
import { spaNavigationFlow } from "./spa-navigation-flow.ts";
import { ssrNoJs } from "./ssr-no-js.ts";
import { sweepFlows } from "./sweep-flows.ts";
import { thirdPartyScriptsParity as thirdPartyScriptsParityRaw } from "./third-party-scripts-parity.ts";
import { urlCompatSweep } from "./url-compat-sweep.ts";
import { visualRegressionKeyframes } from "./visual-regression.ts";
import { webVitalsMobile as webVitalsMobileRaw } from "./web-vitals.ts";

// Every check that reads `PageCapture.html` goes through the snapshot guard (see
// lib/html-snapshot.ts): an unread snapshot is inconclusive, never a page with no links. Left out
// on purpose: visual-regression (judges screenshots; HTML only labels sections).
const a11yStructure = withSameVariant(withHtmlSnapshot(a11yStructureRaw));
const bannerAspectRatio = withHtmlSnapshot(bannerAspectRatioRaw);
const contentStructureParity = withHtmlSnapshot(contentStructureParityRaw);
const cookieCepModalCls = withHtmlSnapshot(cookieCepModalClsRaw);
const faviconParity = withHtmlSnapshot(faviconParityRaw);
const fontParity = withHtmlSnapshot(fontParityRaw);
const footerLinksHealth = withHtmlSnapshot(footerLinksHealthRaw);
// Stack-sensitive checks also go through the variant guard (lib/variant-guard.ts): when a side
// was served two builds in one run (an A/B between Fresh and TanStack), a pair served by different
// stacks is inconclusive here, not a "+3 scripts" or vitals finding.
const htmlStructuralDiff = withSameVariant(withHtmlSnapshot(htmlStructuralDiffRaw));
const networkSummaryDelta = withCapturedPairs(withSameVariant(networkSummaryDeltaRaw));
const webVitalsMobile = withCapturedPairs(withSameVariant(webVitalsMobileRaw));
// Pair-diffing checks with no HTML guard above go through the capture guard (lib/captured.ts): a
// pair whose side never answered (status 0) is inconclusive, not a diff against an empty page. The
// HTML checks already withhold such a pair via their empty snapshot.
const analyticsBeaconParity = withCapturedPairs(analyticsBeaconParityRaw);
const consoleErrorsBaseline = withCapturedPairs(consoleErrorsBaselineRaw);
const redirectsParity = withCapturedPairs(redirectsParityRaw);
const thirdPartyScriptsParity = withCapturedPairs(thirdPartyScriptsParityRaw);
// A never-answered side has no probe, and "no probe" is already inconclusive in the check; the
// guard adds the shared not-captured wording and caveat instead of a second phrasing.
const clickBlockerParity = withCapturedPairs(clickBlockerParityRaw);
// Same reasoning: a never-answered side has no probe, and the guard gives the shared wording.
const firstViewportSsr = withCapturedPairs(firstViewportSsrRaw);
// Two builds in one run send two different documents by design: that pair says nothing about the migration.
const serverHtmlParity = withCapturedPairs(withSameVariant(serverHtmlParityRaw));
// Same: a never-answered side has no probe; the guard supplies the shared wording and caveat.
const fixedStyleParity = withCapturedPairs(fixedStyleParityRaw);
const imageLoadingHealth = withHtmlSnapshot(imageLoadingHealthRaw);
const lazySectionPresence = withHtmlSnapshot(lazySectionPresenceRaw);
const metaSeoParity = withHtmlSnapshot(metaSeoParityRaw);
const navLinksHealth = withHtmlSnapshot(navLinksHealthRaw);
// Names and addresses of links on both sides; two stacks served in one run are two menus.
const linkDestination = withSameVariant(withHtmlSnapshot(linkDestinationRaw));
// Both read the HTML of captured pages: link-target-content takes the footer/nav links from the
// home snapshot, missing-cta lists the buttons of every paired page (and, like the structural diff,
// is not judged across two stacks served in one run).
const linkTargetContent = withHtmlSnapshot(linkTargetContentRaw);
const missingCta = withSameVariant(withHtmlSnapshot(missingCtaRaw));
const notFoundParity = withHtmlSnapshot(notFoundParityRaw);
const pdpBreadcrumbs = withHtmlSnapshot(pdpBreadcrumbsRaw);
const pdpGalleryRelated = withHtmlSnapshot(pdpGalleryRelatedRaw);
const pictureMissingDims = withHtmlSnapshot(pictureMissingDimsRaw);
const sectionOrderParity = withHtmlSnapshot(sectionOrderParityRaw);
const seoDeepAudit = withHtmlSnapshot(seoDeepAuditRaw);

export interface CheckContext {
  /** Page captures from prod side, across all flows/viewports */
  prodPages: PageCapture[];
  /** Page captures from cand side */
  candPages: PageCapture[];
  /** Full flow captures (carries steps for purchase-journey) */
  prodFlows: FlowCapture[];
  candFlows: FlowCapture[];
  /** Resolved config */
  rc: ParityRc;
  ignore: ParityIgnore;
  /** Output dir for diff artifacts (e.g. heatmap PNGs). Per-run. */
  outDir: string;
  /**
   * Heatmap probes of the run's visual pass, keyed by `PageCapture.screenshotPath`
   * (see `probeFullPage`). Undefined when the visual pass did not run — the
   * visual check reads that as `skipped`, never as a clean comparison.
   */
  visualProbes?: Map<string, CaptureResult>;
  /** Viewports under test */
  viewports: Viewport[];
  /**
   * `--cand-is-production`: cand is the final domain, so staging leniency (see
   * `lib/staging.ts`) is off and noindex on cand is critical again.
   */
  candIsProduction?: boolean;
  /**
   * The migration's contract keeps the source's rendering (`rendering: "as-source"`), so a difference in the
   * servers' HTML is a finding. Undefined = no migration, or one that is free to change it: only reported.
   */
  keepRendering?: boolean;
  /**
   * `--different-product`: the two sides show different products, on every page (`true`) or on these paths. Their
   * texts, prices, images and options are then not differences; what the pages are made of still is. Undefined =
   * read from the pages themselves (`productsDiffer`).
   */
  differentProduct?: boolean | string[];
  /**
   * The migration plan's decisions (`planDecisionRules`): the same rules the score accepts findings by, read by a
   * check that has to leave a decided section out of a figure of its own and say so.
   */
  decisions?: ExpectedDivergence[];
  /**
   * The migration's route allow-list (`.parity/routes.json`). Undefined = unscoped. Checks that
   * follow links or the sitemap narrow their URL set with it; `withRouteScope` bounds the captures.
   */
  scope?: RoutesScope | null;
  /**
   * Addresses of production whose page the plan has as `pending`, and that page (`waitingPaths`). Read by the sitemap
   * comparison. Undefined = no migration, or no such page: nothing waits.
   */
  waitingPaths?: Record<string, string>;
  /** `--block-tags`: no side loaded its tag manager, so what its tags do was not measured (`TAG_CHECKS`). */
  tagsBlocked?: boolean;
  /** What the migration turned off (`.parity/capabilities.json`). Undefined or empty = nothing. */
  capabilitiesOff?: CapabilitiesOff;
  /**
   * Captures of the `--scenario` pass (both sides, each with `scenario` set). Read only by the
   * `scenarios` module: kept out of `prodPages`/`candPages` so a slow-3g capture never reaches a
   * base check. Undefined when no scenario was requested.
   */
  scenarioPages?: PageCapture[];
  /** Scenario ids the run asked for (`--scenario`), so a check can tell "not asked" from "asked, nothing captured". */
  scenarioRequested?: string[];
}

export type Check = (ctx: CheckContext) => Promise<CheckResult> | CheckResult;

export const ALL_CHECKS: Check[] = [
  httpStatusParity,
  consoleErrorsBaseline,
  htmlStructuralDiff,
  metaSeoParity,
  visualRegressionKeyframes,
  purchaseJourneyFlow,
  networkSummaryDelta,
  webVitalsMobile,
  imageLoadingHealth,
  bannerAspectRatio,
  cartRevealModeDivergence,
  lazySectionPresence,
  seoDeepAudit,
  cacheCoverage,
  // Fase 2 — search + cart-interactions + site checks + login
  searchPresence,
  searchAutocomplete,
  searchResults,
  searchNoResults,
  cartInteractionsFlow,
  notFoundParity,
  cookieCepModalCls,
  clickBlockerParity,
  fixedStyleParity,
  firstViewportSsr,
  serverHtmlParity,
  pdpGalleryRelated,
  footerLinksHealth,
  loginFlow,
  pictureMissingDims,
  plpPagination,
  pdpBreadcrumbs,
  plpSorting,
  plpControls,
  datalayerDiff,
  datalayerOnLoad,
  datalayerOnAction,
  spaNavigationFlow,
  serverFnHoverFlood,
  serverfnErrorBody,
  // Gaps found on a content-site run
  faviconParity,
  fontParity,
  contentStructureParity,
  ssrNoJs,
  navLinksHealth,
  // Redirects/3p-scripts/analytics-beacon/section-order gaps
  redirectsParity,
  urlCompatSweep,
  thirdPartyScriptsParity,
  analyticsBeaconParity,
  sectionOrderParity,
  // parity sweep — account-area / adversarial / checkout probes
  sweepFlows,
  // Content, not presence: what a linked page holds, which buttons exist, what the checkout says
  linkTargetContent,
  linkDestination,
  missingCta,
  checkoutPanels,
  a11yStructure,
  // Environment scenarios (`--scenario`): read only `scenarioPages`, skipped without them
  scenarioPageHealth,
  inappArrival,
  slowNetworkUx,
  reducedMotionRespect,
  returningVisit,
];

/**
 * Map of kebab-case check name (as emitted by each check's `CheckResult.name`)
 * to its function. Used by `parity check <name>` (issue #31) to run a single
 * check on demand without going through the full pipeline.
 *
 * Maintained by hand so we don't pay the cost of invoking every check just
 * to read its name. If you add a check to `ALL_CHECKS` above, also register
 * it here.
 */
export const ALL_CHECKS_BY_NAME: Record<string, Check> = {
  "http-status-parity": httpStatusParity,
  "console-errors-baseline": consoleErrorsBaseline,
  "html-structural-diff": htmlStructuralDiff,
  "meta-seo-parity": metaSeoParity,
  "visual-regression-keyframes": visualRegressionKeyframes,
  "purchase-journey-flow": purchaseJourneyFlow,
  "network-summary-delta": networkSummaryDelta,
  "web-vitals-mobile": webVitalsMobile,
  "image-loading-health": imageLoadingHealth,
  "banner-aspect-ratio": bannerAspectRatio,
  "cart-reveal-mode-divergence": cartRevealModeDivergence,
  "lazy-section-presence": lazySectionPresence,
  "seo-deep-audit": seoDeepAudit,
  "cache-coverage": cacheCoverage,
  "search-presence": searchPresence,
  "search-autocomplete": searchAutocomplete,
  "search-results": searchResults,
  "search-no-results": searchNoResults,
  "cart-interactions-flow": cartInteractionsFlow,
  "not-found-parity": notFoundParity,
  "cookie-cep-modal-cls": cookieCepModalCls,
  "click-blocker-parity": clickBlockerParity,
  "fixed-style-parity": fixedStyleParity,
  "first-viewport-ssr": firstViewportSsr,
  "server-html-parity": serverHtmlParity,
  "pdp-gallery-related": pdpGalleryRelated,
  "footer-links-health": footerLinksHealth,
  "login-flow": loginFlow,
  "sweep-flows": sweepFlows,
  "picture-missing-dims": pictureMissingDims,
  "plp-pagination": plpPagination,
  "pdp-breadcrumbs": pdpBreadcrumbs,
  "plp-sorting": plpSorting,
  "plp-controls": plpControls,
  "datalayer-diff": datalayerDiff,
  "datalayer-on-load": datalayerOnLoad,
  "datalayer-on-action": datalayerOnAction,
  "spa-navigation-flow": spaNavigationFlow,
  "serverfn-hover-flood": serverFnHoverFlood,
  "serverfn-error-body": serverfnErrorBody,
  "favicon-parity": faviconParity,
  "font-parity": fontParity,
  "content-structure": contentStructureParity,
  "ssr-no-js": ssrNoJs,
  "nav-links-health": navLinksHealth,
  "redirects-parity": redirectsParity,
  "url-compat-sweep": urlCompatSweep,
  "third-party-scripts-parity": thirdPartyScriptsParity,
  "analytics-beacon-parity": analyticsBeaconParity,
  "section-order-parity": sectionOrderParity,
  "link-target-content": linkTargetContent,
  "link-destination": linkDestination,
  "missing-cta": missingCta,
  "checkout-panels": checkoutPanels,
  "a11y-structure": a11yStructure,
  "scenario-page-health": scenarioPageHealth,
  "inapp-arrival": inappArrival,
  "slow-network-ux": slowNetworkUx,
  "reduced-motion-respect": reducedMotionRespect,
  "returning-visit": returningVisit,
};

const NAME_OF = new Map(Object.entries(ALL_CHECKS_BY_NAME).map(([name, check]) => [check, name]));

/**
 * The result of a check whose capability is off, or undefined when the check applies. Asked BEFORE
 * the guards: one of them would answer first ("outside routes.json") and hide the real reason.
 */
export function excludedByCapability(check: Check, ctx: Pick<CheckContext, "capabilitiesOff">): CheckResult | undefined {
  const name = NAME_OF.get(check);
  const off = name && offOwner(ctx.capabilitiesOff, "checks", name);
  if (!name || !off) return undefined;
  const { capability, reason } = off;
  return {
    name,
    status: "skipped",
    severity: "low",
    durationMs: 0,
    summary: `excluded: ${capability} is off (${reason})`,
    issues: [],
    excluded: { capability, reason },
  };
}

/**
 * What these compare is the requests the tags make: without the container both sides are equally silent, which is no
 * match. Not `datalayer-diff`: the store's own code pushes its events with the container blocked as with it.
 */
const TAG_CHECKS: ReadonlySet<string> = new Set([
  "analytics-beacon-parity",
  "third-party-scripts-parity",
]);

function notMeasuredWithoutTags(check: Check, ctx: CheckContext): CheckResult | undefined {
  const name = NAME_OF.get(check);
  if (!ctx.tagsBlocked || !name || !TAG_CHECKS.has(name)) return undefined;
  return {
    name,
    status: "skipped",
    severity: "low",
    durationMs: 0,
    summary: "not measured: tags were blocked (--block-tags)",
    issues: [],
  };
}

/**
 * Names of checks that REQUIRE flow captures (steps from purchase-journey).
 * `parity check` blocks these — they need to be run via `parity journey`
 * or `parity run --flows purchase-journey` instead.
 */
export const FLOW_DEPENDENT_CHECKS: ReadonlySet<string> = new Set([
  "purchase-journey-flow",
  "cart-reveal-mode-divergence",
  "search-presence",
  "search-autocomplete",
  "search-results",
  "search-no-results",
  "cart-interactions-flow",
  "login-flow",
  "spa-navigation-flow",
  "serverfn-hover-flood",
  "plp-controls",
  "sweep-flows",
  "checkout-panels",
]);

/**
 * Safe accessor for `ALL_CHECKS_BY_NAME`. Cubic flagged that a direct
 * `ALL_CHECKS_BY_NAME[userInput]` resolves prototype keys (e.g.
 * `__proto__`, `toString`) to truthy Object methods, which would bypass
 * the "check not found" branch and crash when called with a CheckContext.
 *
 * `Object.hasOwn` only matches keys WE registered, so unknown / prototype
 * keys correctly fall through to `undefined`.
 */
export function getCheckByName(name: string): Check | undefined {
  if (!Object.hasOwn(ALL_CHECKS_BY_NAME, name)) return undefined;
  return ALL_CHECKS_BY_NAME[name];
}

/**
 * Run every check in parallel and return the results array.
 *
 * Almost every check (~24 of 27) is a pure aggregation over already-
 * captured `PageCapture[]` / `FlowCapture[]` data — string/HTML diffs,
 * regex matches, console-entry filtering. Three issue raw network
 * fetches (`seo-deep-audit`, `footer-links-health`, `plp-pagination`)
 * but those are I/O-bound, not CPU-bound, so they parallelize cleanly
 * with the pure-aggregation checks too. Running them sequentially used
 * ~4.5min of an end-to-end run; in parallel the whole phase is dominated
 * by the slowest single check.
 *
 * `outResults`, if provided, is the SAME array that gets populated as
 * each check completes — callers (e.g. `runCommand`'s shutdown path)
 * hold a reference to it so a SIGINT/timeout mid-pipeline still has
 * access to whatever checks finished before the interrupt. The push
 * happens as each check completes (so a crash keeps what finished), and
 * once the whole set is done the array is reordered IN PLACE to
 * registration order: completion order varies with network timing, and
 * `checks[]`, the issues derived from it and the JSONL stream must not.
 *
 * `checkFilter`, if provided (M3 module selection — `--only`/`--skip`),
 * narrows the check set to run: only checks whose registered name is in
 * the set are invoked, the rest are omitted from the result entirely
 * (not present as "skipped" entries — that's what makes scoped runs
 * lighter/faster, not just quieter). We resolve names via
 * `ALL_CHECKS_BY_NAME`/`getCheckByName` rather than invoking-then-filtering,
 * since a check's `CheckResult.name` is only known after it runs.
 * `undefined` (the default) preserves the full `ALL_CHECKS` behavior.
 */
/**
 * One check, with its own synchronous time. That part runs inside the call and blocks the event
 * loop for every sibling, so it is measured here: `Date.now() - start` taken after an await also
 * contains the synchronous work of every check registered after this one (they all start in the
 * same tick). A check that took 1 ms read as 57 s, and the slowest-checks list pointed at the
 * wrong check.
 */
export async function runCheckTimed(check: Check, ctx: CheckContext): Promise<CheckResult> {
  const excluded = excludedByCapability(check, ctx) ?? notMeasuredWithoutTags(check, ctx);
  if (excluded) return excluded;
  const t0 = performance.now();
  const pending = withRouteScope(withHealthyCand(check))(ctx);
  const syncMs = Math.round(performance.now() - t0);
  const r = await pending;
  // A counting check that was handed no units (no mobile pair under --vitals-pages 0, no listing
  // in --pages) has nothing to judge, and "pass" over zero units is the empty read rendered as a
  // pass. One normalisation here instead of one per check: it is `skipped`, with the counts kept.
  // Units that WERE offered and withheld carry `inconclusive > 0` and stay as the check said.
  const nothingGiven = r.status === "pass" && r.compared === 0 && !r.inconclusive;
  return {
    ...r,
    ...(nothingGiven
      ? { status: "skipped" as const, summary: `nothing compared: no ${r.unit ?? "unit"} to judge` }
      : {}),
    durationMs: r.durationMs || syncMs,
    syncMs,
  };
}

export async function runAllChecks(
  ctx: CheckContext,
  outResults?: CheckResult[],
  checkFilter?: Set<string>,
): Promise<CheckResult[]> {
  const results: CheckResult[] = outResults ?? [];
  // A filter arrives in the caller's order (a Set of names, CLI order); the result order must not.
  const checksToRun = checkFilter
    ? Array.from(checkFilter)
        .map((name) => getCheckByName(name))
        .filter((c): c is Check => c !== undefined)
        .sort((a, b) => ALL_CHECKS.indexOf(a) - ALL_CHECKS.indexOf(b))
    : ALL_CHECKS;
  const rank = new Map<CheckResult, number>();
  const push = (r: CheckResult, i: number) => {
    rank.set(r, i);
    results.push(r);
    stepProgress({ what: "checks", done: rank.size, total: checksToRun.length });
  };
  await Promise.all(
    checksToRun.map(async (check, i) => {
      const start = Date.now();
      try {
        push(await runCheckTimed(check, ctx), i);
      } catch (err) {
        push(
          {
            name: check.name || "anonymous-check",
            status: "fail",
            severity: "medium",
            durationMs: Date.now() - start,
            summary: `check threw: ${(err as Error).message}`,
            issues: [],
          },
          i,
        );
      }
    }),
  );
  // Same array reference (callers hold it); entries a caller pre-seeded have no rank and stay first.
  results.sort((a, b) => (rank.get(a) ?? -1) - (rank.get(b) ?? -1));
  foldMissingListing(results);
  return results;
}

export type { Issue };
