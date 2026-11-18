// Builds an OTF from the glyph outlines Figma baked into a .fig, for one font. For when the
// font file you have does not match the designer's (a different cut of the same family): the
// .fig carries outline, advance, cap height and — through glyph positions — the kerning.
import opentype from "opentype.js";
import { blobPath } from "../fig/render-svg.ts";
import { type Scene, expand, kidsOf } from "../fig/scene.ts";
import { type KernPair, addKernTable } from "./kern.ts";

const UPM = 1000;

type Run = { chars: string; dtd: any; node: any };

// Every text run set in this font, with its characters (masters + instance overrides).
// Walks every page with instances expanded, so overridden texts carry their own glyphs.
// Expanding every page is the expensive part and every font needs it, so it is done once.
const runCache = new WeakMap<Scene, Run[]>();
function collectRuns(scene: Scene, match: (n: any) => boolean): Run[] {
  let all = runCache.get(scene);
  if (!all) {
    const runs: Run[] = [];
    const visit = (n: any) => {
      const d = n.derivedTextData;
      if (
        n.type === "TEXT" &&
        n.fontName?.postscript &&
        d?.glyphs &&
        d.fontMetaData?.length === 1 &&
        n.textData?.characters
      )
        runs.push({ chars: n.textData.characters, dtd: d, node: n });
      for (const k of n.kids) visit(k);
    };
    for (const n of scene.byId.values())
      if (n.type === "CANVAS") for (const top of kidsOf(scene, n)) visit(expand(scene, top));
    all = runs;
    runCache.set(scene, all);
  }
  return all.filter((r) => match(r.node));
}

const digestOf = (r: Run) => Buffer.from(r.dtd.fontMetaData[0].fontDigest ?? []).toString("hex");

export type FontUse = { postscript: string; family?: string; style?: string; glyphs: number };

/** Fonts the file draws text with (PostScript names), most used first. */
export function listFonts(scene: Scene): FontUse[] {
  const uses = new Map<string, FontUse>();
  for (const r of collectRuns(scene, (n) => !!n.fontName?.postscript)) {
    const ps = r.node.fontName.postscript as string;
    const u = uses.get(ps) ?? {
      postscript: ps,
      family: r.node.fontName.family,
      style: r.node.fontName.style,
      glyphs: 0,
    };
    u.glyphs += r.dtd.glyphs?.length ?? 0;
    uses.set(ps, u);
  }
  return [...uses.values()].sort((a, b) => b.glyphs - a.glyphs);
}

const toPath = (d: string) => {
  const p = new opentype.Path();
  const nums = (s: string) =>
    s
      .trim()
      .split(/\s+/)
      .map((x) => Number(x) * UPM);
  for (const m of d.matchAll(/([MLQCZ])([^MLQCZ]*)/g)) {
    const a = nums(m[2]!) as [number, number, number, number, number, number];
    if (m[1] === "M") p.moveTo(a[0], a[1]);
    else if (m[1] === "L") p.lineTo(a[0], a[1]);
    else if (m[1] === "Q") p.quadraticCurveTo(a[0], a[1], a[2], a[3]);
    else if (m[1] === "C") p.curveTo(a[0], a[1], a[2], a[3], a[4], a[5]);
    else p.close();
  }
  return p;
};

export type BuiltFont = {
  otf: Uint8Array;
  glyphs: string;
  kernPairs: number;
  runs: number;
  capHeight: number;
  ascent: number;
  /** Several font files can share a PostScript name; fontDigest tells them apart. */
  digests: Record<string, number>;
  digest: string;
};

export function buildFont(
  scene: Scene,
  opts: { postscript: string; family: string; digest?: string },
): BuiltFont {
  const all = collectRuns(scene, (n) => n.fontName?.postscript === opts.postscript);
  if (!all.length) throw new Error(`no text runs set in "${opts.postscript}"`);
  const counts = new Map<string, number>();
  for (const r of all)
    counts.set(digestOf(r), (counts.get(digestOf(r)) ?? 0) + r.dtd.glyphs.length);
  const digest = opts.digest ?? [...counts].sort((a, b) => b[1] - a[1])[0]![0];
  const runs = all.filter((r) => digestOf(r) === digest);
  if (!runs.length) throw new Error(`no runs with fontDigest ${digest}`);

  const glyphs = new Map<string, { advance: number; d: string }>();
  for (const { chars, dtd } of runs)
    for (const [i, g] of (dtd.glyphs ?? []).entries()) {
      const ch = chars[g.firstCharacter];
      const next = dtd.glyphs[i + 1]?.firstCharacter ?? chars.length;
      if (next - g.firstCharacter > (ch?.length ?? 1)) continue; // ligature (ff, fi): one glyph, several chars
      if (!ch || glyphs.has(ch) || (g.commandsBlob < 0 && ch !== " ")) continue;
      // em units, y up — exactly what a font wants
      glyphs.set(ch, {
        advance: g.advance,
        d: g.commandsBlob >= 0 ? blobPath(scene.blobs[g.commandsBlob]!) : "",
      });
    }

  // Cap height: baseline of a 1-line cap-trimmed run sits exactly at capHeight * size.
  const trimmed = runs.find(
    (r) => r.node.leadingTrim === "CAP_HEIGHT" && r.dtd.baselines?.length === 1,
  );
  const capHeight = trimmed ? trimmed.dtd.baselines[0].position.y / trimmed.node.fontSize : 0.7;
  // Ascent: from an untrimmed run, solve CSS's baseline = (L - F*s)/2 + a*s.
  const F = runs[0]!.dtd.fontMetaData[0].fontLineHeight;
  const loose = runs.find((r) => r.node.leadingTrim !== "CAP_HEIGHT" && r.dtd.baselines?.length);
  let ascent = 0.8 * F;
  if (loose) {
    const s = loose.node.fontSize;
    const lh = loose.node.lineHeight;
    const L =
      lh?.units === "PIXELS"
        ? lh.value
        : lh?.units === "PERCENT"
          ? (lh.value / 100) * s
          : lh?.units === "RAW"
            ? lh.value * s
            : F * s;
    ascent = (loose.dtd.baselines[0].position.y - (L - F * s) / 2) / s;
  }

  const list = [
    new opentype.Glyph({
      name: ".notdef",
      unicode: 0,
      advanceWidth: 500,
      path: new opentype.Path(),
    }),
  ];
  const index = new Map<string, number>();
  for (const [ch, g] of glyphs) {
    index.set(ch, list.length);
    list.push(
      new opentype.Glyph({
        name: `u${ch.codePointAt(0)?.toString(16)}`,
        unicode: ch.codePointAt(0),
        advanceWidth: Math.round(g.advance * UPM),
        path: toPath(g.d),
      }),
    );
  }
  const font = new opentype.Font({
    familyName: opts.family,
    styleName: "Regular",
    unitsPerEm: UPM,
    ascender: Math.round(ascent * UPM),
    descender: Math.min(-1, -Math.round((F - ascent) * UPM)),
    glyphs: list,
  });
  (font.tables as any).os2 = {
    ...(font.tables as any).os2,
    sCapHeight: Math.round(capHeight * UPM),
  };

  // Kerning: Figma's glyph positions already include it. For neighbours on the same line:
  // kern = next.x - (x + advance*size + letterSpacing). Median per pair, in em.
  const samples = new Map<string, number[]>();
  for (const { chars, dtd, node } of runs) {
    const size = dtd.glyphs[0]?.fontSize ?? node.fontSize;
    const ls =
      node.letterSpacing?.units === "PERCENT"
        ? (node.letterSpacing.value / 100) * size
        : (node.letterSpacing?.value ?? 0);
    const gs = dtd.glyphs;
    for (let i = 0; i + 1 < gs.length; i++) {
      const [a, b] = [gs[i], gs[i + 1]];
      const [ca, cb] = [chars[a.firstCharacter], chars[b.firstCharacter]];
      if (
        b.firstCharacter - a.firstCharacter !== 1 ||
        ca === undefined ||
        cb === undefined ||
        !glyphs.has(ca) ||
        !glyphs.has(cb) ||
        a.position.y !== b.position.y
      )
        continue;
      const k = (b.position.x - (a.position.x + a.advance * size + ls)) / size;
      const key = `${ca}${cb}`; // each is one UTF-16 unit, so the split below is exact
      samples.set(key, [...(samples.get(key) ?? []), k]);
    }
  }
  const median = (xs: number[]) => xs.sort((x, y) => x - y)[xs.length >> 1]!;
  const pairs: KernPair[] = [];
  for (const [key, xs] of samples) {
    const value = Math.round(median(xs) * UPM);
    const [ca, cb] = [key.charAt(0), key.charAt(1)];
    if (Math.abs(value) >= 1) pairs.push({ left: index.get(ca)!, right: index.get(cb)!, value });
  }
  const otf = addKernTable(new Uint8Array(font.toArrayBuffer()), pairs);
  return {
    otf,
    glyphs: [...glyphs.keys()].join(""),
    kernPairs: pairs.length,
    runs: runs.length,
    capHeight,
    ascent,
    digests: Object.fromEntries([...counts].map(([k, v]) => [k.slice(0, 8), v])),
    digest,
  };
}
