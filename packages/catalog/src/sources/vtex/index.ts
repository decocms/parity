import type { Source } from "../../modules.ts";
import { assets } from "./assets.ts";
import { toCanonical } from "./canonical.ts";
import { extract } from "./extract.ts";

const list = (v: string) =>
  v
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

export const vtex: Source = {
  name: "vtex",
  description:
    "VTEX storefront, read through the public search API (no credentials). Colour-products are grouped into one product with colour × size variants.",
  options: [
    { name: "url", arg: "<url>", description: "vtex: storefront origin, e.g. https://www.store.com" },
    {
      name: "scope",
      arg: "<scope>",
      description:
        "vtex: a category path (brand/men/t-shirts), `all` (stratified sample of the whole tree) or `collections` (each collection page → a root category, membership only)",
    },
    { name: "limit", arg: "<n>", description: "vtex: category scope, first n products", default: 300, parse: Number },
    { name: "per-category", arg: "<n>", description: "vtex: scope all, products per leaf category (available first)", default: 30, parse: Number },
    { name: "max-products", arg: "<n>", description: "vtex: scope all, total cap", default: 8000, parse: Number },
    { name: "per-collection", arg: "<n>", description: "vtex: scope collections, products per collection", default: 30, parse: Number },
    { name: "collection-prefix", arg: "<p>", description: "vtex: path prefix of collection links on the home", default: "colecao-" },
    { name: "collection-paths", arg: "<list>", description: "vtex: extra collection paths, comma-separated", default: [], parse: list },
    { name: "color-spec", arg: "<list>", description: "vtex: SKU specs holding the colour, first non-empty wins", default: ["DESC_COR_ORIGINAL", "COR", "Cor"], parse: list },
    { name: "size-spec", arg: "<name>", description: "vtex: SKU spec holding the size", default: "Tamanho" },
    { name: "group-spec", arg: "<name>", description: "vtex: product spec grouping the colour-products of one model", default: "Grupo de Produtos Similares" },
    { name: "style-ref-length", arg: "<n>", description: "vtex: fallback group key, first n chars of productReference (0 = off)", default: 7, parse: Number },
    { name: "cache-ttl", arg: "<hours>", description: "vtex: how long a cached source response is reused", default: 24, parse: Number },
    { name: "refresh", description: "vtex: ignore cached source responses older than this run (re-read the catalog now)", default: false },
    { name: "color-id-spec", arg: "<name>", description: "vtex (swatches): SKU spec holding the colour id", default: "ID_COR_ORIGINAL" },
    { name: "color-thumb", arg: "<file>", description: "vtex (swatches): colour thumbnail in the account files, {id} = colour id", default: "color-thumb-{id}.jpg" },
    { name: "print-label", arg: "<label>", description: "vtex (swatches): image label of a printed fabric's thumbnail", default: "estampada" },
  ],
  extract,
  toCanonical,
  assets,
};
