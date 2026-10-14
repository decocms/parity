/**
 * The shapes that cross phase boundaries (and land on disk under the run dir), plus the seam the
 * source platform sits behind.
 */

/** VTEX category tree node (`/api/catalog_system/pub/category/tree/<depth>`). */
export type VtexCategory = {
  id: number;
  name: string;
  url: string;
  Title?: string;
  MetaTagDescription?: string;
  children: VtexCategory[];
};

type Offer = { Price?: number; ListPrice?: number; AvailableQuantity?: number };

export type VtexItem = {
  itemId: string;
  complementName?: string;
  referenceId?: { Key?: string; Value?: string }[] | null;
  images?: { imageId?: string; imageUrl: string }[];
  sellers?: { commertialOffer?: Offer }[];
  /** SKU specs (colour, size…) arrive as top-level string arrays keyed by spec name. */
  [spec: string]: unknown;
};

/** A product of the public search API, as returned (plus `_collections` added by extract). */
export type VtexProduct = {
  productId: string;
  linkText: string;
  productName: string;
  productTitle?: string;
  brand?: string;
  description?: string;
  metaTagDescription?: string;
  productReference?: string;
  categoriesIds: string[];
  items: VtexItem[];
  _collections?: string[];
  /** Product specs, same convention as on items. */
  [spec: string]: unknown;
};

export type Collection = { path: string; name: string; clusterId: string; products: number };

/** `source/categories.json` */
export type SourceCategories = {
  scope: string;
  /** Category ids of the scope chain; empty when the scope is derived from the products. */
  selected: number[];
  tree: VtexCategory[];
  collections?: Collection[];
  skipped?: string[];
};

/**
 * What extract needs from a source platform. One implementation (VTEX); the interface exists so
 * extract is tested against an in-memory source instead of HTTP.
 */
export interface Source {
  listCategories(): Promise<VtexCategory[]>;
  /** Products of one category chain (ids from the root), up to `max`. */
  listProducts(
    chain: number[],
    opts: { max: number; onlyAvailable?: boolean },
  ): Promise<VtexProduct[]>;
  /** Every colour product of one model ("style"), sold-out ones included. */
  siblings(style: string): Promise<VtexProduct[]>;
  /** Collections and up to `perCollection` products each (available first). */
  collections(perCollection: number): Promise<{
    collections: Collection[];
    skipped: string[];
    products: Map<string, VtexProduct[]>;
  }>;
}

export type Localized = Record<string, string>;

export type ModelVariant = {
  sku: string;
  price: string;
  promotional_price: string | null;
  stock_management: boolean;
  /** null = unlimited (available on the source); 0 = sold out. */
  stock: number | null;
  values: Localized[];
  /** Source URL of the variant's first image; becomes `image_id` once images exist on the target. */
  imageSrc: string | null;
};

export type ModelPayload = {
  name: Localized;
  description: Localized;
  handle: Localized;
  brand: string;
  seo_title: Localized;
  seo_description: Localized;
  attributes: Localized[];
  variants: ModelVariant[];
  images: { src: string; position: number }[];
  published: boolean;
  tags: string;
};

export type Divergence = { key: string; kind: string; detail?: string };

/** One line of `model/products.jsonl`. */
export type ModelProduct = {
  /** Target handle; the idempotency key. */
  key: string;
  /** Source slugs this product replaces (one per colour product). */
  legacy: string[];
  /** Handles the colour products had on their own — earlier runs may have created them. */
  members: string[];
  groupKey: string;
  categoryPaths: string[];
  /** Content hash of the payload without the run tag. */
  hash: string;
  payload: ModelPayload;
};

/** One entry of `model/categories.json`. */
export type ModelCategory = {
  path: string;
  parentPath: string | null;
  name: Localized;
  handle: Localized;
  seo_title: Localized;
  seo_description: Localized;
};
