import { extractJsonLd } from "./jsonld.ts";

/**
 * Do two product pages show the same product (#1067, #482)? A migration whose candidate runs on another catalog, or
 * one compared against a demo product, shows other texts, images, prices and variants on the same page: those are
 * not differences, and a comparison that counts them drowns the page's structure in them.
 *
 * Read from what the page says it is: its JSON-LD Product (sku, productID, gtin, mpn, then name). One Product a side,
 * or nothing is said: a listing declares one per card. A URL is not read: a migration that rewrites every product
 * URL still shows the same product, and a person who knows says so with `--different-product`.
 */
export interface ProductsDiffer {
  /** `declared`: a person said so; otherwise the field both pages declare and that differs. */
  by: "declared" | "id" | "name";
  prod?: string;
  cand?: string;
}

interface Identity {
  ids: Set<string>;
  name: string;
}

const ID_FIELDS = ["sku", "productID", "gtin", "gtin13", "gtin14", "gtin12", "gtin8", "mpn"];

function identityOf(html: string): Identity | null {
  const ld = extractJsonLd(html);
  const products = [...(ld.get("Product") ?? []), ...(ld.get("ProductGroup") ?? [])];
  if (products.length !== 1) return null;
  const p = products[0] as Record<string, unknown>;
  const ids = new Set<string>();
  for (const f of ID_FIELDS) {
    const v = p[f] ?? (f === "productID" ? p.productGroupID : undefined);
    if (typeof v === "string" || typeof v === "number") ids.add(String(v).trim().toLowerCase());
  }
  const name = typeof p.name === "string" ? p.name.replace(/\s+/g, " ").trim().toLowerCase() : "";
  return ids.size || name ? { ids, name } : null;
}

/**
 * `declared`: the run was told, for every page (`true`) or for these paths. A page nobody declared and whose two
 * sides do not both say which product they show is the same product: the comparison stays as it always was.
 */
export function productsDiffer(
  path: string,
  prodHtml: string | undefined,
  candHtml: string | undefined,
  declared: boolean | readonly string[] | undefined,
): ProductsDiffer | null {
  if (declared === true || (Array.isArray(declared) && declared.includes(path)))
    return { by: "declared" };
  const prod = prodHtml ? identityOf(prodHtml) : null;
  const cand = candHtml ? identityOf(candHtml) : null;
  if (!prod || !cand) return null;
  if ([...prod.ids].some((x) => cand.ids.has(x))) return null;
  // The name first: a catalog moved to another platform numbers its products again, and the same name is the same
  // product. Only with no name on a side do ids that share nothing say it.
  if (prod.name && cand.name) {
    return prod.name === cand.name ? null : { by: "name", prod: prod.name, cand: cand.name };
  }
  if (prod.ids.size && cand.ids.size)
    return { by: "id", prod: [...prod.ids][0], cand: [...cand.ids][0] };
  return null;
}
