/** Synthetic VTEX search shapes. Every name, id and URL here is invented. */

import type { VtexCategory, VtexItem, VtexProduct } from "../../src/types.ts";

export const HOST = "https://shop.example.test";

const offer = (Price: number, ListPrice: number, AvailableQuantity: number) => ({
  sellers: [{ commertialOffer: { Price, ListPrice, AvailableQuantity } }],
});

export const photo = (id: string, file: string) => ({
  imageId: id,
  imageUrl: `https://img.example.test/arquivos/ids/${id}/${file}?v=1`,
});

export function item(o: {
  id: string;
  ref?: string;
  colour?: string;
  shade?: string;
  size?: string;
  images?: { imageId: string; imageUrl: string }[];
  price?: [number, number, number];
}): VtexItem {
  const [p, l, q] = o.price ?? [100, 100, 5];
  return {
    itemId: o.id,
    referenceId: o.ref ? [{ Key: "RefId", Value: o.ref }] : [],
    ...(o.colour ? { COR: [o.colour] } : {}),
    ...(o.shade ? { DESC_COR_ORIGINAL: [o.shade] } : {}),
    ...(o.size ? { Tamanho: [o.size] } : {}),
    images: o.images ?? [],
    ...offer(p, l, q),
  };
}

export function product(o: Partial<VtexProduct> & { id: string; slug: string }): VtexProduct {
  const { id, slug, ...rest } = o;
  return {
    productId: id,
    linkText: slug,
    productName: "Basic Tee",
    productTitle: "Basic Tee | Shop",
    brand: "Acme",
    description: "<p>Soft cotton tee.</p>",
    metaTagDescription: "A soft tee",
    productReference: "1234567001",
    categoriesIds: ["/1/2/"],
    items: [item({ id: `${id}-1`, colour: "Black", size: "M" })],
    ...rest,
  };
}

/** men (1) → tees (2), women (3) → dresses (4) */
export const tree: VtexCategory[] = [
  {
    id: 1,
    name: "Men",
    url: `${HOST}/men`,
    Title: "Men's clothing",
    children: [{ id: 2, name: "Tees", url: `${HOST}/men/tees`, children: [] }],
  },
  {
    id: 3,
    name: "Women",
    url: `${HOST}/women`,
    children: [{ id: 4, name: "Dresses", url: `${HOST}/women/dresses`, children: [] }],
  },
];
