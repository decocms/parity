import type { Call } from "../../engine/http.ts";
import { type StoreImage, type StoreProduct, type StoreVariant, listAll } from "./client.ts";
import type { NsVariant } from "./map.ts";

/**
 * Photo identity across the source CDN and Nuvemshop: the file name without extension, cut at the
 * first "-". The store re-serves `…/0098724054_01.jpg` as `…/products/0098724054_01-<hash>-1024-1024.webp`.
 */
export const photoId = (src: string) =>
  (String(src).split("?")[0]!.split("/").pop() ?? "")
    .toLowerCase()
    .replace(/\.[a-z0-9]+$/, "")
    .split("-")[0]!;

/** After a create: point each variant at its image (image ids only exist once uploaded). */
export async function linkVariantImages(
  api: { call: Call },
  created: StoreProduct,
  sent: { src: string }[],
  variants: NsVariant[],
) {
  const got = [...(created.images ?? [])].sort((a, b) => a.position - b.position);
  const idBySrc = new Map(sent.map((im, i) => [im.src, got[i]?.id]));
  const patch = (created.variants ?? [])
    .map((cv) => {
      const src = variants.find((v) => v.sku === cv.sku)?.imageSrc;
      return { id: cv.id, image_id: src ? idBySrc.get(src) : undefined };
    })
    .filter((x) => x.image_id);
  if (patch.length) await api.call("PATCH", `/products/${created.id}/variants`, patch);
}

/**
 * Re-run on an existing product: make the store gallery match the model. Upload what is missing
 * FIRST (images dead on the source CDN are skipped), delete stale images only after every upload
 * succeeded — any failure throws with the old gallery intact. Same gallery → reads only.
 */
export async function syncImages(
  api: { call: Call },
  id: number,
  want: { src: string }[],
  variants: NsVariant[],
) {
  const have = await listAll<StoreImage>(api, `/products/${id}/images`);
  const wantIds = new Set(want.map((w) => photoId(w.src)));
  const haveIds = new Set(have.map((h) => photoId(h.src)));
  const missing = want.filter((w) => !haveIds.has(photoId(w.src)));
  const stale = have.filter((h) => !wantIds.has(photoId(h.src)));
  if (!missing.length && !stale.length) {
    // same files: only fix the order
    const order = [...have].sort((x, y) => x.position - y.position);
    for (const [i, w] of want.entries()) {
      const h = order.find((o) => photoId(o.src) === photoId(w.src));
      if (h && h.position !== i + 1)
        await api.call("PUT", `/products/${id}/images/${h.id}`, { position: i + 1 });
    }
    return;
  }
  const idOf = new Map(have.map((h) => [photoId(h.src), h.id]));
  for (const im of missing) {
    try {
      const r = await api.call<{ id: number }>("POST", `/products/${id}/images`, {
        src: im.src,
        position: want.indexOf(im) + 1,
      });
      idOf.set(photoId(im.src), r.json?.id);
    } catch (e) {
      // dead on the source CDN: skipped; anything else aborts before deleting
      if (!/Remote image not found/.test((e as Error).message)) throw e;
    }
  }
  for (const h of stale) await api.call("DELETE", `/products/${id}/images/${h.id}`);
  const cur = await listAll<StoreVariant>(api, `/products/${id}/variants`);
  const patch = cur
    .map((cv) => ({
      id: cv.id,
      image_id: idOf.get(photoId(variants.find((v) => v.sku === cv.sku)?.imageSrc ?? "")),
    }))
    .filter((x) => x.image_id);
  if (patch.length) await api.call("PATCH", `/products/${id}/variants`, patch);
}
