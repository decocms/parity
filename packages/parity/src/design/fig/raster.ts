// SVG → PNG with resvg's WASM build (parity ships no native modules). The WASM is
// initialised once per process; the .wasm file is resolved from node_modules at run time,
// so it keeps working when parity is bundled into dist/cli.js with the dep external.
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { Resvg, initWasm } from "@resvg/resvg-wasm";
import { type RenderArea, renderSvg } from "./render-svg.ts";
import type { Scene } from "./scene.ts";

let ready: Promise<void> | undefined;
function initResvg(): Promise<void> {
  ready ??= readFile(
    createRequire(import.meta.url).resolve("@resvg/resvg-wasm/index_bg.wasm"),
  ).then((wasm) => initWasm(wasm));
  return ready;
}

const mime = (b: Uint8Array) =>
  b[0] === 0x89
    ? "image/png"
    : b[0] === 0xff
      ? "image/jpeg"
      : b[0] === 0x47
        ? "image/gif"
        : "image/webp";

/** SVG string → PNG at `scale`. Text is already outlines, so no fonts are loaded. */
export async function svgToPng(svg: string, scale: number): Promise<Uint8Array> {
  await initResvg();
  const r = new Resvg(svg, { fitTo: { mode: "zoom", value: scale } });
  const img = r.render();
  const png = img.asPng();
  img.free();
  r.free();
  return png;
}

/** Node → PNG. Only the images the node uses are fetched (by sha1). */
export async function rasterize(
  scene: Scene,
  nodeId: string,
  scale: number,
  image: (sha1: string) => Promise<Uint8Array | undefined>,
  descendant?: string,
  area: RenderArea = "box",
) {
  const {
    svg: raw,
    width,
    height,
    missing,
  } = renderSvg(scene, nodeId, {
    imageHref: (hash) => `img:${hash}`,
    descendant,
    area,
  });
  const hashes = [...new Set([...raw.matchAll(/img:([0-9a-f]{40})/g)].map((m) => m[1]!))];
  const uris = new Map<string, string>();
  for (const h of hashes) {
    const b = await image(h);
    // missing image → transparent pixel, like Figma's placeholder; reported, so a judge never
    // compares the candidate's real image against a hole.
    if (!b) missing.push(`image ${h} is not in the file`);
    uris.set(h, b ? `data:${mime(b)};base64,${Buffer.from(b).toString("base64")}` : "data:,");
  }
  const svg = raw.replace(/img:([0-9a-f]{40})/g, (_, h) => uris.get(h) ?? "data:,");
  return { png: await svgToPng(svg, scale), svg: raw, width, height, missing };
}
