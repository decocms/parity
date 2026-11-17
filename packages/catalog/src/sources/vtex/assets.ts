import { join } from "node:path";
import { pool, readJsonl } from "../../engine/io.ts";
import type { Banner, BannerSlide, Swatch, VideoRef } from "../../model.ts";
import type { Catalog, Ctx } from "../../modules.ts";
import { type VtexProduct, skuOf, vtexGet, vtexHtml } from "./api.ts";
import { optsOf } from "./extract.ts";

type FsSlide = {
  desktopImage?: { src?: string; alt?: string };
  mobileImage?: { src?: string; alt?: string };
  link?: { url?: string };
  mediaType?: string;
};
type FsSection = { name?: string; data?: { slides?: FsSlide[] } };

/**
 * The PLP hero of a FastStore page: the `BannerSlider` section ABOVE the `ProductGallery` in
 * `__NEXT_DATA__`. A BannerSlider below the grid is a footer banner, not the hero.
 */
export function findSlides(html: string): BannerSlide[] {
  const m = html.match(/<script id="__NEXT_DATA__"[^>]*>(.*?)<\/script>/s);
  if (!m) return [];
  let sections: FsSection[] = [];
  try {
    sections = JSON.parse(m[1]!)?.props?.pageProps?.page?.sections ?? [];
  } catch {
    return [];
  }
  const gallery = sections.findIndex((s) => s?.name === "ProductGallery");
  const banner = sections
    .slice(0, gallery < 0 ? undefined : gallery)
    .find((s) => s?.name === "BannerSlider");
  return (banner?.data?.slides ?? [])
    .filter((s) => (s.mediaType ?? "image") === "image")
    .flatMap((s) => {
      const desktop = s.desktopImage?.src || s.mobileImage?.src;
      if (!desktop) return [];
      return [
        {
          desktop,
          mobile: s.mobileImage?.src || desktop,
          alt: s.desktopImage?.alt || s.mobileImage?.alt || undefined,
          href: s.link?.url || undefined,
        },
      ];
    });
}

/** Hero banners of the given storefront paths, read from the same paths on the source. */
async function banners(ctx: Ctx, paths: string[]): Promise<Banner[]> {
  const o = optsOf(ctx);
  const found = await pool(paths, 3, async (path) => {
    const html = await vtexHtml(o.url, path);
    const slides = html ? findSlides(html) : [];
    return slides.length ? { path, slides } : null;
  });
  return found.filter((b) => b !== null);
}

const PAGE = 50;
// VTEX's search refuses _from beyond 2500, so a prefix with more hits is split by its next digit
const MAX_OFFSET = 2500;
const DIGITS = [..."0123456789"];

/**
 * Product references whose VTEX item lists `Videos` — the PDP gallery's allowlist. The store renders a
 * <video> only for these; the video bucket usually holds more files than the catalog lists, so
 * deriving the URL and probing the bucket would show videos the source does not.
 */
async function videos(ctx: Ctx): Promise<VideoRef[]> {
  const o = optsOf(ctx);
  const search = (prefix: string, from: number, to: number) =>
    vtexGet<VtexProduct[]>(
      o.url,
      `/api/catalog_system/pub/products/search?fq=alternateIds_RefId:${prefix}*&_from=${from}&_to=${to}`,
    );
  const seen = new Set<string>();
  const out = new Map<string, string>();
  let reached = 0;
  const crawl = async (prefix: string): Promise<void> => {
    const { total = 0 } = await search(prefix, 0, 0);
    if (!total) return;
    if (total > MAX_OFFSET && prefix.length < 12) {
      for (const d of DIGITS) await crawl(prefix + d);
      return;
    }
    if (total > MAX_OFFSET)
      console.warn(`videos: ${prefix}* has ${total} products, only the first ${MAX_OFFSET} are reachable`);
    reached += Math.min(total, MAX_OFFSET);
    for (let from = 0; from < Math.min(total, MAX_OFFSET); from += PAGE) {
      let body: VtexProduct[];
      try {
        body = (await search(prefix, from, from + PAGE - 1)).body;
      } catch {
        // VTEX 500s on a page holding a broken product: take that page one product at a time
        body = [];
        for (let i = from; i < Math.min(from + PAGE, total); i++)
          body.push(
            ...(await search(prefix, i, i).then(
              (r) => r.body,
              () => {
                console.warn(`videos: skip ${prefix}* #${i}`);
                return [];
              },
            )),
          );
      }
      for (const p of body) {
        const ref = String(p.productReference ?? "");
        if (!ref || seen.has(ref)) continue;
        seen.add(ref);
        // the first item's Videos: later items of a few products list one the store does not show
        const v = (p.items?.[0]?.Videos as string[] | undefined)?.[0];
        if (v) out.set(ref, String(v));
      }
    }
  };
  await pool(DIGITS, 4, crawl); // four root prefixes at a time keeps the public API happy
  if (!seen.size) throw new Error("videos: the RefId crawl reached no product");
  // RefIds starting with a letter are invisible to a digit-prefix crawl: say how much was missed
  const { total: catalog } = await vtexGet<VtexProduct[]>(o.url, "/api/catalog_system/pub/products/search?_from=0&_to=0");
  if (catalog && reached < catalog)
    console.warn(`videos: crawled ${reached} of ${catalog} products — the rest have non-numeric RefIds`);
  console.log(`videos: ${seen.size} products crawled, ${out.size} with a video`);
  return [...out].sort(([a], [b]) => a.localeCompare(b)).map(([ref, url]) => ({ ref, url }));
}

/**
 * Swatch thumbnails as the source shows them: per colour a `color-thumb-<id>.jpg` uploaded to the
 * account's files, per product the SKU image labelled as the print (a printed fabric has no flat
 * colour). Joined to the canonical catalog by SKU, so the colour and product are the canonical ones.
 */
async function swatches(ctx: Ctx, catalog: Catalog): Promise<Swatch[]> {
  const colorIdSpec = String(ctx.opts.colorIdSpec ?? "ID_COR_ORIGINAL");
  const thumb = String(ctx.opts.colorThumb ?? "color-thumb-{id}.jpg");
  const printLabel = String(ctx.opts.printLabel ?? "estampada").toLowerCase();
  const bySku = new Map<string, { product: string; color: string }>();
  for (const p of catalog.products) {
    const ci = p.options.findIndex((x) => x.toLowerCase() === "cor");
    for (const v of p.variants) {
      const color = v.optionValues[ci < 0 ? 0 : ci];
      if (color) bySku.set(v.sku, { product: p.key, color });
    }
  }
  const out = new Map<string, Swatch>();
  for (const p of readJsonl<VtexProduct>(join(ctx.home, "products.jsonl")))
    for (const it of p.items ?? []) {
      const hit = bySku.get(skuOf(it));
      const colorId = (it[colorIdSpec] as string[] | undefined)?.[0];
      if (!hit || !colorId) continue;
      // the account's file host: https://<account>.vteximg.com.br/arquivos
      const files = /^(https?:\/\/[^/]+\/arquivos)\//.exec(it.images?.[0]?.imageUrl ?? "")?.[1];
      if (!files) continue;
      const key = `${hit.product}|${hit.color}`;
      const s = out.get(key) ?? { ...hit, colorId, colorThumb: `${files}/${thumb.replace("{id}", colorId)}` };
      const print = it.images?.find((i) => (i.imageLabel ?? "").toLowerCase() === printLabel);
      if (print?.imageId)
        s.productThumb = `${files}/ids/${print.imageId}-30-30/${print.imageUrl.split("?")[0]!.split("/").pop()}`;
      out.set(key, s);
    }
  if (!out.size)
    throw new Error(`swatches: no SKU of the catalog carries "${colorIdSpec}" (check --from-color-id-spec)`);
  return [...out.values()];
}

export const assets = { banners, videos, swatches };
