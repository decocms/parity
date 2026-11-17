import type { StepCapture } from "../../types/schema.ts";

/**
 * Pure half of the `plp-controls` check and of the `open-filters` / `apply-sort` flow steps: what
 * a step's recorded `detail` means, and whether a list "changed order". Kept out of the browser
 * code so every rule below is unit-tested on plain arrays.
 */

export const FILTER_STEP = "open-filters";
export const SORT_STEP = "apply-sort";

export type Direction = "asc" | "desc";

/** Accessible-name pattern of a filter trigger (pt, es, en). Word-bounded: "Filtro de água" is a product. */
export const FILTER_NAME_PATTERN = "\\b(filtrar|filtros?|filters?|refinar|refine)\\b";
/** Accessible-name pattern of a custom (non-`<select>`) sort control. */
export const SORT_CONTROL_PATTERN =
  "\\b(ordenar|ordena[cç][aã]o|ordem|classificar|sort|order by)\\b";
/** A label that reads like a sort option; two of these make a `<select>` a sort control. */
export const SORT_OPTION_PATTERN =
  "pre[cç]o|price|relev|vendid|best.?sell|lan[cç]amento|newest|novidade|recent|a.?z|z.?a|nome|name|popular|desconto|discount|menor|maior|lowest|highest|barat|cheap";

export interface SortOption {
  label: string;
  value?: string;
  selected?: boolean;
}

const PRICE = /pre[cç]o|price|valor|barat|\bcaro|cheap|expens/i;

/** "Menor → Maior", "price:asc", "Lowest price" are ascending; the mirror images descending. */
export function priceDirection(o: SortOption): Direction | null {
  const t = `${o.label} ${o.value ?? ""}`;
  if (!PRICE.test(t)) return null;
  if (/menor.*maior|low.*high|\basc|crescente|cheap|barat/i.test(t) && !/decrescente/i.test(t))
    return "asc";
  if (/maior.*menor|high.*low|\bdesc|decrescente|expens|\bcaro/i.test(t)) return "desc";
  if (/menor|low|baixo/i.test(t)) return "asc";
  if (/maior|high|alto/i.test(t)) return "desc";
  return null;
}

/**
 * The option the step applies: never the current one, a price sort when there is one (its effect
 * is verifiable on the page, a "relevance" or "newest" reorder is not), ascending first.
 * `null` = nothing else to choose.
 */
export function pickSortOption(
  options: SortOption[],
): { index: number; direction: Direction | null; isPrice: boolean } | null {
  const usable = options
    .map((o, index) => ({ o, index }))
    .filter(({ o }) => !o.selected && o.label.trim() !== "" && o.value !== "");
  const priced = usable.map((u) => ({ ...u, d: priceDirection(u.o) }));
  const hit = priced.find((u) => u.d === "asc") ?? priced.find((u) => u.d === "desc");
  if (hit) return { index: hit.index, direction: hit.d, isPrice: true };
  const first = usable[0];
  return first ? { index: first.index, direction: null, isPrice: false } : null;
}

export type OrderChange = "unchanged" | "reordered" | "shifted" | "unknown";

/**
 * Did the first-N identifiers change ORDER?
 *
 *  - fewer than 2 on a side: `unknown` (a sort of one product shows nothing);
 *  - identical: `unchanged`;
 *  - otherwise compare the INTERSECTION, in the order each list shows it. An infinite-scroll or
 *    virtualised list can slide or prepend items between two reads without any sort, and the
 *    relative order of what both reads share is then the same: `shifted`, not a verdict. A
 *    different relative order, or two reads that share at most one product, is a real reorder
 *    (a price sort over a long catalogue replaces most of the first screen).
 */
export function classifyOrderChange(before: string[], after: string[]): OrderChange {
  if (before.length < 2 || after.length < 2) return "unknown";
  if (before.length === after.length && before.every((id, i) => id === after[i]))
    return "unchanged";
  const a = new Set(after);
  const b = new Set(before);
  const sharedBefore = before.filter((id) => a.has(id));
  const sharedAfter = after.filter((id) => b.has(id));
  if (sharedBefore.length < 2) return "reordered";
  return sharedBefore.every((id, i) => id === sharedAfter[i]) ? "shifted" : "reordered";
}

/**
 * Adjacent pairs that break the expected price order, and how many prices were judged.
 * `null` prices (a card with no readable price) are dropped, not read as 0.
 */
export function priceInversions(
  prices: Array<number | null>,
  direction: Direction,
): { judged: number; inversions: number } {
  const p = prices.filter((x): x is number => typeof x === "number" && Number.isFinite(x));
  let inversions = 0;
  for (let i = 1; i < p.length; i++) {
    if (direction === "asc" ? p[i]! < p[i - 1]! : p[i]! > p[i - 1]!) inversions++;
  }
  return { judged: p.length, inversions };
}

// ---- reading a recorded step -------------------------------------------------------------

/**
 * One side's filter control, as the check sees it:
 *  - visible: facets were already on the page (a sidebar), nothing to open;
 *  - opens: the click opened a dialog / panel / facet region;
 *  - dead: the trigger took the click (nothing covered it) and nothing opened;
 *  - blocked: something else received the click (a consent banner, an overlay): NOT a verdict on
 *    the control;
 *  - missing: no trigger and no visible facets;
 *  - unknown: the step could not run (no listing page, step absent, errored).
 */
export type FilterState = "visible" | "opens" | "dead" | "blocked" | "missing" | "unknown";

export function readFilter(step: StepCapture | undefined): { state: FilterState; why: string } {
  if (!step) return { state: "unknown", why: "no open-filters step recorded" };
  const d = step.detail ?? {};
  if (d.alreadyVisible === true) return { state: "visible", why: "facets already visible" };
  if (d.triggerFound === false && d.reason === "no-trigger")
    return { state: "missing", why: "no filter trigger and no visible facets" };
  if (step.status !== "ok" || d.triggerFound !== true)
    return { state: "unknown", why: step.note ?? "the step did not run" };
  if (d.opened === true) return { state: "opens", why: String(d.openedKind ?? "opened") };
  if (d.obscured === true)
    return { state: "blocked", why: `click received by ${d.hit ?? "another element"}` };
  return { state: "dead", why: "the click opened nothing" };
}

type SortState = "reacts" | "dead" | "unchanged" | "shifted" | "blocked" | "missing" | "unknown";

export interface SortRead {
  state: SortState;
  why: string;
  isPrice: boolean;
  direction: Direction | null;
  urlChanged: boolean;
  labelChanged: boolean;
  fullNavigation: boolean;
  before: string[];
  after: string[];
  pricesBefore: Array<number | null>;
  pricesAfter: Array<number | null>;
}

const num = (v: unknown): Array<number | null> =>
  Array.isArray(v) ? v.map((x) => (typeof x === "number" ? x : null)) : [];
const ids = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];

/**
 * `unchanged` = the control took the input and the list is the same; `dead` = it took it and
 * nothing at all moved (no URL, no label, no list). Both mean "no reorder"; the split only changes
 * the wording, so the check treats them alike.
 */
export function readSort(step: StepCapture | undefined): SortRead {
  const base: SortRead = {
    state: "unknown",
    why: "no apply-sort step recorded",
    isPrice: false,
    direction: null,
    urlChanged: false,
    labelChanged: false,
    fullNavigation: false,
    before: [],
    after: [],
    pricesBefore: [],
    pricesAfter: [],
  };
  if (!step) return base;
  const d = step.detail ?? {};
  const out: SortRead = {
    ...base,
    why: step.note ?? "the step did not run",
    isPrice: d.isPrice === true,
    direction: d.direction === "asc" || d.direction === "desc" ? d.direction : null,
    urlChanged: d.urlChanged === true,
    labelChanged: d.labelChanged === true,
    fullNavigation: d.fullNavigation === true,
    before: ids(d.before),
    after: ids(d.after),
    pricesBefore: num(d.pricesBefore),
    pricesAfter: num(d.pricesAfter),
  };
  if (d.controlFound === false && d.reason === "no-control")
    return { ...out, state: "missing", why: "no sort control" };
  if (step.status !== "ok" || d.controlFound !== true) return out;
  if (d.obscured === true && d.applied !== true)
    return { ...out, state: "blocked", why: `click received by ${d.hit ?? "another element"}` };
  const change = classifyOrderChange(out.before, out.after);
  switch (change) {
    case "reordered":
      return { ...out, state: "reacts", why: "the first products changed order" };
    case "shifted":
      return {
        ...out,
        state: "shifted",
        why: "the list shifted but the shared products kept their order",
      };
    case "unchanged":
      return {
        ...out,
        state: out.urlChanged || out.labelChanged ? "unchanged" : "dead",
        why: "the first products are in the same order",
      };
    default:
      return { ...out, state: "unknown", why: "fewer than 2 products to compare" };
  }
}

/** Root-cause key of "the sort on this listing does nothing", shared by `plp-controls` and `plp-sorting`. */
export function sortRootCauseOf(url: string): string {
  let path = url;
  try {
    path = new URL(url).pathname;
  } catch {}
  return `plp-sort-no-reorder:${path}`;
}
