import type { CheckResult, FlowCapture, Issue } from "../types/schema.ts";
import type { CheckContext } from "./index.ts";
import { unitCounts } from "./lib/counts.ts";
import { findFlow, findStep, isSingleSite } from "./lib/flow-pairing.ts";
import {
  FILTER_STEP,
  type FilterState,
  SORT_STEP,
  type SortRead,
  priceInversions,
  readFilter,
  readSort,
  sortRootCauseOf,
} from "./lib/plp-controls.ts";
import { urlPageKey } from "./lib/pairing.ts";
import { looksLikePlpUrl } from "./plp-pagination.ts";
import { TOLERANCES } from "./tolerances.ts";

const T = TOLERANCES.plpControls;

type Control = "filters" | "sort";
type Verdict =
  | { kind: "clean" }
  | { kind: "inconclusive"; reason: string }
  | { kind: "issue"; id: string; severity: Issue["severity"]; summary: string; details?: string };

/**
 * Do the listing controls DO anything on the candidate where they do on prod?
 *
 * Reads the `open-filters` and `apply-sort` steps of the `plp` flow (the browser presses the
 * controls; this is a pure function of what it recorded, so `replay` and `--golden` judge it too).
 * The defect class is a control that renders, takes the click and changes nothing a shopper can
 * use: every static check is green on it (the markup is there, the request is 200) and the
 * fetch-based `plp-sorting` cannot judge a client-rendered listing at all.
 *
 * SEVERITY. A control that does nothing is high, the rank `click-blocker-parity` gives a layer that
 * swallows clicks and `cart-interactions-flow` gives an interaction prod completes and cand does
 * not (critical there only for the steps that end a purchase). Filtering and sorting do not end
 * one: search, categories and the grid itself still work, so not critical. A control that is
 * missing on cand, or a price sort that reorders but not by price, is medium.
 *
 * FILTERS (per viewport; a side is visible / opens / dead / blocked / missing / unknown):
 *  - prod visible or opens, cand dead -> high; cand missing -> medium;
 *  - cand blocked (something else took the click: a consent banner, an overlay) -> medium and
 *    worded as a blocked click: the filter itself was not judged;
 *  - prod's own control missing, dead, blocked or never run -> inconclusive, never a pass;
 *  - a sidebar on one side and a drawer on the other, or two drawers with different markup -> clean
 *    (what is compared is "something usable shows up", not its DOM).
 *
 * SORT (the step picks a price option when there is one, never the current option):
 *  - prod reorders the first N products, cand's control took the input and the order is the same
 *    -> high, whether or not its URL and label moved (they usually did: that is the defect);
 *  - both reorder, prod's visible prices are in order and cand's are not -> medium;
 *  - order compared as the INTERSECTION of the two reads: an infinite-scroll list that slid
 *    between reads (relative order kept) is `shifted`, inconclusive, never "sorted" nor "unsorted";
 *  - prod's own sort not reacting, a list under 2 products, or a shifted list -> inconclusive;
 *  - a full navigation on prod against a client-side sort on cand is not a difference: only the
 *    resulting order is compared.
 *
 * SINGLE-SITE (`parity e2e`): the absolute criteria on the one side that exists: a trigger that
 * took the click and opened nothing; a price sort that did not reorder (unless the list was already
 * in that order) or whose prices are not monotonic. A missing control is not a defect on its own.
 *
 * No flow, or no listing page visited, or nothing judgeable on either side: `skipped` with the
 * reason, never `pass`.
 */
export function plpControls(ctx: CheckContext): CheckResult {
  const start = Date.now();
  const hasFlow = [...ctx.prodFlows, ...ctx.candFlows].some((f) => f.flow === "plp");
  if (!hasFlow) {
    return {
      name: "plp-controls",
      status: "skipped",
      severity: "high",
      durationMs: Date.now() - start,
      summary: "the plp flow was not part of this run, so no listing control was pressed",
      issues: [],
    };
  }

  const single = isSingleSite(ctx.prodFlows, ctx.candFlows);
  const issues: Issue[] = [];
  const judged: string[] = [];
  const reasons = new Set<string>();

  for (const viewport of ctx.viewports) {
    const prodFlow = findFlow(ctx.prodFlows, "plp", viewport);
    const candFlow = findFlow(ctx.candFlows, "plp", viewport);
    if (!prodFlow && !candFlow) continue;
    const page = urlPageKey(listingUrl(prodFlow ?? candFlow), viewport);

    for (const control of ["filters", "sort"] as const) {
      const unit = `${viewport}:${control}`;
      const step = control === "filters" ? FILTER_STEP : SORT_STEP;
      const p = findStep(prodFlow, step);
      const c = findStep(candFlow, step);
      judged.push(unit);
      const v = single
        ? judgeSingle(control, prodFlow ? p : c, prodFlow ? "prod" : "cand")
        : !prodFlow || !candFlow
          ? ({
              kind: "inconclusive",
              reason: `the plp flow has no capture on ${!prodFlow ? "prod" : "cand"} for ${viewport}`,
            } as Verdict)
          : judgePair(control, p, c);
      if (v.kind === "clean") continue;
      if (v.kind === "inconclusive") {
        reasons.add(v.reason);
        issues.push({
          id: `plp-controls:${viewport}:${control}:inconclusive`,
          severity: "low",
          inconclusive: true,
          category: "functional",
          page,
          check: "plp-controls",
          summary: `[${viewport}] ${control}: not compared (${v.reason})`,
          details:
            "A control that could not be judged on a side is not a pass: absence of a reaction is only a finding when the other side proves the reaction is possible.",
        });
        continue;
      }
      issues.push({
        id: `plp-controls:${viewport}:${control}:${v.id}`,
        severity: v.severity,
        category: "functional",
        page,
        check: "plp-controls",
        summary: `[${viewport}] ${v.summary}`,
        ...(v.details ? { details: v.details } : {}),
        // plp-sorting (server HTML) can file its own "same order for every option" on this listing:
        // one defect, so the report folds them.
        ...(control === "sort" && v.id === "no-reorder"
          ? { rootCause: sortRootCauseOf(listingUrl(prodFlow ?? candFlow)) }
          : {}),
      });
    }
  }

  const counts = unitCounts({
    unit: "control",
    judged,
    issues,
    // plp-controls:<viewport>:<control>:<kind> -> "<viewport>:<control>"
    unitOf: (i) => i.id.split(":").slice(1, 3).join(":"),
  });
  const compared = counts.compared ?? 0;
  const live = issues.filter((i) => !i.inconclusive);
  const status: CheckResult["status"] = live.some(
    (i) => i.severity === "high" || i.severity === "critical",
  )
    ? "fail"
    : live.length > 0
      ? "warn"
      : compared === 0
        ? "skipped"
        : "pass";
  const summary =
    compared === 0 && live.length === 0
      ? `nothing compared: ${[...reasons].slice(0, 3).join("; ") || "no listing control was recorded"}`
      : `${compared} control(s) compared, ${live.length} finding(s)${
          counts.inconclusive ? `, ${counts.inconclusive} not judgeable` : ""
        }${single ? " (single-site: absolute criteria)" : ""}`;
  return {
    name: "plp-controls",
    status,
    severity: "high",
    durationMs: Date.now() - start,
    summary,
    issues,
    ...counts,
  };
}

function listingUrl(flow: FlowCapture | undefined): string {
  return flow?.pages.find((p) => looksLikePlpUrl(p.url))?.url ?? flow?.pages[0]?.url ?? "";
}

const show = (ids: string[]) => (ids.length ? ids.join(", ") : "(none)");

function judgePair(
  control: Control,
  p: Parameters<typeof readFilter>[0],
  c: Parameters<typeof readFilter>[0],
): Verdict {
  return control === "filters"
    ? judgeFilters(readFilter(p), readFilter(c))
    : judgeSort(readSort(p), readSort(c));
}

function judgeFilters(
  p: { state: FilterState; why: string },
  c: { state: FilterState; why: string },
): Verdict {
  if (p.state === "missing" || p.state === "unknown")
    return { kind: "inconclusive", reason: `prod: ${p.why}` };
  if (p.state === "dead" || p.state === "blocked")
    return { kind: "inconclusive", reason: `prod's own filter trigger does not react (${p.why})` };
  switch (c.state) {
    case "visible":
    case "opens":
      return { kind: "clean" };
    case "dead":
      return {
        kind: "issue",
        id: "dead-control",
        severity: "high",
        summary: `the filter trigger does nothing on cand: prod ${p.state === "opens" ? `opens ${p.why}` : "shows the filters"}, cand's click opens no dialog, panel or facet list`,
        details: `prod: ${p.state} (${p.why})\ncand: the trigger took the click and nothing opened`,
      };
    case "blocked":
      return {
        kind: "issue",
        id: "blocked-click",
        severity: "medium",
        summary: `the click on the filter trigger is intercepted on cand (${c.why}) and not on prod: the filter itself was not judged`,
        details:
          "A consent banner or overlay covers the trigger; dismiss it and re-run to judge the control.",
      };
    case "missing":
      return {
        kind: "issue",
        id: "control-missing",
        severity: "medium",
        summary: `filter control missing on cand (no trigger, no visible facets); prod has one (${p.state})`,
      };
    default:
      return { kind: "inconclusive", reason: `cand: ${c.why}` };
  }
}

/** Both sides reorder; only the price order can still differ. */
function priceVerdict(p: SortRead, c: SortRead): Verdict {
  if (!p.isPrice || !c.isPrice || !p.direction || !c.direction) return { kind: "clean" };
  const pi = priceInversions(p.pricesAfter, p.direction);
  const ci = priceInversions(c.pricesAfter, c.direction);
  const min = T.minPricedItems.value;
  if (pi.judged < min || ci.judged < min) return { kind: "clean" };
  if (
    pi.inversions <= T.priceInversionsAllowed.value &&
    ci.inversions > T.priceInversionsAllowed.value
  ) {
    return {
      kind: "issue",
      id: "price-order",
      severity: "medium",
      summary: `the "${c.direction === "asc" ? "lowest" : "highest"} price" sort reorders on cand but its prices are not in order (${ci.inversions} of ${ci.judged - 1} adjacent pairs out of order; prod ${pi.inversions})`,
      details: `cand prices after the sort: ${c.pricesAfter.join(", ")}\nprod prices after the sort: ${p.pricesAfter.join(", ")}`,
    };
  }
  return { kind: "clean" };
}

function judgeSort(p: SortRead, c: SortRead): Verdict {
  if (p.state !== "reacts")
    return {
      kind: "inconclusive",
      reason:
        p.state === "dead" || p.state === "unchanged" || p.state === "shifted"
          ? `prod's own sort does not demonstrably reorder (${p.why})`
          : `prod: ${p.why}`,
    };
  switch (c.state) {
    case "reacts":
      return priceVerdict(p, c);
    case "dead":
    case "unchanged":
      return {
        kind: "issue",
        id: "no-reorder",
        severity: "high",
        summary:
          c.state === "unchanged"
            ? "choosing a sort option changes cand's URL or label but not the product order; prod reorders"
            : "the sort control does nothing on cand (no URL, label or order change); prod reorders",
        details: `first products on prod before: ${show(p.before)}\nfirst products on prod after:  ${show(p.after)}\nfirst products on cand before: ${show(c.before)}\nfirst products on cand after:  ${show(c.after)}\ncand url changed: ${c.urlChanged}, label changed: ${c.labelChanged}`,
      };
    case "blocked":
      return {
        kind: "issue",
        id: "blocked-click",
        severity: "medium",
        summary: `the click on the sort control is intercepted on cand (${c.why}) and not on prod: the sort itself was not judged`,
      };
    case "missing":
      return {
        kind: "issue",
        id: "control-missing",
        severity: "medium",
        summary: "sort control missing on cand; prod has one",
      };
    default:
      return { kind: "inconclusive", reason: `cand: ${c.why}` };
  }
}

function judgeSingle(
  control: Control,
  step: Parameters<typeof readFilter>[0],
  side: "prod" | "cand",
): Verdict {
  if (control === "filters") {
    const f = readFilter(step);
    if (f.state === "dead")
      return {
        kind: "issue",
        id: "dead-control",
        severity: "high",
        summary: `the filter trigger does nothing on ${side}: the click opens no dialog, panel or facet list`,
      };
    if (f.state === "visible" || f.state === "opens") return { kind: "clean" };
    return { kind: "inconclusive", reason: f.why };
  }
  const s = readSort(step);
  if (s.state === "dead" || s.state === "unchanged") {
    if (!s.isPrice || !s.direction)
      return {
        kind: "inconclusive",
        reason: "no price sort option: the effect of the sort is not verifiable",
      };
    const already = priceInversions(s.pricesBefore, s.direction);
    if (already.judged >= T.minPricedItems.value && already.inversions === 0)
      return { kind: "inconclusive", reason: "the list was already in the chosen price order" };
    return {
      kind: "issue",
      id: "no-reorder",
      severity: "high",
      summary: `choosing the price sort leaves the product order unchanged on ${side}${s.urlChanged || s.labelChanged ? " (URL or label changed)" : ""}`,
      details: `first products before: ${show(s.before)}\nfirst products after:  ${show(s.after)}`,
    };
  }
  if (s.state === "reacts") {
    if (s.isPrice && s.direction) {
      const r = priceInversions(s.pricesAfter, s.direction);
      if (r.judged >= T.minPricedItems.value && r.inversions > T.priceInversionsAllowed.value)
        return {
          kind: "issue",
          id: "price-order",
          severity: "medium",
          summary: `the price sort reorders on ${side} but its prices are not in order (${r.inversions} of ${r.judged - 1} adjacent pairs out of order)`,
          details: `prices after the sort: ${s.pricesAfter.join(", ")}`,
        };
    }
    return { kind: "clean" };
  }
  return { kind: "inconclusive", reason: s.why };
}
