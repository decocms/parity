import { PARTIAL_CHECKS } from "../scope/capabilities.ts";
import type { CheckResult, DataLayerEvent, Issue, StepCapture } from "../types/schema.ts";
import type { CheckContext } from "./index.ts";
import { unitCounts } from "./lib/counts.ts";
import { findFlow } from "./lib/flow-pairing.ts";
import { isCandOnLoopbackHost } from "./lib/staging.ts";

/**
 * Per flow step, do the same dataLayer events fire on cand as on prod, with the same payload
 * SHAPE? The recording (`engine/datalayer.ts`) keeps event names and key sets only, so the
 * comparison is structural on purpose: prices, ids of another catalog, timestamps and GTM ids
 * legitimately differ between a store and its migration and are never read.
 *
 * Findings, all keyed (viewport, flow, step, event):
 *  - an event prod pushed and cand did not: `missing`;
 *  - cand pushed an event more times than prod: `duplicate` (a double page_view doubles
 *    sessions in analytics);
 *  - a pair of the same event whose cand payload lacks keys prod has, ecommerce keys prod has,
 *    item keys prod has, currency or value prod carries, or has no items where prod has some:
 *    `shape`. A different item COUNT above zero is not a finding (different listings/catalogs).
 * Ecommerce events rank high (they feed revenue reporting), the rest medium.
 *
 * NEVER A PASS WHEN NOTHING WAS COMPARED. A step is judged only when it ran (`ok`) on both
 * sides and at least one side pushed something. A step that did not run on a side, or a cand
 * that never pushed anything while prod did, is `inconclusive`, not a pass: events are pushed
 * by a tag manager that a dev server usually does not load, so cand-absent on a loopback host is
 * downgraded. No dataLayer observed anywhere is `skipped`.
 */
export const ECOMMERCE_EVENTS = new Set([
  "view_item_list",
  "view_item",
  "select_item",
  "add_to_cart",
  "remove_from_cart",
  "view_cart",
  "begin_checkout",
  "add_shipping_info",
  "add_payment_info",
  "purchase",
  "add_to_wishlist",
  "search",
  "view_search_results",
]);

export const sev = (event: string): Issue["severity"] => (ECOMMERCE_EVENTS.has(event) ? "high" : "medium");
const name = "datalayer-diff";

export function datalayerDiff(ctx: CheckContext): CheckResult {
  const start = Date.now();
  // With the purchase journey off only its events are left out: page_view and friends matter anywhere.
  const commerceOff = ctx.capabilitiesOff?.["purchase-journey"];
  const eventsOf = (s: StepCapture): DataLayerEvent[] =>
    (s.dataLayer ?? []).filter((e) => !commerceOff || !ECOMMERCE_EVENTS.has(e.event));
  const done = (
    r: Partial<CheckResult> & Pick<CheckResult, "status" | "summary">,
  ): CheckResult => {
    const summary = ctx.tagsBlocked
      ? `${r.summary}; events pushed by the tags themselves were not measured (--block-tags)`
      : r.summary;
    return {
      name,
      severity: "high",
      durationMs: Date.now() - start,
      issues: [],
      ...r,
      // The container's own `gtm.*` events are in no recording (`engine/datalayer.ts` drops them), blocked or not.
      ...(ctx.tagsBlocked ? { summary } : {}),
      ...(commerceOff
        ? {
            summary: `${summary}; e-commerce events excluded: purchase-journey is off (${commerceOff.reason})`,
            excluded: { capability: "purchase-journey", reason: commerceOff.reason, part: PARTIAL_CHECKS["purchase-journey"].part },
          }
        : {}),
    };
  };
  if (ctx.prodFlows.length === 0 || ctx.candFlows.length === 0) {
    return done({ status: "skipped", summary: "needs a prod and a cand flow capture to compare" });
  }
  const anyEvents = [...ctx.prodFlows, ...ctx.candFlows].some((f) =>
    f.steps?.some((s) => eventsOf(s).length > 0),
  );
  if (!anyEvents) {
    return done({
      status: "skipped",
      summary: `nothing compared: no ${commerceOff ? "other " : ""}dataLayer push was observed on either side`,
    });
  }

  const devServer = isCandOnLoopbackHost(ctx.prodPages, ctx.candPages, ctx.candIsProduction);
  const issues: Issue[] = [];
  const judged: string[] = [];
  const unjudged: string[] = [];
  // Flows that expose no step events (homepage, pdp) record no per-step pushes: said out loud,
  // never silently counted as "nothing to compare".
  const notCovered = new Set<string>();
  // Flows cut short by their deadline: attribution is partial, so never judged.
  const unknown = new Set<string>();

  for (const viewport of ctx.viewports) {
    for (const flowName of new Set(ctx.prodFlows.map((f) => f.flow))) {
      const prodFlow = findFlow(ctx.prodFlows, flowName, viewport);
      const candFlow = findFlow(ctx.candFlows, flowName, viewport);
      if (!prodFlow || !candFlow) continue;
      // Either side: a flow whose pushes could not be attributed per step on ONE side makes every
      // comparison against the other side a guess. `true` is the only judged state; false (no
      // step events) and unset (a deadline cut the flow, coverage unknown) are both inconclusive.
      if (!prodFlow.steps?.length || !candFlow.steps?.length) {
        notCovered.add(flowName);
        continue;
      }
      if (prodFlow.dataLayerCovered !== true || candFlow.dataLayerCovered !== true) {
        (prodFlow.dataLayerCovered === undefined || candFlow.dataLayerCovered === undefined
          ? unknown
          : notCovered
        ).add(flowName);
        unjudged.push(`${viewport}/${flowName}`);
        continue;
      }
      const candPushedAny = candFlow.steps?.some((s) => (s.dataLayer?.length ?? 0) > 0) ?? false;
      for (const p of prodFlow.steps ?? []) {
        const prodEvents = eventsOf(p);
        if (prodEvents.length === 0) continue;
        const c = candFlow.steps?.find((s) => s.name === p.name);
        const unit = `${viewport}/${flowName}/${p.name.replaceAll(":", "-")}`;
        const page = `${viewport} ${flowName} > ${p.name}`;
        if (p.status !== "ok" || !c || c.status !== "ok") {
          unjudged.push(unit);
          continue;
        }
        const candEvents = eventsOf(c);
        if (!candPushedAny) {
          // Cand has no dataLayer traffic at all: one cause (tag manager not wired), one finding
          // per flow, attached to the first step so the count does not multiply. Every OTHER
          // step of the flow is unjudged, and on a dev server so is the first: a step that
          // carries no finding must not count as passed, and an inconclusive finding must not
          // leave its step passing either.
          const first = !issues.some((i) =>
            i.id.startsWith(`${name}:absent:${viewport}/${flowName}/`),
          );
          if (!first || devServer) unjudged.push(unit);
          else judged.push(unit);
          if (first) {
            issues.push({
              id: `${name}:absent:${unit}:all`,
              severity: devServer ? "low" : "high",
              ...(devServer ? { inconclusive: true } : {}),
              category: "network",
              page,
              check: name,
              summary: `[${viewport}] ${flowName}: cand never pushed a dataLayer event; prod pushed ${[...new Set(prodEvents.map((e) => e.event))].join(", ")} at "${p.name}"`,
              details: devServer
                ? "cand is a local dev server, where the tag manager is usually not loaded on purpose: informational. Recheck on a preview host."
                : "No analytics event reaches the dataLayer on cand in this flow: the tag manager or the site's own tracking is not wired.",
              suggestedFix: "Wire the tracking (container id, event pushes) on cand.",
            });
          }
          continue;
        }
        judged.push(unit);
        for (const issue of compareStep(prodEvents, candEvents, unit, page, p, c))
          issues.push(issue);
      }
    }
  }

  const counts = unitCounts({
    unit: "step",
    judged,
    unjudged,
    issues,
    unitOf: (i) => i.id.split(":")[2],
  });
  const live = issues.filter((i) => !i.inconclusive);
  const compared = counts.compared ?? 0;
  const status: CheckResult["status"] = live.some((i) => i.severity === "high")
    ? "fail"
    : live.length > 0
      ? "warn"
      : compared === 0
        ? "skipped"
        : "pass";
  const coverage = notCovered.size
    ? `; not covered (flow has no step events): ${[...notCovered].join(", ")}`
    : "";
  const aborted = unknown.size
    ? `; coverage unknown (flow aborted by its deadline): ${[...unknown].join(", ")}`
    : "";
  return done({
    status,
    summary:
      (compared === 0 && live.length === 0
        ? "nothing compared: the steps that pushed events did not run on both sides"
        : `${compared} step(s) compared, ${live.length} dataLayer finding(s)${
            counts.inconclusive ? `, ${counts.inconclusive} not judgeable` : ""
          }`) +
      coverage +
      aborted,
    issues,
    ...counts,
  });
}

function compareStep(
  prod: DataLayerEvent[],
  cand: DataLayerEvent[],
  unit: string,
  page: string,
  p: StepCapture,
  c: StepCapture,
): Issue[] {
  const out: Issue[] = [];
  const evidence = [
    ...(p.screenshotPath
      ? [{ kind: "screenshot" as const, path: p.screenshotPath, label: "prod" }]
      : []),
    ...(c.screenshotPath
      ? [{ kind: "screenshot" as const, path: c.screenshotPath, label: "cand" }]
      : []),
  ];
  const mk = (kind: string, event: string, summary: string, details?: string): Issue => ({
    id: `${name}:${kind}:${unit}:${event}`,
    severity: sev(event),
    category: "network",
    page,
    check: name,
    summary,
    ...(details ? { details } : {}),
    ...(evidence.length ? { evidence } : {}),
    suggestedFix: "Push the event from the same user action with the same payload keys as prod.",
  });
  const cm = byEvent(cand);
  for (const [event, pe] of byEvent(prod)) {
    const ce = cm.get(event) ?? [];
    if (ce.length === 0) {
      out.push(
        mk(
          "missing",
          event,
          `${page}: \`${event}\` fired on prod (${pe.length}x) but never on cand`,
        ),
      );
      continue;
    }
    if (ce.length > pe.length) {
      out.push(
        mk(
          "duplicate",
          event,
          `${page}: \`${event}\` fired ${ce.length}x on cand against ${pe.length}x on prod`,
        ),
      );
    }
    const gaps = pe[0] && ce[0] ? shapeGaps(pe[0], ce[0]) : [];
    if (gaps.length > 0) {
      out.push(
        mk(
          "shape",
          event,
          `${page}: \`${event}\` payload on cand differs from prod`,
          gaps.join("\n"),
        ),
      );
    }
  }
  return out;
}

export function byEvent(xs: DataLayerEvent[]): Map<string, DataLayerEvent[]> {
  const m = new Map<string, DataLayerEvent[]>();
  for (const e of xs) m.set(e.event, [...(m.get(e.event) ?? []), e]);
  return m;
}

export function shapeGaps(prod: DataLayerEvent, cand: DataLayerEvent): string[] {
  const gaps: string[] = [];
  const lacking = (a: string[], b: string[]) => a.filter((k) => !b.includes(k));
  const topKeys = lacking(prod.keys, cand.keys);
  if (topKeys.length) gaps.push(`payload keys missing on cand: ${topKeys.join(", ")}`);
  const pe = prod.ecommerce;
  if (!pe) return gaps;
  const ce = cand.ecommerce;
  if (!ce) return [...gaps, "prod carries an ecommerce object, cand has none"];
  const ek = lacking(pe.keys, ce.keys);
  if (ek.length) gaps.push(`ecommerce keys missing on cand: ${ek.join(", ")}`);
  if (pe.itemCount > 0 && ce.itemCount === 0) gaps.push("cand has no items, prod has some");
  const ik = ce.itemCount > 0 ? lacking(pe.itemKeys, ce.itemKeys) : [];
  if (ik.length) gaps.push(`item keys missing on cand: ${ik.join(", ")}`);
  if (pe.currency && !ce.currency) gaps.push("currency present on prod, absent on cand");
  if (pe.value && !ce.value) gaps.push("value present on prod, absent on cand");
  return gaps;
}
