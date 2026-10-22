import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { cacheDir, hash, pool, write } from "../../engine/io.ts";
import type { BannerSlide, Swatch } from "../../model.ts";
import type { Ctx, Sink, SinkSession } from "../../modules.ts";

const IMG_DIR = "public/swatches";
const URL_BASE = "/swatches";

/** Width/height from a JPEG, PNG, GIF or WebP header — the CMS block reserves the space (CLS). */
export function dimensions(b: Buffer): { width: number; height: number } {
  if (b.toString("ascii", 0, 4) === "RIFF" && b.toString("ascii", 8, 12) === "WEBP") {
    const f = b.toString("ascii", 12, 16);
    if (f === "VP8X") return { width: 1 + b.readUIntLE(24, 3), height: 1 + b.readUIntLE(27, 3) };
    if (f === "VP8L")
      return {
        width: 1 + (b.readUInt16LE(21) & 0x3fff),
        height: 1 + ((b.readUInt32LE(21) >> 14) & 0x3fff),
      };
    return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
  }
  if (b.toString("ascii", 0, 3) === "GIF") return { width: b.readUInt16LE(6), height: b.readUInt16LE(8) };
  if (b.readUInt32BE(0) === 0x89504e47) return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  let o = 2;
  while (o + 9 <= b.length) {
    const marker = b[o + 1]!;
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker))
      return { height: b.readUInt16BE(o + 5), width: b.readUInt16BE(o + 7) };
    o += 2 + b.readUInt16BE(o + 2);
  }
  throw new Error("unsupported image");
}

/**
 * The storefront's colour lookup key — accents out, trimmed, lowercased. A contract with the
 * template's swatch component (`colorKey`): change one, change both.
 */
export const colorKey = (s: string) =>
  s
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .trim()
    .toLowerCase();

type Thumb = { product: string; key: string; colorFile?: string; productFile?: string };

/**
 * Global colour key → thumb (the most common colour file wins; collisions are reported), plus the
 * per-product overrides — only where they differ from the global lookup (a printed fabric, or a
 * product pinned to the losing file of a collision).
 */
export function resolveSwatches(thumbs: Thumb[]) {
  const votes = new Map<string, Map<string, number>>();
  for (const t of thumbs)
    if (t.colorFile) {
      const v = votes.get(t.key) ?? new Map<string, number>();
      votes.set(t.key, v);
      v.set(t.colorFile, (v.get(t.colorFile) ?? 0) + 1);
    }
  const byColor: Record<string, string> = {};
  const collisions: string[] = [];
  for (const [key, v] of votes) {
    const ranked = [...v].sort((a, b) => b[1] - a[1]);
    byColor[key] = ranked[0]![0];
    if (ranked.length > 1) collisions.push(`${key}: ${ranked.map(([f, n]) => `${f}(${n})`).join(" ")}`);
  }
  const byProduct: Record<string, Record<string, string>> = {};
  for (const t of thumbs) {
    const url = t.productFile ?? t.colorFile;
    if (!url || url === byColor[t.key]) continue;
    byProduct[t.product] = { ...byProduct[t.product], [t.key]: url };
  }
  return { byColor, byProduct, collisions };
}

async function download(url: string): Promise<{ buf: Buffer; type: string } | null> {
  const r = await fetch(url, { signal: AbortSignal.timeout(60_000) }).catch(() => null);
  if (!r?.ok) {
    console.warn(`deco-tanstack: ${r?.status ?? "network error"} ${url}`);
    return null;
  }
  return { buf: Buffer.from(await r.arrayBuffer()), type: (r.headers.get("content-type") ?? "").split(";")[0]! };
}

function open(ctx: Ctx): SinkSession {
  const out = ctx.opts.out as string | undefined;
  const bucket = ctx.opts.r2Bucket as string | undefined;
  const publicUrl = (ctx.opts.r2PublicUrl as string | undefined)?.replace(/\/$/, "");
  if (bucket && !publicUrl) throw new Error("deco-tanstack: --to-r2-bucket needs --to-r2-public-url");
  const upload = ctx.yes && !!bucket;

  return {
    /** Every non-product page of the candidate sitemap (one level of sitemap index followed). */
    async pages() {
      if (!ctx.storefront) throw new Error("deco-tanstack: --storefront is required (its sitemap lists the pages)");
      const locs = async (url: string) =>
        [...(await (await fetch(url, { signal: AbortSignal.timeout(60_000) })).text()).matchAll(/<loc>([^<]*)<\/loc>/g)].map((m) => m[1]!.trim());
      const urls: string[] = [];
      for (const loc of await locs(`${ctx.storefront.replace(/\/$/, "")}/sitemap.xml`))
        urls.push(...(/\.xml(\?|$)/.test(loc) ? await locs(loc) : [loc]));
      const paths = urls
        .map((u) => new URL(u).pathname.replace(/(.)\/$/, "$1"))
        .filter((p) => p !== "/" && !p.startsWith("/produtos/") && !p.endsWith("/p"));
      return [...new Set(paths)].sort();
    },

    /**
     * Hero banners → the category-banner CMS block. Images are rehosted on R2 only with --yes and
     * --to-r2-bucket (the deco image CDN 403s on r2.dev, so the block references the public bucket
     * URL directly); otherwise the block points at the source images.
     */
    async banners(banners) {
      if (!banners.length) throw new Error("deco-tanstack: no banner to write — an empty block would wipe the CMS banners");
      const assets = new Map<string, Promise<{ url: string; width: number; height: number } | null>>();
      const asset = (src: string) => {
        let p = assets.get(src);
        if (!p) {
          p = (async () => {
            const got = await download(src);
            if (!got) return null;
            const ext = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" }[got.type];
            if (!ext) return null;
            const size = dimensions(got.buf);
            if (!upload) return { url: src, ...size };
            const key = `banners/${hash(src)}.${ext}`;
            const file = join(cacheDir("banners"), `${hash(src)}.${ext}`);
            write(file, got.buf);
            execFileSync(
              "npx",
              ["wrangler", "r2", "object", "put", `${bucket}/${key}`, "--file", file, "--content-type", got.type, "--remote"],
              { stdio: "pipe" },
            );
            return { url: `${publicUrl}/${key}`, ...size };
          })();
          assets.set(src, p);
        }
        return p;
      };
      const slide = async (s: BannerSlide) => {
        const [d, m] = await Promise.all([asset(s.desktop), asset(s.mobile)]);
        if (!d || !m) return null;
        return {
          desktop: d.url,
          desktopWidth: d.width,
          desktopHeight: d.height,
          mobile: m.url,
          mobileWidth: m.width,
          mobileHeight: m.height,
          alt: s.alt,
          href: s.href,
        };
      };
      const rows = (
        await pool(banners, 3, async (b) => {
          const slides = (await Promise.all(b.slides.map(slide))).filter((s) => s !== null);
          const [main, ...extra] = slides;
          return main ? { path: b.path, ...main, ...(extra.length ? { extraSlides: extra } : {}) } : null;
        })
      ).filter((r) => r !== null);
      if (!rows.length) throw new Error("deco-tanstack: every banner image failed to download");
      // deco block files are URL-encoded on disk
      const file = out ?? ".deco/blocks/Category%20Banner%20-%2001.json";
      write(file, `${JSON.stringify({ banners: rows, __resolveType: ctx.opts.bannerSection }, null, 2)}\n`);
      console.log(`banners: ${rows.length}/${banners.length} pages written → ${file}`);
      console.log(
        upload
          ? `banners: ${assets.size} images rehosted on r2://${bucket}`
          : "banners: images NOT rehosted — the block points at the source CDN. Pass --yes --to-r2-bucket --to-r2-public-url to rehost.",
      );
    },

    /** `{ refs, urls }`: `urls` only for videos that are not `<--to-video-base>/<ref>.mp4`. */
    async videos(videos) {
      const base = (ctx.opts.videoBase as string | undefined)?.replace(/\/$/, "");
      const refs = videos.map((v) => v.ref).sort();
      const urls = Object.fromEntries(
        videos.filter((v) => !base || v.url !== `${base}/${v.ref}.mp4`).map((v) => [v.ref, v.url]),
      );
      const file = out ?? "src/components/product/pdp/gallery/videoRefs.json";
      write(file, `${JSON.stringify({ refs, urls })}\n`);
      console.log(`videos: ${refs.length} refs, ${Object.keys(urls).length} custom URLs → ${file}`);
    },

    /** Downloads the thumbs into public/swatches/{c,p}/ and writes the lookup the swatch component reads. */
    async swatches(swatches: Swatch[]) {
      const fetchTo = async (url: string, file: string) => {
        if (existsSync(file)) return true;
        const got = await download(url);
        if (got) write(file, got.buf);
        return !!got;
      };
      const colorOk = new Map<string, boolean>();
      await pool([...new Set(swatches.map((s) => s.colorThumb).filter((x) => x !== undefined))], 4, async (url) => {
        colorOk.set(url, await fetchTo(url, `${IMG_DIR}/c/${hash(url)}.jpg`));
      });
      const productOk = new Map<string, boolean>();
      await pool([...new Set(swatches.map((s) => s.productThumb).filter((x) => x !== undefined))], 4, async (url) => {
        productOk.set(url, await fetchTo(url, `${IMG_DIR}/p/${hash(url)}.jpg`));
      });
      const thumbs: Thumb[] = swatches.map((s) => ({
        product: s.product,
        key: colorKey(s.color),
        colorFile: s.colorThumb && colorOk.get(s.colorThumb) ? `${URL_BASE}/c/${hash(s.colorThumb)}.jpg` : undefined,
        productFile:
          s.productThumb && productOk.get(s.productThumb) ? `${URL_BASE}/p/${hash(s.productThumb)}.jpg` : undefined,
      }));
      const { byColor, byProduct, collisions } = resolveSwatches(thumbs);
      for (const c of collisions) console.warn(`swatches: colour collision ${c}`);
      if (!Object.keys(byColor).length && !Object.keys(byProduct).length)
        throw new Error("deco-tanstack: no swatch thumbnail could be downloaded");
      const file = out ?? "src/components/product/card/swatches.json";
      write(file, `${JSON.stringify({ byColor, byProduct })}\n`);
      const keys = new Set(thumbs.map((t) => t.key));
      console.log(
        `swatches: ${Object.keys(byColor).length} colours, ${[...keys].filter((k) => !byColor[k]).length} without a thumb, ${Object.keys(byProduct).length} products with overrides → ${file}`,
      );
    },
  };
}

export const decoTanstack: Sink = {
  name: "deco-tanstack",
  description:
    "deco TanStack storefront: CMS blocks under .deco/blocks/, site JSON under src/, images under public/. Run from the site repo.",
  options: [
    { name: "out", arg: "<file>", description: "deco-tanstack: file to write (default: the template's path for that asset)" },
    { name: "r2-bucket", arg: "<name>", description: "deco-tanstack (banners): rehost images on this R2 bucket (with --yes; uses wrangler)" },
    { name: "r2-public-url", arg: "<url>", description: "deco-tanstack (banners): public origin of that bucket" },
    {
      name: "banner-section",
      arg: "<type>",
      description: "deco-tanstack (banners): the block's __resolveType",
      default: "site/sections/Category/CategoryBanner.tsx",
    },
    { name: "video-base", arg: "<url>", description: "deco-tanstack (videos): URLs equal to <base>/<ref>.mp4 are left out of the custom map" },
  ],
  open,
};
