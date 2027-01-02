import { readFileSync, writeFileSync } from "node:fs";
import * as cheerio from "cheerio";
import { PNG } from "pngjs";
import type { CaptureResult, HeatmapSide } from "../commands/heatmap.ts";
import { readPngSize } from "../diff/noise-mask.ts";
import { type BoxNode, NON_RENDERED } from "./box-tree.ts";
import type { GoldenPage } from "./golden-read.ts";

/** Something of production's that floats over the component in the recorded frame. px of the component's crop. */
export interface Covered {
  x: number;
  y: number;
  width: number;
  height: number;
  name: string;
}

/**
 * What the recorded page had fixed to the screen over this component: a cookie notice, a buy bar. They are part of
 * the frame, so the crop shows them where the component is, and no work on the component can reproduce that (a
 * product page's card was sent back twice for the store's cookie notice). A component that is itself fixed, or sits
 * inside something fixed, is its own subject: nothing covers it.
 */
function coveredBy(g: GoldenPage, tree: readonly BoxNode[], node: BoxNode, dpr: number): Covered[] {
  const inFixed = tree.some(
    (n) => (n.key === node.key || node.key.startsWith(`${n.key}>`)) && n.styles.position === "fixed",
  );
  if (inFixed) return [];
  const r = node.rect;
  // As the frame shows it: an accepted cookie banner is out of it.
  const fixed = g.cap.consent?.fixedElements ?? g.cap.fixedElements;
  return (fixed?.elements ?? []).flatMap((e) => {
    const paints =
      e.hasBackgroundImage || !/^(transparent|rgba\(.*,\s*0\))$/.test(e.backgroundColor) || e.borderBottomWidth > 0;
    if (e.position !== "fixed" || e.visibility !== "visible" || e.opacity === 0 || !paints) return [];
    // The full-page frame is taken at the top of the page, where the screen's coordinates are the document's.
    const x = Math.max(e.rect.x, r.x);
    const y = Math.max(e.rect.y, r.y);
    const width = Math.min(e.rect.x + e.rect.width, r.x + r.width) - x;
    const height = Math.min(e.rect.y + e.rect.height, r.y + r.height) - y;
    if (width <= 0 || height <= 0) return [];
    const at = { x: (x - r.x) * dpr, y: (y - r.y) * dpr, width: width * dpr, height: height * dpr };
    return [{ ...at, name: `${e.landmark.tag}${e.landmark.label ? ` "${e.landmark.label}"` : ""}` }];
  });
}

/**
 * Prod's side of `heatmap --selector` cut out of a recording, so a component check loads only the candidate.
 *
 * The recording holds, for one page and viewport, the full-page frame, its repeat, the box tree of `body` read
 * right after them, and the DOM (`cap.html`). A box tree node is named by its structural path (`body>div[1]>
 * header[0]`), not by a selector, so the selector is resolved in the recorded DOM, its element's path is spelled
 * the way `readBoxTree` spells it, and that node's box is what is cut from both frames. Every step that cannot be
 * sure says why, and the caller reads prod live instead: a guess here would compare the candidate against some other
 * element of the page, and a clean answer about the wrong element is the failure this file must not produce.
 */

export interface Placement {
  /** Document coordinates, CSS px. */
  x: number;
  y: number;
  width: number;
  height: number;
  /** Space to the previous / next element sibling's box; null when there is none to measure against. */
  gapAbove: number | null;
  gapBelow: number | null;
  /** The page's own width: a centred component moves with it, which is not the component's doing. */
  pageWidth: number | null;
}

/** The structural path `readBoxTree` would give `el` from `body`, or null when it is not under `body`. */
// biome-ignore lint/suspicious/noExplicitAny: cheerio's node types differ between its majors
export function boxKeyOf($: cheerio.CheerioAPI, el: any): string | null {
  const parts: string[] = [];
  let cur = el;
  while (cur && cur.type === "tag") {
    const tag = String(cur.name).toLowerCase();
    if (tag === "body") return ["body", ...parts].join(">");
    if (NON_RENDERED.includes(tag)) return null;
    // Index among same-tag element siblings, as the reader counts them.
    let i = 0;
    for (let s = cur.prev; s; s = s.prev)
      if (s.type === "tag" && String(s.name).toLowerCase() === tag) i++;
    parts.unshift(`${tag}[${i}]`);
    cur = cur.parent;
  }
  return null;
}

/**
 * A CSS selector for the element at a box-tree key: `body>div[2]>header[0]` → `body > div:nth-of-type(3) >
 * header:nth-of-type(1)`. The reader counts same-tag siblings and skips only tags that are never a `div` or a
 * `section`, so `nth-of-type` counts the same siblings.
 */
export function boxKeySelector(key: string): string {
  return key
    .split(">")
    .map((seg) => {
      const m = seg.match(/^([a-z][a-z0-9-]*)\[(\d+)\]$/i);
      return m ? `${m[1]}:nth-of-type(${Number(m[2]) + 1})` : seg;
    })
    .join(" > ");
}

const squash = (s: string) => s.replace(/\s+/g, " ").trim().slice(0, 40) || null;

/** The neighbours' gaps of `node` among its siblings in a pre-order box tree. */
export function gapsOf(
  nodes: readonly BoxNode[],
  node: BoxNode,
): Pick<Placement, "gapAbove" | "gapBelow"> {
  const parent = node.key.slice(0, node.key.lastIndexOf(">"));
  const siblings = nodes.filter(
    (n) => n.depth === node.depth && n.key.slice(0, n.key.lastIndexOf(">")) === parent,
  );
  const at = siblings.findIndex((n) => n.key === node.key);
  const prev = siblings[at - 1];
  const next = siblings[at + 1];
  const r = node.rect;
  return {
    gapAbove: prev ? round(r.y - (prev.rect.y + prev.rect.height)) : null,
    gapBelow: next ? round(next.rect.y - (r.y + r.height)) : null,
  };
}
const round = (n: number) => Math.round(n * 100) / 100;

/** `frames`: decoded frames by path, for a caller cutting many boxes from one frame (a page decodes to tens of MB). */
export function crop(
  src: string,
  dst: string,
  r: BoxNode["rect"],
  dpr: number,
  frames?: Map<string, PNG>,
): string | null {
  const png = frames?.get(src) ?? PNG.sync.read(readFileSync(src));
  frames?.set(src, png);
  // The whole pixels that hold the box, as Playwright takes a live element's (`enclosingIntRect`). Rounding the height
  // instead gave 4872 px where the live side has 4873, and two sizes are never judged: always `inconclusive`.
  const px = Math.floor(r.x + 1e-3);
  const py = Math.floor(r.y + 1e-3);
  const x = Math.round(px * dpr);
  const y = Math.round(py * dpr);
  // Up to the page's own edge: a box that ends on a fraction there has no next pixel to take.
  const within = (to: number, edge: number) => (to - edge > 0 && to - edge <= dpr ? edge : to);
  const w = within(Math.round(Math.ceil(r.x + r.width - 1e-3) * dpr), png.width) - x;
  const h = within(Math.round(Math.ceil(r.y + r.height - 1e-3) * dpr), png.height) - y;
  if (r.width * dpr < 0.5 || r.height * dpr < 0.5) return "its box is empty in the recording";
  if (x < 0 || y < 0 || x + w > png.width || y + h > png.height)
    return `its box (${x},${y} ${w}×${h}) falls outside the recorded ${png.width}×${png.height} frame`;
  const out = new PNG({ width: w, height: h });
  PNG.bitblt(png, out, x, y, w, h, 0, 0);
  writeFileSync(dst, PNG.sync.write(out));
  return null;
}

/**
 * The component's prod side from the recording, or why it cannot be placed. `paths`: where the two crops go, the
 * same files a live capture would have written, so everything downstream reads them alike.
 */
export function goldenSection(
  g: GoldenPage,
  probe: CaptureResult,
  selector: string,
  paths: { prod: string; prodRepeat: string },
): { capture: CaptureResult; placement: Placement } | { why: string } {
  const html = g.cap.html;
  if (!html) return { why: "the recording kept no DOM of this page at this viewport" };
  const tree = probe.boxTree;
  if (!tree?.found) return { why: "the recording has no box tree of this page" };
  const $ = cheerio.load(html);
  // biome-ignore lint/suspicious/noExplicitAny: see boxKeyOf
  let found: cheerio.Cheerio<any>;
  try {
    found = $(selector);
  } catch (e) {
    return { why: `the selector cannot be read in the recorded DOM: ${(e as Error).message}` };
  }
  if (found.length !== 1)
    return {
      why: `the selector matches ${found.length} elements in the recorded page (must be 1)`,
    };
  const key = boxKeyOf($, found.get(0));
  if (!key) return { why: "its element is not under <body> in the recorded DOM" };
  const node = tree.nodes.find((n) => n.key === key);
  if (!node)
    return {
      why: tree.truncated
        ? "the recorded box tree stopped before reaching it (node or depth cap)"
        : "the recorded box tree has no node at its place",
    };
  // The DOM and the box tree were read moments apart: a page that changed in between names another element there.
  const said = squash(found.text());
  if (node.text !== said && (node.text || said))
    return {
      why: "the recorded DOM and the recorded frame disagree at its place (the page changed in between)",
    };
  const dpr = probe.side.devicePixelRatio || 1;
  if (!probe.side.screenshot || !probe.repeatScreenshot)
    return { why: "the recording has no full frame" };
  const bad =
    crop(probe.side.screenshot, paths.prod, node.rect, dpr) ??
    crop(probe.repeatScreenshot, paths.prodRepeat, node.rect, dpr);
  if (bad) return { why: bad };

  // Its subtree, rooted at it as a live `readBoxTree(selector)` roots it, so the two trees pair node for node.
  const nodes: BoxNode[] = tree.nodes
    .filter((n) => n.key === key || n.key.startsWith(`${key}>`))
    .map((n) => ({
      ...n,
      key: node.tag + n.key.slice(key.length),
      depth: n.depth - node.depth,
      rect: {
        x: round(n.rect.x - node.rect.x),
        y: round(n.rect.y - node.rect.y),
        width: n.rect.width,
        height: n.rect.height,
      },
    }));
  const hosts = new Set<string>();
  found.find("img").each((_, img) => {
    const $img = $(img);
    for (const raw of [$img.attr("src"), ...($img.attr("srcset") ?? "").split(",")]) {
      const url = raw?.trim().split(/\s+/)[0];
      if (!url) continue;
      try {
        hosts.add(new URL(url, g.cap.finalUrl || g.cap.url).host);
      } catch {
        /* data: URIs carry no host */
      }
    }
  });
  const covered = coveredBy(g, tree.nodes, node, dpr);
  // `body`'s own offset in the document is not recorded; a storefront resets its margin, so it is taken as 0.
  const rect = { x: node.rect.x, y: node.rect.y, width: node.rect.width, height: node.rect.height };
  const side: HeatmapSide = {
    ...{ selector, matches: 1, rect, screenshot: paths.prod },
    imageHosts: [...hosts].sort(),
    devicePixelRatio: dpr,
    fontsStatus: probe.side.fontsStatus,
    horizontalOverflow: probe.side.horizontalOverflow,
  };
  return {
    capture: {
      side,
      repeatScreenshot: paths.prodRepeat,
      boxTree: { found: true, nodes, truncated: tree.truncated },
      ...(covered.length ? { covered } : {}),
    },
    placement: {
      ...{ ...rect, ...gapsOf(tree.nodes, node) },
      pageWidth: (readPngSize(probe.side.screenshot)?.width ?? 0) / dpr || null,
    },
  };
}
