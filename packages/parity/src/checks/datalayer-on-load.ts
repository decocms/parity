import { productsDiffer } from "../diff/product-identity.ts";
import { PARTIAL_CHECKS } from "../scope/capabilities.ts";
import type { CheckResult, DataLayerEvent, Issue } from "../types/schema.ts";
import { ECOMMERCE_EVENTS, byEvent, sev, shapeGaps } from "./datalayer-diff.ts";
import type { CheckContext } from "./index.ts";
import { unitCounts } from "./lib/counts.ts";
import { pairCaptures } from "./lib/pairing.ts";

/**
 * Does each page push the store's own `dataLayer` events when it loads? The container the store already has listens for
 * those names, so a new site that pushes none of them goes silent at the switch and looks perfect before it.
 * `datalayer-diff` asks the same inside a flow; the page loop walks none, so this one reads the page captures.
 *
 * Judged only with the tags blocked: otherwise the container's and its A/B tools' pushes are in the recording too, and
 * those are not the site's to port.
 *
 * Findings, one per page × viewport × event: production pushes it and the candidate never does (`missing`); the
 * candidate's payload has not the keys production's always has (`shape`); production pushes it once and the candidate
 * more (`duplicate`). NOT findings: how many times an event production repeats is pushed (impressions, stock), an event
 * only the candidate has, and an event or key in only one of production's two loads (`dataLayerAgain`).
 *
 * A page not recorded on a side, or that did not answer 2xx, is counted as not judged; with nothing judged the check is
 * `skipped`. Production pushing nothing, read on both sides, is `skipped` too, and the summary says which it was.
 * What a page pushes when a visitor acts on it is `datalayer-on-action`'s.
 */
const name = "datalayer-on-load";

/** One event of a page, over every push of it: `once` = a single push in each load read. */
export interface OnLoadEvent extends DataLayerEvent {
  once: boolean;
}

/** Many pushes of one event as one shape: `every` = what all of them have (production), else what any has. */
export function fold(events: DataLayerEvent[], every: boolean): DataLayerEvent {
  const lists = (of: string[][]) =>
    every
      ? (of[0] ?? []).filter((k) => of.every((l) => l.includes(k)))
      : [...new Set(of.flat())].sort();
  const flag = (of: boolean[]) => (every ? of.every(Boolean) : of.some(Boolean));
  const ecs = events.flatMap((e) => (e.ecommerce ? [e.ecommerce] : []));
  const has = every ? ecs.length === events.length : ecs.length > 0;
  // A push with no item has no item keys to ask for, and does not say that the others need none.
  const withItems = ecs.filter((e) => e.itemCount > 0);
  const counts = ecs.map((e) => e.itemCount);
  return {
    event: events[0]?.event ?? "",
    keys: lists(events.map((e) => e.keys)),
    ...(has
      ? {
          ecommerce: {
            keys: lists(ecs.map((e) => e.keys)),
            itemCount: every ? Math.min(...counts) : Math.max(...counts),
            itemKeys: lists(withItems.map((e) => e.itemKeys)),
            currency: flag(ecs.map((e) => e.currency)),
            value: flag(ecs.map((e) => e.value)),
          },
        }
      : {}),
  };
}

/** What production pushes on a page, every time: with a second load, only what is in both. */
export function steadyEvents(first: DataLayerEvent[], again?: DataLayerEvent[]): OnLoadEvent[] {
  const second = again && byEvent(again);
  return [...byEvent(first)].flatMap(([event, a]) => {
    const b = second ? second.get(event) : [];
    return b
      ? [{ ...fold([...a, ...b], true), once: a.length === 1 && b.length <= 1 }]
      : [];
  });
}

export function describeEvent(e: DataLayerEvent): string {
  const ec = e.ecommerce;
  return [
    `\`${e.event}\``,
    `keys: ${e.keys.join(", ") || "none"}`,
    ...(ec ? [`ecommerce: ${ec.keys.join(", ") || "none"}`] : []),
    ...(ec?.itemKeys.length ? [`each item: ${ec.itemKeys.join(", ")}`] : []),
  ].join("; ");
}

const FIX =
  "Push the same event name with the same keys from the site's own code, once per page view, also on client-side navigation. The format is the store's: changing it is the owner's decision.";

export function datalayerOnLoad(ctx: CheckContext): CheckResult {
  const start = Date.now();
  const off = ctx.capabilitiesOff?.["purchase-journey"];
  const done = (r: Pick<CheckResult, "status" | "summary"> & Partial<CheckResult>): CheckResult => ({
    name,
    severity: "high",
    durationMs: Date.now() - start,
    issues: [],
    ...r,
    ...(off
      ? {
          summary: `${r.summary}; e-commerce events excluded: purchase-journey is off (${off.reason})`,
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
  let silent = 0;
  for (const { prod, cand, key, viewport } of pairCaptures(ctx.prodPages, ctx.candPages).pairs) {
    // An error page pushes what an error page pushes: the status is another check's finding.
    const unread = [prod, cand].flatMap((p) =>
      p.status < 200 || p.status > 299
        ? [`${p.side} answered ${p.status}`]
        : p.dataLayer
          ? []
          : [`${p.side} not recorded`],
    );
    if (!prod.dataLayer || !cand.dataLayer || unread.length) {
      unjudged.push(key);
      why.push(`${key} (${unread.join(", ")})`);
      continue;
    }
    const mine = steadyEvents(prod.dataLayer, prod.dataLayerAgain).filter(
      (e) => !off || !ECOMMERCE_EVENTS.has(e.event),
    );
    if (!mine.length) {
      silent++;
      continue;
    }
    judged.push(key);
    // Two products do not carry the same optional fields: the names still have to be there.
    const products = productsDiffer(
      key.split("::")[0] ?? key,
      prod.html || prod.serverHtml,
      cand.html || cand.serverHtml,
      ctx.differentProduct,
    );
    const theirs = byEvent(cand.dataLayer);
    const file = (kind: string, e: OnLoadEvent, summary: string, details?: string) =>
      issues.push({
        id: `${name}:${kind}:${key}:${e.event}`,
        severity: sev(e.event),
        category: "functional",
        page: key,
        check: name,
        summary: `[${viewport}] ${key.split("::")[0]}: ${summary}`,
        details: [...(details ? [details] : []), `Production pushes ${describeEvent(e)}`].join("\n"),
        suggestedFix: FIX,
      });
    for (const e of mine) {
      const pushed = theirs.get(e.event);
      if (!pushed) {
        file("missing", e, `production pushes \`${e.event}\` to dataLayer on load, cand never does`);
        continue;
      }
      if (e.once && pushed.length > 1)
        file("duplicate", e, `cand pushes \`${e.event}\` ${pushed.length} times on load, production once`);
      const gaps = products ? [] : shapeGaps(e, fold(pushed, false));
      if (gaps.length)
        file("shape", e, `\`${e.event}\` on cand has not the keys production's has`, gaps.join("\n"));
    }
  }

  const counts = unitCounts({ unit: "page-pair", judged, unjudged, issues });
  const notRead = unjudged.length
    ? `${unjudged.length} page view(s) not judged: ${why.slice(0, 5).join("; ")}${why.length > 5 ? "; …" : ""}`
    : "";
  const quiet = silent ? `production pushes no event of its own, or none on every load, on ${silent} page view(s)` : "";
  if (!judged.length)
    return done({
      status: "skipped",
      summary: `nothing to compare: ${[quiet, notRead].filter(Boolean).join("; ") || "no prod x cand page pairs"}`,
      ...counts,
    });
  return done({
    status: issues.some((i) => i.severity === "high") ? "fail" : issues.length ? "warn" : "pass",
    summary: [
      `${judged.length} page view(s) compared, ${issues.length} dataLayer finding(s)`,
      quiet,
      notRead,
    ]
      .filter(Boolean)
      .join("; "),
    issues,
    ...counts,
  });
}
