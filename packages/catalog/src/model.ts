/**
 * The canonical catalog — the only thing a source and a target have in common. A source turns its
 * platform's records into these; a target turns these into its platform's writes. Neither side
 * may import the other (tests/boundaries.test.ts), so anything a target needs must be expressible
 * here, and anything platform-shaped (VTEX's colour-as-product, Nuvemshop's store-unique handles)
 * stays on its own side.
 */

export type Category = {
  /** Slash-separated slug path, unique in the catalog: "brand/men/t-shirts". */
  path: string;
  parentPath: string | null;
  name: string;
  seo: { title: string; description: string };
};

export type Variant = {
  sku: string;
  /** Values in the order of `Product.options`: ["Preto", "M"]. */
  optionValues: string[];
  /** What the shopper pays. */
  price: number;
  /** The "from" price; equal to `price` when the variant is not on sale. */
  listPrice: number;
  /** null = available without stock tracking, 0 = sold out, n = tracked quantity. */
  stock: number | null;
  /** src of the image that shows this variant (one of `Product.images`). */
  image: string | null;
};

export type Image = { src: string; alt?: string };

export type Product = {
  /** Stable identity across runs and the default handle: a URL-safe slug. */
  key: string;
  name: string;
  descriptionHtml: string;
  brand: string;
  seo: { title: string; description: string };
  /** Category paths; a category always comes with its ancestors. */
  categories: string[];
  /** Option names, in variant `optionValues` order: ["Cor", "Tamanho"]. */
  options: string[];
  variants: Variant[];
  /** Ordered; the first is the lead image. */
  images: Image[];
  published: boolean;
  /** Source storefront paths of this product, for redirects: "/camiseta-x-040/p". */
  legacyUrls: string[];
  /**
   * Keys of products an earlier run may have loaded separately and this one now merges (e.g. one
   * product per colour, grouped later). A target deletes those once this product exists.
   */
  supersedes: string[];
  source: { platform: string; ids: string[] };
};

/** A lossy decision, written so nobody has to rediscover it: price borrowed, category dropped, images capped. */
export type Divergence = { key: string; kind: string; detail?: string };

/**
 * `full`: the products are the catalog. `membership`: the products already exist and this run only
 * adds them to `categories` (a collections import) — a target must not overwrite their content.
 */
type CatalogMode = "full" | "membership";

export type CatalogMeta = { source: string; mode: CatalogMode; scope: string };

/** Storefront assets a source can extract and a sink can place. */
export type BannerSlide = {
  desktop: string;
  mobile: string;
  alt?: string;
  href?: string;
};
export type Banner = { path: string; slides: BannerSlide[] };
export type VideoRef = { ref: string; url: string };
/** A colour of a product and where its swatch thumbnail lives on the source. */
export type Swatch = {
  product: string;
  color: string;
  colorId: string;
  /** Per-colour thumbnail shared by every product in that colour. */
  colorThumb?: string;
  /** Per-product thumbnail (a printed fabric has no flat colour). */
  productThumb?: string;
};
