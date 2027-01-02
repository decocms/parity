import { productsDiffer } from "../diff/product-identity.ts";
import { PARTIAL_CHECKS } from "../scope/capabilities.ts";
import type { CheckResult, DataLayerAction, DataLayerEvent, Issue, PageCapture } from "../types/schema.ts";
import { ECOMMERCE_EVENTS, byEvent, sev, shapeGaps } from "./datalayer-diff.ts";
import { type OnLoadEvent, describeEvent, fold, steadyEvents } from "./datalayer-on-load.ts";
import type { CheckContext } from "./index.ts";
import { unitCounts } from "./lib/counts.ts";
import { pairCaptures } from "./lib/pairing.ts";

/**
 * Does each page push the store's own `dataLayer` events when a visitor acts on it: a product clicked in a list, a
 * variant chosen, the buy button, the cart (#1265)? Apart from `datalayer-on-load` because its unit is the action, and
 * it has an answer that one has not: the action could not be made.
 *
 * Production's side is in the recording (`engine/datalayer-actions.ts`), the candidate's comes from the same clicks.
 *
 * Findings, per page × viewport × action × event, as on load: `missing`, `duplicate`, `shape`. An action production's
 * recording has an event for and the candidate could not make is `inconclusive` with the reason: whether the button
 * exists is another check's finding. An action production never recorded, or that pushes nothing there, is not judged
 * and the summary says so.
 *
 * NOT findings: an event in only one of production's two loads; one that production pushes more than once when the page
 * loads (an impression by a carousel that moves: it repeats by itself, with no action; one pushed once on load and again
 * by the action, as a product view by a variant, is judged); the cart's event pushed already by the buy button
 * (the cart opens by itself on one side and by a click on the other); item keys of a clicked product, as the two lists
 * may show different ones.
 */
const name = "datalayer-on-action";

/** The action in words: for a finding, and for the brief of who ports the button. */
export const WHEN: Record<DataLayerAction, string> = {
  "product-click": "when a product in the list is clicked",
  variant: "when a variant of the product is chosen",
  buy: "when the buy button is pressed",
  cart: "when the cart is opened",
};

/** Actions whose events are one visitor's gesture on some stores, so an event may be in either. */
const SAME_GESTURE: readonly DataLayerAction[] = ["buy", "cart"];

export interface SteadyAction {
  action: DataLayerAction;
  events: OnLoadEvent[];
}

/** What each action production made pushes every time. An action it could not make is not in the list. */
export function steadyActions(
  p: Pick<PageCapture, "dataLayer" | "dataLayerAgain" | "dataLayerActions" | "dataLayerActionsAgain">,
): SteadyAction[] {
  const repeats = new Set(
    [p.dataLayer, p.dataLayerAgain].flatMap((load) =>
      (load ?? []).map((e) => e.event).filter((name, i, all) => all.indexOf(name) !== i),
    ),
  );
  return (p.dataLayerActions ?? [])
    .filter((a) => a.done)
    .map(({ action, dataLayer }) => {
      const again = p.dataLayerActionsAgain?.find((a) => a.action === action && a.done);
      return {
        action,
        events: steadyEvents(dataLayer, again?.dataLayer).filter((e) => !repeats.has(e.event)),
      };
    });
}

const noItems = (e: OnLoadEvent): DataLayerEvent =>
  e.ecommerce ? { ...e, ecommerce: { ...e.ecommerce, itemKeys: [] } } : e;

export function datalayerOnAction(ctx: CheckContext): CheckResult {
  const start = Date.now();
  const off = ctx.capabilitiesOff?.["purchase-journey"];
  const done = (r: Pick<CheckResult, "status" | "summary"> & Partial<CheckResult>): CheckResult => ({
    ...{ name, severity: "high", durationMs: Date.now() - start, issues: [], ...r },
    ...(off
      ? {
          summary: `${r.summary}; buying and e-commerce events excluded: purchase-journey is off (${off.reason})`,
          excluded: {
            capability: "purchase-journey",
            reason: off.reason,
            part: PARTIAL_CHECKS["purchase-journey"].part,
          },
        }
      : {}),
  });
  if (!ctx.tagsBlocked)
    return done({
      status: "skipped",
      summary:
        "not measured: the tags were not blocked (--block-tags), so what they push is mixed with the site's own events",
    });

  const issues: Issue[] = [];
  const judged: string[] = [];
  const unjudged: string[] = [];
  const why: string[] = [];
  const unitOf = new Map<Issue, string>();
  for (const { prod, cand, key, viewport } of pairCaptures(ctx.prodPages, ctx.candPages).pairs) {
    if (!prod.dataLayerActions) {
      why.push(`${key} (production's actions were not recorded)`);
      continue;
    }
    for (const a of prod.dataLayerActions)
      if (!a.done && !(off && SAME_GESTURE.includes(a.action)))
        why.push(`${key} ${a.action} (not recorded on production: ${a.reason ?? "no reason kept"})`);
    for (const { action, events } of steadyActions(prod)) {
      if (off && SAME_GESTURE.includes(action)) continue;
      const mine = events.filter((e) => !off || !ECOMMERCE_EVENTS.has(e.event));
      if (!mine.length) {
        why.push(`${key} ${action} (production pushes nothing of its own, or not every time)`);
        continue;
      }
      const unit = `${key}:${action}`;
      const where = `[${viewport}] ${key.split("::")[0]}`;
      const file = (kind: string, severity: Issue["severity"], summary: string, more: Partial<Issue>) => {
        const issue: Issue = {
          ...{ id: `${name}:${kind}:${unit}`, severity, category: "functional", page: key, check: name },
          ...{ summary: `${where}: ${summary}`, ...more },
        };
        unitOf.set(issue, unit);
        issues.push(issue);
      };
      const made = cand.dataLayerActions?.find((a) => a.action === action);
      if (!made?.done) {
        unjudged.push(unit);
        // An error page, and a capture the probe did not run on, are not the button's doing.
        if (!made) {
          const answered = cand.status >= 200 && cand.status < 300;
          why.push(`${unit} (cand ${answered ? "was not probed" : `answered ${cand.status}`})`);
          continue;
        }
        file("not-made", "low", `what cand pushes ${WHEN[action]} could not be measured: ${made.reason}`, {
          inconclusive: true,
          details: mine.map((e) => `Production pushes ${describeEvent(e)}`).join("\n"),
        });
        continue;
      }
      judged.push(unit);
      const differ = productsDiffer(
        key.split("::")[0] ?? key,
        prod.html || prod.serverHtml,
        cand.html || cand.serverHtml,
        ctx.differentProduct,
      );
      const gesture = SAME_GESTURE.includes(action) ? SAME_GESTURE : [action];
      const theirs = byEvent(
        (cand.dataLayerActions ?? []).filter((a) => gesture.includes(a.action)).flatMap((a) => a.dataLayer),
      );
      for (const e of mine) {
        const event = (kind: string, summary: string, details?: string) =>
          file(kind, sev(e.event), summary, {
            id: `${name}:${kind}:${unit}:${e.event}`,
            details: [...(details ? [details] : []), `Production pushes ${describeEvent(e)}`].join("\n"),
            suggestedFix: `Push the same event name with the same keys from the site's own code ${WHEN[action]}, once each time, before the page is left. The format is the store's: changing it is the owner's decision.`,
          });
        const pushed = theirs.get(e.event);
        if (!pushed) {
          event("missing", `production pushes \`${e.event}\` to dataLayer ${WHEN[action]}, cand does not`);
          continue;
        }
        const times = made.dataLayer.filter((x) => x.event === e.event).length;
        if (e.once && times > 1)
          event("duplicate", `cand pushes \`${e.event}\` ${times} times ${WHEN[action]}, production once`);
        const asked = action === "product-click" ? noItems(e) : e;
        const gaps = differ ? [] : shapeGaps(asked, fold(pushed, false));
        if (gaps.length)
          event("shape", `\`${e.event}\`, pushed ${WHEN[action]}, has not the keys production's has`, gaps.join("\n"));
      }
    }
  }

  const counts = unitCounts({ unit: "action", judged, unjudged, issues, unitOf: (i) => unitOf.get(i) });
  const live = issues.filter((i) => !i.inconclusive);
  const left = why.length
    ? `not judged: ${why.slice(0, 5).join("; ")}${why.length > 5 ? `; and ${why.length - 5} more` : ""}`
    : "";
  const notMade = issues.length - live.length;
  const could = notMade ? `${notMade} action(s) could not be made on cand` : "";
  return done({
    status: live.some((i) => i.severity === "high")
      ? "fail"
      : live.length
        ? "warn"
        : judged.length
          ? "pass"
          : "skipped",
    summary: [
      judged.length
        ? `${judged.length} action(s) compared, ${live.length} dataLayer finding(s)`
        : "nothing compared",
      could,
      left || (judged.length || could ? "" : "no prod x cand page pairs"),
    ]
      .filter(Boolean)
      .join("; "),
    issues,
    ...counts,
  });
}
