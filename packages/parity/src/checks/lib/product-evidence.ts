import { extractJsonLd } from "../../diff/jsonld.ts";

// VTEX's canonical PDP is `/<slug>/p` with nothing after it; `/p/` alone missed every one of them.
export const PDP_PATH_REGEX = /\/p(\/|$|\?|#)|\/products?\//i;

const MARKUP_PATTERNS: RegExp[] = [
  /<meta[^>]+property=["']og:type["'][^>]+content=["']product["']/i,
  /itemtype=["'][^"']*schema\.org\/Product["']/i,
  /data-deco=["']add-to-cart["']/i,
  /vtex\.product-context|skuJson_\d/i,
];
const PRICE_RE = /R\$\s?\d|itemprop=["']price["']|data-price/i;
export const BUY_BUTTON_RE =
  /<button[^>]*>(?:\s|<[^>]+>)*(?:adicionar (?:à|a|ao) (?:sacola|carrinho|bolsa)|add to (?:cart|bag)|comprar)\b/i;

/**
 * Whether the HTML is actually a product page. The URL shape alone is not
 * enough: `/p` ends a VTEX PDP, but it also ends a blog post on a deco site
 * (store-d's "The Acme Journal" lives at `/the-journal/<slug>/p`) and every
 * PDP-only check then reports the post as a product that lost its gallery.
 * Any one signal suffices — JSON-LD Product, product microdata/OG, a deco or
 * VTEX product marker, or a price next to a buy button.
 */
export function hasProductEvidence(html: string): boolean {
  if (!html) return false;
  const ld = extractJsonLd(html);
  if (ld.has("Product") || ld.has("ProductGroup")) return true;
  if (ld.get("ItemPage")?.some((p) => "offers" in p || "mainEntity" in p)) return true;
  if (MARKUP_PATTERNS.some((re) => re.test(html))) return true;
  return PRICE_RE.test(html) && BUY_BUTTON_RE.test(html);
}
