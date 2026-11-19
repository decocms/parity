// Renders a node of a .fig document to SVG without Figma: uses the render caches Figma
// bakes into the file — glyph outlines + positions (derivedTextData), path geometry
// (fillGeometry/strokeGeometry → blobs) and post-layout instance data (derivedSymbolData).
import { type Raw, type Scene, type VNode, expand, findNode, resolveColor } from "./scene.ts";

const num = (x: number) => +x.toFixed(3);

// ---------------------------------------------------------------- geometry

const OPS: Record<number, [string, number]> = {
  0: ["Z", 0],
  1: ["M", 2],
  2: ["L", 2],
  3: ["Q", 4],
  4: ["C", 6],
};

/** Figma path blob: opcode byte + float32 LE args. Optional glyph transform. */
export function blobPath(bytes: Uint8Array, tx = 0, ty = 0, scale = 1): string {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let o = 0;
  let d = "";
  while (o < bytes.length) {
    const op = OPS[bytes[o++]!];
    if (!op) break;
    d += op[0];
    for (let i = 0; i < op[1]; i += 2) {
      const x = v.getFloat32(o, true);
      const y = v.getFloat32(o + 4, true);
      o += 8;
      // glyphs are in em units, y up
      d += `${num(tx + x * scale)} ${num(scale === 1 ? ty + y : ty - y * scale)} `;
    }
  }
  return d.replace(/^Z+/, "").trim();
}

function rectPath(w: number, h: number, n: Raw, inset = 0): string {
  const ind = n.rectangleCornerRadiiIndependent;
  const base = n.cornerRadius ?? 0;
  const r = [
    ind ? (n.rectangleTopLeftCornerRadius ?? 0) : base,
    ind ? (n.rectangleTopRightCornerRadius ?? 0) : base,
    ind ? (n.rectangleBottomRightCornerRadius ?? 0) : base,
    ind ? (n.rectangleBottomLeftCornerRadius ?? 0) : base,
  ].map((x) => Math.max(0, Math.min(x - inset, (w - 2 * inset) / 2, (h - 2 * inset) / 2))) as [
    number,
    number,
    number,
    number,
  ];
  const [x0, y0, x1, y1] = [inset, inset, w - inset, h - inset].map(num) as [
    number,
    number,
    number,
    number,
  ];
  return (
    `M${num(x0 + r[0])} ${y0}H${num(x1 - r[1])}A${r[1]} ${r[1]} 0 0 1 ${x1} ${num(y0 + r[1])}` +
    `V${num(y1 - r[2])}A${r[2]} ${r[2]} 0 0 1 ${num(x1 - r[2])} ${y1}` +
    `H${num(x0 + r[3])}A${r[3]} ${r[3]} 0 0 1 ${x0} ${num(y1 - r[3])}` +
    `V${num(y0 + r[0])}A${r[0]} ${r[0]} 0 0 1 ${num(x0 + r[0])} ${y0}Z`
  );
}

type Geo = { d: string; rule: "nonzero" | "evenodd" };

// ---------------------------------------------------------------- svg

export type RenderOptions = {
  /** href for an image fill, by sha1 hex (data: URI or a resolvable name). */
  imageHref: (hash: string) => string;
};

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const rgb = (c: Raw) =>
  `rgb(${Math.round(c.r * 255)} ${Math.round(c.g * 255)} ${Math.round(c.b * 255)})`;
const visible = (paints: Raw[] | undefined) =>
  (paints ?? []).filter((p) => p.visible !== false && (p.opacity ?? 1) > 0);

/** 2x3 affine as [a b c d e f] (SVG order). */
type M = [number, number, number, number, number, number];
export const fromFig = (t: Raw): M => [t.m00, t.m10, t.m01, t.m11, t.m02, t.m12];
export const invert = ([a, b, c, d, e, f]: M): M => {
  const det = a * d - b * c || 1e-9;
  return [d / det, -b / det, -c / det, a / det, (c * f - d * e) / det, (b * e - a * f) / det];
};
export const mul = ([a, b, c, d, e, f]: M, [A, B, C, D, E, F]: M): M => [
  a * A + c * B,
  b * A + d * B,
  a * C + c * D,
  b * C + d * D,
  a * E + c * F + e,
  b * E + d * F + f,
];
const mat = (m: M) => `matrix(${m.map(num).join(" ")})`;

class Ctx {
  defs: string[] = [];
  /** What the file did not carry and the picture therefore lacks (text with no baked glyphs). */
  missing: string[] = [];
  private n = 0;
  constructor(
    readonly scene: Scene,
    readonly opts: RenderOptions,
  ) {}
  id(prefix: string) {
    return `${prefix}${++this.n}`;
  }
}

function gradient(ctx: Ctx, p: Raw, w: number, h: number): string {
  const id = ctx.id("g");
  // paint.transform maps node unit space → gradient space (0..1 along x)
  const m = mul([w, 0, 0, h, 0, 0], invert(fromFig(p.transform)));
  const stops = (p.stops ?? [])
    .map((s: Raw, i: number) => {
      const c = resolveColor(ctx.scene, s.color, p.stopsVar?.[i]?.colorVar);
      return `<stop offset="${num(s.position)}" stop-color="${rgb(c)}" stop-opacity="${num(c.a)}"/>`;
    })
    .join("");
  const attrs = `id="${id}" gradientUnits="userSpaceOnUse" gradientTransform="${mat(m)}"`;
  ctx.defs.push(
    p.type === "GRADIENT_LINEAR"
      ? `<linearGradient ${attrs} x1="0" y1="0.5" x2="1" y2="0.5">${stops}</linearGradient>`
      : // ponytail: angular/diamond approximated as radial
        `<radialGradient ${attrs} cx="0.5" cy="0.5" r="0.5">${stops}</radialGradient>`,
  );
  return `url(#${id})`;
}

function imagePaint(ctx: Ctx, p: Raw, geo: Geo, w: number, h: number): string {
  const hash = p.image?.hash && hex(p.image.hash);
  if (!hash) return "";
  const href = ctx.opts.imageHref(hash);
  const clip = ctx.id("c");
  ctx.defs.push(`<clipPath id="${clip}"><path d="${geo.d}" clip-rule="${geo.rule}"/></clipPath>`);
  const iw = p.originalImageWidth || w;
  const ih = p.originalImageHeight || h;
  const op = num(p.opacity ?? 1);
  let img: string;
  if (p.imageScaleMode === "TILE") {
    const pat = ctx.id("p");
    const s = p.scale ?? 1;
    ctx.defs.push(
      `<pattern id="${pat}" patternUnits="userSpaceOnUse" width="${num(iw * s)}" height="${num(ih * s)}"><image href="${href}" width="${num(iw * s)}" height="${num(ih * s)}"/></pattern>`,
    );
    img = `<rect width="${num(w)}" height="${num(h)}" fill="url(#${pat})" opacity="${op}"/>`;
  } else if (p.imageScaleMode === "STRETCH") {
    // crop: paint.transform maps node unit square → image unit square
    const m = mul([w, 0, 0, h, 0, 0], invert(fromFig(p.transform)));
    img = `<image href="${href}" width="1" height="1" preserveAspectRatio="none" transform="${mat(m)}" opacity="${op}"/>`;
  } else {
    const scale = p.imageScaleMode === "FIT" ? Math.min(w / iw, h / ih) : Math.max(w / iw, h / ih);
    const [dw, dh] = [iw * scale, ih * scale];
    img = `<image href="${href}" x="${num((w - dw) / 2)}" y="${num((h - dh) / 2)}" width="${num(dw)}" height="${num(dh)}" preserveAspectRatio="none" opacity="${op}"/>`;
  }
  return `<g clip-path="url(#${clip})">${img}</g>`;
}

function paintShape(ctx: Ctx, paints: Raw[] | undefined, geo: Geo, w: number, h: number): string {
  let out = "";
  for (const p of visible(paints)) {
    if (p.type === "IMAGE") out += imagePaint(ctx, p, geo, w, h);
    else {
      const c = p.type === "SOLID" ? resolveColor(ctx.scene, p.color, p.colorVar) : undefined;
      const fill = c ? rgb(c) : gradient(ctx, p, w, h);
      // A bound variable's alpha is mirrored into paint.opacity in the cache;
      // apply it once (the variable's), not twice.
      const bound = !!p.colorVar?.value?.alias;
      const alpha = c ? (bound ? c.a : c.a * (p.opacity ?? 1)) : (p.opacity ?? 1);
      const blend =
        p.blendMode && p.blendMode !== "NORMAL"
          ? ` style="mix-blend-mode:${blendCss(p.blendMode)}"`
          : "";
      out += `<path d="${geo.d}" fill-rule="${geo.rule}" fill="${fill}"${alpha < 1 ? ` fill-opacity="${num(alpha)}"` : ""}${blend}/>`;
    }
  }
  return out;
}

const blendCss = (m: string) => m.toLowerCase().replace(/_/g, "-").replace("linear-", "");

function geometry(ctx: Ctx, list: Raw[] | undefined): Geo | undefined {
  if (!list?.length) return;
  const d = list
    .map((g) => ctx.scene.blobs[g.commandsBlob])
    .filter(Boolean)
    .map((b) => blobPath(b as Uint8Array))
    .join(" ");
  return d ? { d, rule: list[0]!.windingRule === "ODD" ? "evenodd" : "nonzero" } : undefined;
}

/** Text as one path per character style, from baked glyph outlines. */
function textGeos(ctx: Ctx, n: Raw): { geo: Geo; paints: Raw[] }[] {
  const dtd = n.derivedTextData;
  // Text is drawn only from the outlines Figma baked in. Without them the picture has a hole where
  // the copy is: a comparison against it would call the candidate's text a defect.
  const drawable = (dtd?.glyphs ?? []).some((g: Raw) => g.commandsBlob >= 0 && ctx.scene.blobs[g.commandsBlob]);
  if (!drawable && String(n.textData?.characters ?? "").trim())
    ctx.missing.push(`text "${n.name ?? "?"}" has no glyph data`);
  if (!dtd?.glyphs) return [];
  const styleOf = (ch: number) => n.textData?.characterStyleIDs?.[ch] ?? 0;
  const overrides = new Map<number, Raw>(
    (n.textData?.styleOverrideTable ?? []).map((s: Raw) => [s.styleID, s]),
  );
  const groups = new Map<number, string[]>();
  const add = (style: number, d: string) => groups.set(style, [...(groups.get(style) ?? []), d]);
  for (const g of dtd.glyphs) {
    const blob = ctx.scene.blobs[g.commandsBlob];
    if (g.commandsBlob < 0 || !blob) continue;
    add(styleOf(g.firstCharacter), blobPath(blob, g.position.x, g.position.y, g.fontSize));
  }
  for (const dec of dtd.decorations ?? [])
    for (const r of dec.rects ?? [])
      add(dec.styleID ?? 0, `M${num(r.x)} ${num(r.y)}h${num(r.w)}v${num(r.h)}h${num(-r.w)}Z`);
  return [...groups].map(([style, ds]) => ({
    geo: { d: ds.join(" "), rule: "nonzero" },
    paints: overrides.get(style)?.fillPaints ?? n.fillPaints,
  }));
}

const CLIPS = new Set(["FRAME", "SYMBOL", "INSTANCE", "COMPONENT_SET"]);

function shadow(ctx: Ctx, e: Raw, geo: Geo, inner: boolean): string {
  const f = ctx.id("f");
  const sd = num((e.radius ?? 0) / 2);
  ctx.defs.push(
    `<filter id="${f}" x="-50%" y="-50%" width="200%" height="200%" color-interpolation-filters="sRGB"><feGaussianBlur stdDeviation="${sd}"/></filter>`,
  );
  const ec = resolveColor(ctx.scene, e.color, e.colorVar);
  const color = rgb(ec);
  const a = num(ec.a);
  const off = `translate(${num(e.offset?.x ?? 0)} ${num(e.offset?.y ?? 0)})`;
  const spread = e.spread ?? 0;
  if (!inner) {
    const grow =
      spread > 0
        ? ` stroke="${color}" stroke-opacity="${a}" stroke-width="${num(spread * 2)}"`
        : "";
    const s = `<path d="${geo.d}" fill-rule="${geo.rule}" fill="${color}" fill-opacity="${a}"${grow} transform="${off}" filter="url(#${f})"/>`;
    if (e.showShadowBehindNode) return s;
    // Figma knocks the shadow out under the shape itself.
    const out = ctx.id("c");
    ctx.defs.push(
      `<clipPath id="${out}"><path d="M-1e4 -1e4H1e4V1e4H-1e4Z ${geo.d}" clip-rule="evenodd"/></clipPath>`,
    );
    return `<g clip-path="url(#${out})">${s}</g>`;
  }
  const clip = ctx.id("c");
  ctx.defs.push(`<clipPath id="${clip}"><path d="${geo.d}" clip-rule="${geo.rule}"/></clipPath>`);
  const hole = `M-1e4 -1e4H1e4V1e4H-1e4Z ${geo.d}`;
  return `<g clip-path="url(#${clip})"><path d="${hole}" fill-rule="evenodd" fill="${color}" fill-opacity="${a}" transform="${off}" filter="url(#${f})"/></g>`;
}

function renderNode(ctx: Ctx, n: VNode, root: boolean): string {
  if (n.visible === false || (n.opacity ?? 1) === 0) return "";
  const w = n.size?.x ?? 0;
  const h = n.size?.y ?? 0;
  const isText = n.type === "TEXT";
  const geo: Geo = geometry(ctx, n.fillGeometry) ?? {
    d: rectPath(w, h, n),
    rule: "nonzero",
  };
  const texts = isText ? textGeos(ctx, n) : [];
  const silhouette: Geo = isText
    ? { d: texts.map((t) => t.geo.d).join(" "), rule: "nonzero" }
    : geo;
  const effects = (n.effects ?? []).filter((e: Raw) => e.visible !== false);

  let body = "";
  for (const e of effects) if (e.type === "DROP_SHADOW") body += shadow(ctx, e, silhouette, false);
  if (isText) for (const t of texts) body += paintShape(ctx, t.paints, t.geo, w, h);
  else body += paintShape(ctx, n.fillPaints, geo, w, h);
  for (const e of effects) if (e.type === "INNER_SHADOW") body += shadow(ctx, e, silhouette, true);

  if (visible(n.strokePaints).length && (n.strokeWeight ?? 0) > 0) {
    const sg = geometry(ctx, n.strokeGeometry);
    if (sg) {
      // Baked stroke geometry is centered on the outline; INSIDE/OUTSIDE strokes
      // are drawn at 2x width and clipped to the shape (or its complement).
      const stroke = paintShape(ctx, n.strokePaints, sg, w, h);
      const align = n.strokeAlign ?? "CENTER";
      if (align === "CENTER" || isText) body += stroke;
      else {
        const clip = ctx.id("c");
        const d = align === "INSIDE" ? geo.d : `M-1e4 -1e4H1e4V1e4H-1e4Z ${geo.d}`;
        const rule = align === "INSIDE" ? geo.rule : "evenodd";
        ctx.defs.push(`<clipPath id="${clip}"><path d="${d}" clip-rule="${rule}"/></clipPath>`);
        body += `<g clip-path="url(#${clip})">${stroke}</g>`;
      }
    } else if (!isText) {
      // ponytail: no baked stroke geometry → approximate with an inset/outset ring
      const sw = n.strokeWeight;
      const off = n.strokeAlign === "INSIDE" ? sw : n.strokeAlign === "OUTSIDE" ? -sw : sw / 2;
      const outer = rectPath(w, h, n, off - sw);
      const inner = rectPath(w, h, n, off);
      body += paintShape(ctx, n.strokePaints, { d: `${outer} ${inner}`, rule: "evenodd" }, w, h);
    }
  }

  // Children paint over the frame's own stroke (e.g. a label notching a border).
  const kids = n.kids.map((k) => renderNode(ctx, k, false)).join("");
  if (kids) {
    if (CLIPS.has(n.type) && !n.frameMaskDisabled) {
      const clip = ctx.id("c");
      ctx.defs.push(
        `<clipPath id="${clip}"><path d="${geo.d}" clip-rule="${geo.rule}"/></clipPath>`,
      );
      body += `<g clip-path="url(#${clip})">${kids}</g>`;
    } else body += kids;
  }

  const attrs: string[] = [];
  if (!root && n.transform) attrs.push(`transform="${mat(fromFig(n.transform))}"`);
  if ((n.opacity ?? 1) < 1) attrs.push(`opacity="${num(n.opacity)}"`);
  if (n.blendMode && !["NORMAL", "PASS_THROUGH"].includes(n.blendMode))
    attrs.push(`style="mix-blend-mode:${blendCss(n.blendMode)}"`);
  const blur = effects.find((e: Raw) => e.type === "LAYER_BLUR");
  if (blur) {
    const f = ctx.id("f");
    ctx.defs.push(
      `<filter id="${f}"><feGaussianBlur stdDeviation="${num((blur.radius ?? 0) / 2)}"/></filter>`,
    );
    attrs.push(`filter="url(#${f})"`);
  }
  return attrs.length ? `<g ${attrs.join(" ")}>${body}</g>` : body;
}

function findByName(n: VNode, name: string): VNode | undefined {
  if (n.visible === false) return; // hidden variants/layers often share the name
  if (n.name === name) return n;
  for (const k of n.kids) {
    const hit = findByName(k, name);
    if (hit) return hit;
  }
}

/**
 * SVG of a node at its own size (origin = node's top-left). `descendant`
 * picks a layer inside it by name — e.g. an icon inside an instance, which
 * has no node id of its own.
 */
export function renderSvg(
  scene: Scene,
  nodeId: string,
  opts: RenderOptions & { descendant?: string; area?: RenderArea },
) {
  const raw = findNode(scene, nodeId);
  if (!raw) throw new Error(`node ${nodeId} not found`);
  let node = expand(scene, raw);
  if (opts.descendant) {
    const hit = findByName(node, opts.descendant);
    if (!hit) throw new Error(`no layer named "${opts.descendant}" in ${nodeId}`);
    node = hit;
  }
  return renderExpanded(scene, node, opts);
}

/**
 * `box`: the node's own box — what a comparison wants, because the candidate's element
 * screenshot is its box too. `drawn`: everything the node paints, like Figma's export —
 * a child that overflows a node that does not clip (a badge hanging above a card) is
 * part of the picture.
 */
export type RenderArea = "box" | "drawn";

/** SVG of an already-expanded node (icons inside instances have no node id of their own). */
export function renderExpanded(scene: Scene, node: VNode, opts: RenderOptions & { area?: RenderArea }) {
  const ctx = new Ctx(scene, opts);
  const body = renderNode(ctx, node, true);
  const b = opts.area === "drawn" ? drawnBounds(node) : { x: 0, y: 0, w: node.size?.x ?? 0, h: node.size?.y ?? 0 };
  const [x, y, w, h] = [b.x, b.y, b.w, b.h].map(num) as [number, number, number, number];
  return {
    width: w,
    height: h,
    /** Where the node's own (0,0) sits inside the image. */
    origin: { x: num(-x), y: num(-y) },
    missing: ctx.missing,
    svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="${x} ${y} ${w} ${h}"><defs>${ctx.defs.join("")}</defs>${body}</svg>`,
  };
}

/**
 * What a node paints, in its own coordinates: its box grown by visible descendants
 * not clipped by a frame on the way. ponytail: translation only — rotated children
 * and shadow extents are not added; add them when a design relies on them.
 */
export function drawnBounds(node: VNode) {
  let [x0, y0, x1, y1] = [0, 0, node.size?.x ?? 0, node.size?.y ?? 0];
  const clips = (n: VNode) => CLIPS.has(n.type) && !n.frameMaskDisabled;
  const walk = (n: VNode, ox: number, oy: number) => {
    if (clips(n)) return; // its children stay inside its own, already counted, box
    for (const k of n.kids) {
      if (k.visible === false) continue;
      const kx = ox + (k.transform?.m02 ?? 0);
      const ky = oy + (k.transform?.m12 ?? 0);
      x0 = Math.min(x0, kx);
      y0 = Math.min(y0, ky);
      x1 = Math.max(x1, kx + (k.size?.x ?? 0));
      y1 = Math.max(y1, ky + (k.size?.y ?? 0));
      walk(k, kx, ky);
    }
  };
  walk(node, 0, 0);
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}
