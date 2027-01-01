import type { CheckResult, Issue } from "../types/schema.ts";
import type { CheckContext } from "./index.ts";
import { unitCounts } from "./lib/counts.ts";
import { urlPageKey } from "./lib/pairing.ts";
import { sortRootCauseOf } from "./lib/plp-controls.ts";
import {
  discoverSortQueries,
  extractOrderedProductHrefs,
  noProductLinksWhy,
  sortOrderChanged,
} from "./lib/plp-sort-order.ts";
import { probeTimeoutMs } from "./lib/probe-timeout.ts";
import { resolvePlpUrl } from "./plp-pagination.ts";

/**
 * PLP sort parity — fetch-based, no Playwright (mirrors `plp-pagination.ts`).
 *
 * For each side's PLP, fetch the default listing and one sort-variant
 * listing, then compare product ORDER (not just the set, like
 * `plp-pagination` does for page-N overlap). If the "sorted" variant's
 * product order is byte-for-byte identical to the default listing, sorting
 * silently didn't apply — a common regression where the sort query param
 * gets dropped/ignored during a migration.
 *
 * ONE-SIDED READS ARE NOT A PASS. The product links are read from the server HTML, and a
 * client-rendered listing has none (`hrefs: 0`): that side was never judged, and neither was the
 * pair. This check used to report `pass` for it, and for a candidate that returns the same order
 * for every sort option while prod's listing is client-rendered: the defect was measured
 * (`cand_sort_applied: false`) and discarded, in 41 of 81 reports of one migration. Now each side
 * ends as `sorts` / `ignores` / unjudgeable-with-a-reason, and:
 *  - both judged: differ -> `divergence` (medium); same (both sort, or both ignore) -> pass;
 *  - a side unjudgeable -> an inconclusive issue naming the side and why, and the pair is not
 *    compared (status `skipped` unless a live finding exists), never `pass`;
 *  - cand `ignores` while prod is unjudgeable -> still a live finding (see `ONE_SIDED`), so the
 *    signal does not sit inside an inconclusive status where nobody reads it.
 * Under `--golden` the prod fetches are answered from the recording's `fetch.json`; the request
 * set is deterministic (variants come from the recorded base HTML), and one the recording never
 * saw throws, which lands here as "unfetchable" (inconclusive) while `golden.staleRequests` lists it.
 *
 * v1 is intentionally scrappy (lower priority than persistence/breadcrumbs):
 * we try two common sort-query conventions (`?sort=price-asc` — generic/
 * Deco convention — and `?orderBy=OrderByPriceASC` — VTEX convention) and
 * use whichever one actually returns a non-empty, 200 product list. We
 * don't attempt to verify the sort is semantically CORRECT (e.g. actually
 * ascending by price) — only that applying a sort param changes the
 * rendered order at all.
 */
export async function plpSorting(ctx: CheckContext): Promise<CheckResult> {
  const start = Date.now();
  const issues: Issue[] = [];

  const prodPlp = await resolvePlpUrl(ctx.prodFlows, ctx.prodPages, ctx.scope);
  const candPlp = await resolvePlpUrl(ctx.candFlows, ctx.candPages, ctx.scope);

  if (!prodPlp && !candPlp) {
    return {
      name: "plp-sorting",
      status: "skipped",
      severity: "medium",
      durationMs: Date.now() - start,
      summary: "no PLP captured by purchase-journey AND no home page to discover one from",
      issues: [],
    };
  }

  const data: Record<string, unknown> = {};
  const verdict = {} as Record<"prod" | "cand", SideVerdict>;
  for (const [side, plp] of [
    ["prod", prodPlp],
    ["cand", candPlp],
  ] as const) {
    verdict[side] = plp ? await judgeSide(plp) : { kind: "unjudged", why: "no listing URL found" };
    const v = verdict[side];
    data[`${side}_sort_applied`] = v.kind === "unjudged" ? null : v.kind === "sorts";
    data[`${side}_sort_detail`] =
      v.kind === "unjudged" ? { unjudged: v.why } : { tried: v.tried, products: v.products };
  }

  const page = urlPageKey((candPlp ?? prodPlp) as string, "mobile");
  const common = { category: "functional" as const, check: "plp-sorting", page };
  const unjudged = (["prod", "cand"] as const).filter((s) => verdict[s].kind === "unjudged");
  const sideNote0 = (s: "prod" | "cand"): string => `${s}: not judged`;
  for (const side of unjudged) {
    const v = verdict[side] as Extract<SideVerdict, { kind: "unjudged" }>;
    issues.push({
      ...common,
      id: `plp-sorting:${side}:unjudged`,
      severity: "low",
      inconclusive: true,
      summary: `[${side}] sort not judged: ${v.why} — plp-sorting did not compare this listing`,
      details: `Sort order is read from the product links in the server HTML. Without them on a side there is nothing to compare, and "could not tell" is not "consistent". PLP: ${(side === "prod" ? prodPlp : candPlp) ?? "(none)"}`,
    });
  }

  const p = verdict.prod;
  const c = verdict.cand;
  if (
    p.kind !== "unjudged" &&
    c.kind !== "unjudged" &&
    (p.kind === "sorts") !== (c.kind === "sorts")
  ) {
    issues.push({
      ...common,
      id: "plp-sorting:divergence",
      severity: "medium",
      summary: `PLP sort diverges between sides: prod ${p.kind === "sorts" ? "applies" : "does NOT apply"} the sort, cand ${c.kind === "sorts" ? "applies" : "does NOT apply"} it — the sort param may have been dropped or ignored in the migration`,
      details: `PLP: ${candPlp ?? prodPlp}. Tried on prod: ${p.tried.join(", ")}; on cand: ${c.tried.join(", ")}.`,
    });
  } else if (c.kind === "ignores" && p.kind === "unjudged") {
    // ONE_SIDED. Cand's own measurement stands without prod: nothing it returned changes with any
    // sort option, which is a defect whatever prod does. How sure it is depends on what was tried:
    // an option read from the page's OWN sort control is what the site advertises, so ignoring it
    // is medium; only guessed conventions (`?sort=price-asc`) could be a param this site never
    // had, so that says nothing about cand and is inconclusive: nothing to fix, no points to lose.
    // Never higher than medium: prod could not confirm it sorts server-side at all.
    const own = c.tried.some((q) => c.fromPage.has(q));
    issues.push({
      ...common,
      id: "plp-sorting:cand-no-reorder",
      rootCause: sortRootCause(candPlp),
      severity: own ? "medium" : "low",
      ...(own ? {} : { inconclusive: true }),
      summary: `cand returns the same order for every sort option tried (${c.tried.join(", ")}); prod could not be judged from server HTML (${p.why})`,
      details: `PLP: ${candPlp}. ${own ? "The options come from the candidate's own sort control." : "The options are guessed conventions; the site's own sort control exposed none."} Prod's listing renders client-side, so its sort cannot be read here: confirm by hand that the sort works on the candidate in a browser.`,
    });
  }

  const live = issues.filter((i) => !i.inconclusive);
  // The PLP came from the home-page fallback, not from a flow the user asked for (`--flows none`
  // is the per-fix loop), and neither side could be read: nobody requested a listing, so this is
  // not an in-scope hole. Skipped WITHOUT counts, which is what `coverage()` reads as out of scope;
  // the inconclusive issues stay in the report as the explanation.
  const flowRequested = [...ctx.prodFlows, ...ctx.candFlows].some(
    (f) => f.flow === "plp" || f.flow === "purchase-journey",
  );
  if (live.length === 0 && unjudged.length === 2 && !flowRequested) {
    return {
      name: "plp-sorting",
      status: "skipped",
      severity: "medium",
      durationMs: Date.now() - start,
      summary: `nothing compared: no plp/purchase-journey flow was requested and the discovered listing is not readable from server HTML (${unjudged.map(sideNote0).join("; ")})`,
      issues,
      data,
    };
  }
  const status: CheckResult["status"] =
    live.length > 0 ? "warn" : unjudged.length > 0 ? "skipped" : "pass";
  const sideNote = (s: "prod" | "cand"): string => {
    const v = verdict[s];
    return v.kind === "unjudged" ? `${s} not judged (${v.why})` : `${s} ${v.kind}`;
  };

  return {
    name: "plp-sorting",
    status,
    severity: "medium",
    durationMs: Date.now() - start,
    summary:
      live.length > 0
        ? `${live.length} issue(s) — ${sideNote("prod")}, ${sideNote("cand")}`
        : unjudged.length > 0
          ? `nothing compared: ${unjudged.map(sideNote).join("; ")}`
          : p.kind === "sorts"
            ? "sort applied the same way on both sides"
            : "neither side reorders the server HTML under the sort options tried (parity holds; the sort may be client-side)",
    issues,
    ...unitCounts({
      unit: "listing",
      // The unit is always "judged"; an unjudged side's inconclusive issue demotes it to
      // inconclusive unless a live finding (cand's own measurement) says it was judged anyway.
      judged: [page],
      issues,
    }),
    data,
  };
}

type SideVerdict =
  | { kind: "sorts" | "ignores"; tried: string[]; products: number; fromPage: Set<string> }
  | { kind: "unjudged"; why: string };

/** Variants per side: bounds requests to 1 (base) + MAX_VARIANTS (+1 control when one reorders). */
const MAX_VARIANTS = 4;

async function judgeSide(plp: string): Promise<SideVerdict> {
  const base = await fetchOrderedHrefs(plp);
  if (base.status !== 200)
    return {
      kind: "unjudged",
      why:
        base.status === 0
          ? "listing fetch failed (no answer)"
          : `listing answered HTTP ${base.status}`,
    };
  if (base.hrefs.length === 0)
    return {
      kind: "unjudged",
      why: noProductLinksWhy(base.html),
    };

  const fromPage = new Set(discoverSortQueries(base.html, plp));
  const variants = [...fromPage, ...SORT_QUERY_VARIANTS].slice(0, MAX_VARIANTS);
  const tried: string[] = [];
  for (const variant of variants) {
    const sorted = await fetchOrderedHrefs(withQuery(plp, variant));
    if (sorted.status !== 200 || sorted.hrefs.length === 0) continue;
    tried.push(variant);
    if (!sortOrderChanged(base.hrefs, sorted.hrefs)) continue;
    // A listing that rotates or personalises its order changes between identical requests too;
    // only a control re-read that matches the first proves the variant is what moved it.
    const again = await fetchOrderedHrefs(plp);
    if (again.status === 200 && sortOrderChanged(base.hrefs, again.hrefs))
      return {
        kind: "unjudged",
        why: "listing order differs between identical requests (unstable)",
      };
    return { kind: "sorts", tried, products: base.hrefs.length, fromPage };
  }
  if (tried.length === 0)
    return { kind: "unjudged", why: "no sort variant answered 200 with product links" };
  return { kind: "ignores", tried, products: base.hrefs.length, fromPage };
}

const SORT_QUERY_VARIANTS = ["sort=price-asc", "orderBy=OrderByPriceASC", "sort=price:asc"];

interface OrderedFetchResult {
  status: number;
  hrefs: string[];
  html: string;
}

async function fetchOrderedHrefs(url: string): Promise<OrderedFetchResult> {
  // One retry on a THROWN error (never on a status): a local candidate's server closes idle
  // keep-alive sockets, and the first request on a stale one fails with ECONNRESET. Seen on the
  // real pair, where it turned a listing that answers 200 into "fetch failed" for the whole check.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(url, {
        headers: {
          "User-Agent":
            "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
        },
        signal: AbortSignal.timeout(probeTimeoutMs(url, 15_000)),
      });
      if (res.status !== 200) return { status: res.status, hrefs: [], html: "" };
      const html = await res.text();
      return { status: 200, hrefs: extractOrderedProductHrefs(html), html };
    } catch {
      /* retry once */
    }
  }
  return { status: 0, hrefs: [], html: "" };
}

function withQuery(url: string, queryStr: string): string {
  try {
    const u = new URL(url);
    const eq = queryStr.indexOf("=");
    const k = eq < 0 ? queryStr : queryStr.slice(0, eq);
    if (k) u.searchParams.set(k, eq < 0 ? "" : queryStr.slice(eq + 1));
    return u.toString();
  } catch {
    const sep = url.includes("?") ? "&" : "?";
    return `${url}${sep}${queryStr}`;
  }
}

/**
 * Same key as `plp-controls`' `sort:no-reorder` (see `checks/lib/plp-controls.ts`): one listing whose
 * sort does nothing is one root cause, however many checks see it.
 */
function sortRootCause(plpUrl: string | null): string {
  return sortRootCauseOf(plpUrl ?? "");
}
