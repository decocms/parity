import { fromDocument } from "../storage/packed-html.ts";
import { extractJsonLd } from "./jsonld.ts";
import { loadHtml } from "./load-html.ts";

/**
 * Do two product pages show the same product (#1067, #482)? A migration whose candidate runs on another catalog, or
 * one compared against a demo product, shows other texts, images, prices and variants on the same page: those are
 * not differences, and a comparison that counts them drowns the page's structure in them.
 *
 * Read from what the page says it is: its JSON-LD Product (sku, productID, gtin, mpn, then name), its microdata or
 * `product:retailer_item_id` ids, then its canonical. One Product a side, or nothing is said: a listing declares one
 * per card. The requested URL is not read: a migration that rewrites every product URL still shows the same product,
 * and a person who knows says so with `--different-product`.
 */
export interface ProductsDiffer {
  /** `declared`: a person said so; otherwise the field both pages declare and that differs. */
  by: "declared" | "id" | "name";
  prod?: string;
  cand?: string;
}

/**
 * Three answers, and only `different` changes anything: `unknown` (a side says nothing, or this is not a product
 * page) is compared exactly as before, and so is `same` — a wrong price on the same product is still a defect.
 */
export type ProductMatch =
  | ({ answer: "different" } & ProductsDiffer)
  | { answer: "same"; by: "id" | "name" | "canonical" }
  | { answer: "unknown" };

interface Identity {
  ids: Set<string>;
  name: string;
  canonical: string;
}

const ID_FIELDS = ["sku", "productID", "gtin", "gtin13", "gtin14", "gtin12", "gtin8", "mpn"];
const ID_SELECTOR = [
  ...ID_FIELDS.map((f) => `[itemprop="${f}"]`),
  'meta[property="product:retailer_item_id"]',
].join(",");

const pathOf = (href: string | undefined): string => {
  if (!href) return "";
  try {
    return new URL(href, "http://x").pathname.replace(/\/+$/, "").toLowerCase();
  } catch {
    return "";
  }
};

// Asked by server-html-parity and again by the scoring, for the same pages.
const identityOf = (html: string): Identity | null => fromDocument(html, readIdentity);

function readIdentity(html: string): Identity | null {
  // Most pages of a run are not product pages: do not parse what cannot say a product.
  if (!/Product|itemprop="(sku|productID|gtin|mpn)|retailer_item_id/.test(html)) return null;
  const ld = extractJsonLd(html);
  const products = [...(ld.get("Product") ?? []), ...(ld.get("ProductGroup") ?? [])];
  // Several Products: a listing, or a group with its variants. No single product is said.
  if (products.length > 1) return null;
  const ids = new Set<string>();
  let name = "";
  const p = products[0] as Record<string, unknown> | undefined;
  if (p) {
    for (const f of ID_FIELDS) {
      const v = p[f] ?? (f === "productID" ? p.productGroupID : undefined);
      if (typeof v === "string" || typeof v === "number") ids.add(String(v).trim().toLowerCase());
    }
    name = typeof p.name === "string" ? p.name.replace(/\s+/g, " ").trim().toLowerCase() : "";
  }
  const $ = loadHtml(html);
  // Microdata and Open Graph product ids: a store with no JSON-LD can still say which product it shows.
  // A shelf marks up every card the same way, so a field with two values says which products are LISTED, not which
  // one the page shows: then none of them counts, or a listing would read as one product and two shelves as another.
  const marked = new Map<string, Set<string>>();
  $(ID_SELECTOR).each((_, el) => {
    const v = ($(el).attr("content") ?? $(el).text()).trim().toLowerCase();
    if (!v || v.length > 64) return;
    const field = $(el).attr("itemprop") ?? "retailer_item_id";
    marked.set(field, (marked.get(field) ?? new Set()).add(v));
  });
  if ([...marked.values()].every((s) => s.size === 1))
    for (const [v] of marked.values()) if (v) ids.add(v);
  if (!p && !ids.size) return null;
  return { ids, name, canonical: pathOf($('link[rel="canonical"]').attr("href")) };
}

/**
 * Whether the two sides show the same product. `declared`: the run was told, for every page (`true`) or for these
 * paths. In order: a shared id is the same product; two names that differ are two products (a catalog moved to
 * another platform numbers its products again, so the name outranks disjoint ids); the same canonical path is the
 * same product; ids that share nothing, with no name on a side, are two. Anything else is `unknown`.
 */
export function productMatch(
  path: string,
  prodHtml: string | undefined,
  candHtml: string | undefined,
  declared: boolean | readonly string[] | undefined,
): ProductMatch {
  if (declared === true || (Array.isArray(declared) && declared.includes(path)))
    return { answer: "different", by: "declared" };
  const prod = prodHtml ? identityOf(prodHtml) : null;
  const cand = candHtml ? identityOf(candHtml) : null;
  if (!prod || !cand) return { answer: "unknown" };
  if ([...prod.ids].some((x) => cand.ids.has(x))) return { answer: "same", by: "id" };
  if (prod.name && cand.name) {
    return prod.name === cand.name
      ? { answer: "same", by: "name" }
      : { answer: "different", by: "name", prod: prod.name, cand: cand.name };
  }
  // After the name: the run asks both sides for the same path, and a side serving another product there may
  // still echo it as its canonical.
  if (prod.canonical && prod.canonical === cand.canonical)
    return { answer: "same", by: "canonical" };
  if (prod.ids.size && cand.ids.size)
    return { answer: "different", by: "id", prod: [...prod.ids][0], cand: [...cand.ids][0] };
  return { answer: "unknown" };
}

/** `productMatch` narrowed to the one answer that changes a comparison; `null` compares as it always did. */
export function productsDiffer(
  path: string,
  prodHtml: string | undefined,
  candHtml: string | undefined,
  declared: boolean | readonly string[] | undefined,
): ProductsDiffer | null {
  const m = productMatch(path, prodHtml, candHtml, declared);
  if (m.answer !== "different") return null;
  const { answer: _, ...differ } = m;
  return differ;
}
