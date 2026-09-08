/**
 * Pull real `(loader, props)` pairs out of a site's `.deco/blocks.gen.json`.
 *
 * Why the decofile and not the schema: `/deco/meta` describes what a loader
 * *accepts*, while the decofile records what the CMS actually *passes* in
 * production. Probing a loader with synthesized props measures a code path no
 * shopper ever takes — and if the props are wrong the loader errors, leaving you
 * ranking the byte size of an error message.
 */

export interface LoaderProbe {
  /** The `__resolveType`, e.g. `vtex/loaders/intelligentSearch/productList.ts`. */
  loaderKey: string;
  props: Record<string, unknown>;
  /** How many blocks reference this exact (loader, props) pair. */
  references: number;
  /**
   * Path of the CMS page this loader was found under, when there is one.
   *
   * Required, not decorative: `cms/resolve.ts` injects `__pagePath`/`__pageUrl`
   * into a commerce loader's props at render time, and loaders like the VTEX PLP
   * read the listing straight off them. Invoked without a page path the loader
   * returns null and you measure four bytes of `null` instead of a cache entry.
   */
  pagePath: string | null;
  propsSource: "blocks-gen" | "synthesized";
}

/** Matches a resolveType that names a loader, in either of the two conventions. */
const LOADER_RE = /(^|\/)loaders\//;

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`;
}

export class NoLoaderProbesError extends Error {
  constructor(readonly topLevelKeys: string[]) {
    super(
      "no loader references found in blocks.gen.json — " +
        `top-level keys were: ${topLevelKeys.slice(0, 12).join(", ") || "(none)"}. ` +
        "Check that --dir points at a deco site root and that .deco/blocks.gen.json is generated.",
    );
    this.name = "NoLoaderProbesError";
  }
}

/**
 * Walk a decofile and collect every distinct loader invocation.
 *
 * Nested `__resolveType` values inside `props` are left verbatim on purpose:
 * `/deco/invoke` resolves them server-side, so passing them through reproduces
 * the real call rather than a flattened approximation of it.
 *
 * Ordered by reference count descending — the most-referenced pairs are the ones
 * whose cache behaviour actually moves the site.
 */
export function extractLoaderProps(blocksGen: unknown, limit: number): LoaderProbe[] {
  const byHash = new Map<string, LoaderProbe>();

  const visit = (node: unknown, pagePath: string | null): void => {
    if (Array.isArray(node)) {
      for (const child of node) visit(child, pagePath);
      return;
    }
    if (!node || typeof node !== "object") return;

    const obj = node as Record<string, unknown>;
    // Nearest enclosing page wins, so a loader nested three sections deep still
    // carries the path the CMS would have injected.
    const here = typeof obj.path === "string" && obj.path.startsWith("/") ? obj.path : pagePath;
    const resolveType = obj.__resolveType;
    if (typeof resolveType === "string" && LOADER_RE.test(resolveType)) {
      const props: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(obj)) {
        if (k !== "__resolveType") props[k] = v;
      }
      const hash = `${resolveType}::${stableStringify(props)}::${here ?? ""}`;
      const seen = byHash.get(hash);
      if (seen) seen.references++;
      else
        byHash.set(hash, {
          loaderKey: resolveType,
          props,
          references: 1,
          pagePath: here,
          propsSource: "blocks-gen",
        });
    }

    for (const child of Object.values(obj)) visit(child, here);
  };

  visit(blocksGen, null);

  if (byHash.size === 0) {
    const keys =
      blocksGen && typeof blocksGen === "object" && !Array.isArray(blocksGen)
        ? Object.keys(blocksGen as Record<string, unknown>)
        : [];
    throw new NoLoaderProbesError(keys);
  }

  return [...byHash.values()]
    .sort((a, b) => b.references - a.references || a.loaderKey.localeCompare(b.loaderKey))
    .slice(0, Math.max(0, limit));
}
