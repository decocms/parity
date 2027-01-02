import type { CartAdapter, PageSectionAdapter, RequestAdapter } from "./index.ts";

/**
 * FastStore UI component names that wrap a whole page rather than one part of it. Taking one as a
 * root would put the page in one section (a home's `data-fs-home` around every block). The same list
 * deco's heatmap anchors use to find a FastStore section, so both read a page alike.
 */
const WRAPPER = /^(home|page|layout|content|main|root|wrapper|container|region|grid)$/;

/**
 * FastStore marks each UI component with a `data-fs-<component>` attribute and writes no section
 * key, so the OUTERMOST marked element is the section-sized one (`hero`, `product-shelf`, `navbar`);
 * the nearest is a card or a link. The alphabetically first such attribute names it, so attribute
 * order never matters. A section a porter marked `data-section` (a FastStore target without deco's
 * key) and FastStore's own `section-<name>` class name it before that.
 */
export const faststorePageSections: PageSectionAdapter = {
  platform: "vtex-fs",
  nests: true,
  nameOf: (_tag, attrs) => {
    if (attrs["data-section"]) return attrs["data-section"];
    const own = (attrs.class ?? "").split(/\s+/).find((c) => /^section-[a-z][a-z\d-]+$/.test(c));
    if (own) return own.slice("section-".length);
    const fs = Object.keys(attrs)
      .filter((a) => a.startsWith("data-fs-"))
      .sort()
      .map((a) => a.slice("data-fs-".length))
      .find((n) => !WRAPPER.test(n));
    return fs ?? null;
  },
};

/**
 * FastStore keeps the cart in the browser and sends all of it to one GraphQL operation, whose path says nothing of a
 * cart. An empty cart is sent too (on load), so the offers have to hold an item.
 */
export const faststoreCart: CartAdapter = {
  platform: "vtex-fs",
  addedSku: ({ method, body }) =>
    method === "POST"
      ? (/"acceptedOffer"\s*:\s*\[\s*\{.*?"sku"\s*:\s*"([\w-]+)"/s.exec(body)?.[1] ?? null)
      : null,
};

/**
 * FastStore's GraphQL route takes persisted operations by name, with no query text to read, and its
 * generated names end in what they are (`ServerProductQuery`, `ValidateCartMutation`). The cart's
 * validation is a mutation and is sent on load: it is stopped, on both sides alike.
 */
export const faststoreRequests: RequestAdapter = {
  platform: "vtex-fs",
  kind: ({ url, body }) => {
    if (!URL.canParse(url)) return null;
    const u = new URL(url);
    if (!/\/api\/graphql\/?$/.test(u.pathname)) return null;
    let name = u.searchParams.get("operationName");
    try {
      const op = (JSON.parse(body ?? "") as { operationName?: unknown }).operationName;
      if (typeof op === "string") name = op;
    } catch {
      // No JSON body: the name, if any, is in the query string.
    }
    if (name && /Query$/.test(name)) return { kind: "read", why: `a FastStore query (${name})` };
    if (name && /Mutation$/.test(name))
      return { kind: "write", why: `a FastStore mutation (${name})` };
    return null;
  },
};
