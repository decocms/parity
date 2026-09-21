/**
 * Read the Content Platform's authoring shape, which is not the shape the storefront reads.
 *
 * The delivery API (`/data/...`) hands out flat arrays and plain values. Authoring wraps
 * everything twice: collections become `{ $fnType, values: { "<numeric id>": item } }`, and every
 * leaf becomes a per-locale switch:
 *
 *     { "$fnType": "switch", "varyByKeys": ["locale"], "cases": null,
 *       "defaultCase": "https://…png", "configurationSourceType": "contexts" }
 *
 * Pulling from delivery and committing that back does not work. These helpers read the authoring
 * shape so diffs and listings are legible, and `localeSwitch` writes the one leaf a new entry
 * needs. Converting a captured VTEX IO block tree into it is a separate job with its own plan.
 */

/** A locale switch, or a plain value that was never wrapped. */
export function unwrapValue(node: unknown): unknown {
  if (node && typeof node === "object" && !Array.isArray(node)) {
    const obj = node as Record<string, unknown>;
    if (obj.$fnType === "switch" && "defaultCase" in obj) return obj.defaultCase;
  }
  return node;
}

/** An authoring collection (`{values}`) as an array, or an already-flat array unchanged. */
export function collectionToArray(node: unknown): Record<string, unknown>[] {
  if (Array.isArray(node)) return node as Record<string, unknown>[];
  if (node && typeof node === "object") {
    const values = (node as Record<string, unknown>).values;
    if (values && typeof values === "object") {
      return Object.values(values as Record<string, Record<string, unknown>>);
    }
  }
  return [];
}

export interface AuthoringSection {
  id: string | number | null;
  componentKey: string;
  position: number | null;
}

/**
 * The sections of an entry, ordered the way the page renders them. `$position` is the source of
 * truth; the numeric keys only look ordered because they are creation timestamps.
 */
export function sectionsOf(data: Record<string, unknown> | undefined): AuthoringSection[] {
  if (!data) return [];
  return collectionToArray(data.sections)
    .map((s) => ({
      id: (s.id as string | number) ?? null,
      componentKey: String(s.$componentKey ?? "?"),
      position: typeof s.$position === "number" ? s.$position : null,
    }))
    .sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
}

/**
 * A one-line summary per section, for terminal output. Counting nested collections is what makes
 * a diff readable — "HeroSwiper slides 12 → 13" is the whole story most of the time.
 */
export function summarizeSections(data: Record<string, unknown> | undefined): string[] {
  if (!data) return [];
  const sections = collectionToArray(data.sections);
  return sectionsOf(data).map((s) => {
    const raw = sections.find((x) => x.id === s.id) ?? {};
    const counts = Object.entries(raw)
      .filter(([, v]) => collectionToArray(v).length > 0)
      .map(([k, v]) => `${k}=${collectionToArray(v).length}`);
    return counts.length > 0 ? `${s.componentKey} (${counts.join(", ")})` : s.componentKey;
  });
}

/**
 * Convert authoring's `{values: {"<id>": item}}` collections into plain positional arrays, ordered
 * by `$position` with `id`/`$position` stripped, recursively — for `sections` and any collection
 * nested inside a section (`items`, `ctas`, `features`, `channels`, ...).
 *
 * Why this exists: the data-plane parser that the storefront reads does
 * `Array.isArray(rawSections) ? … : []` — a dict survives the authoring round-trip but is silently
 * discarded there. Entries that pre-date `parity cms create` happen to already be "list" shape on
 * the data plane and keep working either way; entries `create` makes are not, and commit fine while
 * rendering nothing. Writing the positional-array shape is what fixes that (see #349).
 *
 * DO NOT call this on an entry the Admin authored — gate it behind `isAuthoredCollection`. Dropping
 * `id` there destroys the section's identity in the editor: the storefront keeps rendering, because
 * the data plane wanted an array anyway, and then `content-platform-ui` throws a client-side
 * exception the moment anyone opens the page. Content that renders and cannot be edited is the
 * worst of the three outcomes, and it is invisible to every check that looks at the site.
 *
 * `globalSections` is the one confirmed exception: it already stores collections as
 * `{$fnType, values}` and the data plane converts that shape itself. Callers must skip this
 * transform for that content type — extend the exclusion if another one turns up.
 */
export function toDataPlaneShape(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(toDataPlaneShape);
  if (node && typeof node === "object") {
    const obj = node as Record<string, unknown>;
    // Same detection `collectionToArray` uses — a `values` object, whatever else sits alongside it
    // ($fnType is always there in practice). A locale-switch leaf has `defaultCase`, not `values`,
    // so it falls through to the generic branch below untouched.
    if (obj.values && typeof obj.values === "object") {
      return collectionToArray(obj)
        .sort((a, b) => ((a.$position as number) ?? 0) - ((b.$position as number) ?? 0))
        .map(({ id, $position, ...rest }) => toDataPlaneShape(rest));
    }
    return Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, toDataPlaneShape(v)]));
  }
  return node;
}

/**
 * Wrap a plain value as the locale switch every authoring leaf has to be. `defaultCase` is the
 * value every locale falls back to, which is what a page with no per-locale overrides wants.
 */
export function localeSwitch<T>(value: T): Record<string, unknown> {
  return {
    $fnType: "switch",
    varyByKeys: ["locale"],
    cases: null,
    defaultCase: value,
    configurationSourceType: "contexts",
  };
}

/**
 * Whether this collection was authored in the Admin — dict-shaped AND carrying the `id`/`$position`
 * that `toDataPlaneShape` would strip.
 *
 * The distinction the transform needs: an entry `parity cms create` made is dict-shaped with
 * nothing to lose and renders nothing until it is an array; an entry a person built has ids, works
 * today, and must keep them. When the two disagree, preserve what you were given.
 */
export function isAuthoredCollection(node: unknown): boolean {
  if (!node || typeof node !== "object" || Array.isArray(node)) return false;
  const values = (node as { values?: unknown }).values;
  if (!values || typeof values !== "object") return false;
  return Object.values(values as Record<string, Record<string, unknown> | null>).some(
    (item) => item != null && (item.id !== undefined || item.$position !== undefined)
  );
}
