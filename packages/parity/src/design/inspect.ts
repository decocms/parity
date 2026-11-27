// Resolved tree of a node for agents and humans: instances expanded, overrides applied, and
// the values Figma DRAWS (not the ones a stale property cache says) — colours through
// variables, the baked font size, per-side borders, U+2028 as a line break, hug/fixed.
import { type Scene, type VNode, expand, findNode, gid, resolveColor } from "./fig/scene.ts";

const r = (x: number) => Math.round(x * 100) / 100;
export const hex = (c: any) =>
  `#${[c.r, c.g, c.b]
    .map((v: number) =>
      Math.round(v * 255)
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}${c.a < 1 ? `/${r(c.a)}` : ""}`;

export function paints(scene: Scene, ps: any[] = []): string {
  return ps
    .filter((p) => p.visible !== false)
    .map((p) =>
      p.type === "SOLID"
        ? p.colorVar?.value?.alias
          ? hex(resolveColor(scene, p.color, p.colorVar)) // variable: its own alpha
          : hex(p.color) + (p.opacity < 1 ? `@${r(p.opacity)}` : "")
        : p.type === "IMAGE"
          ? `IMG(${p.image?.name ?? ""},${p.imageScaleMode})`
          : `${p.type}(${(p.stops ?? [])
              .map(
                (s: any, i: number) =>
                  `${hex(resolveColor(scene, s.color, p.stopsVar?.[i]?.colorVar))} ${r(s.position)}`,
              )
              .join(", ")})`,
    )
    .join(" + ");
}

// What Figma draws is the baked glyph size; the node property can disagree.
const shownSize = (n: any) => {
  const g = n.derivedTextData?.glyphs?.[0]?.fontSize;
  return g && Math.abs(g - n.fontSize) > 0.01
    ? `${r(g)}px (!prop=${r(n.fontSize)})`
    : `${r(n.fontSize)}px`;
};

export type InspectLine = { depth: number; text: string; id?: string };

/** One node as `inspect` prints it: the values Figma draws. Also what `design changes` compares. */
export function describe(scene: Scene, n: VNode): string {
  const t = n.transform ?? {};
  const b: string[] = [
    `${n.type} "${n.name}" ${r(n.size?.x)}x${r(n.size?.y)} @${r(t.m02 ?? 0)},${r(t.m12 ?? 0)}`,
  ];
  if (n.stackMode && n.stackMode !== "NONE")
    b.push(
      `${n.stackMode === "HORIZONTAL" ? "row" : "col"} gap=${n.stackSpacing ?? 0} pad=${n.stackVerticalPadding ?? 0},${n.stackPaddingRight ?? n.stackHorizontalPadding ?? 0},${n.stackPaddingBottom ?? n.stackVerticalPadding ?? 0},${n.stackHorizontalPadding ?? 0} justify=${n.stackPrimaryAlignItems ?? "MIN"} align=${n.stackCounterAlignItems ?? "MIN"} size=${n.stackPrimarySizing === "FIXED" ? "fixed" : "hug"}/${n.stackCounterSizing === "FIXED" ? "fixed" : "hug"}`,
    );
  if (n.stackChildPrimaryGrow) b.push("grow");
  if (n.stackPositioning === "ABSOLUTE") b.push("absolute");
  if (n.type !== "TEXT" && paints(scene, n.fillPaints)) b.push(`bg=${paints(scene, n.fillPaints)}`);
  if (paints(scene, n.strokePaints) && n.strokeWeight)
    b.push(
      `border=${n.borderStrokeWeightsIndependent ? `T${n.borderTopWeight ?? 0}/R${n.borderRightWeight ?? 0}/B${n.borderBottomWeight ?? 0}/L${n.borderLeftWeight ?? 0}` : n.strokeWeight} ${n.strokeAlign} ${paints(scene, n.strokePaints)}`,
    );
  const rad = n.rectangleCornerRadiiIndependent
    ? [
        n.rectangleTopLeftCornerRadius,
        n.rectangleTopRightCornerRadius,
        n.rectangleBottomRightCornerRadius,
        n.rectangleBottomLeftCornerRadius,
      ]
        .map((x) => x ?? 0)
        .join("/")
    : n.cornerRadius;
  if (rad && rad !== "0/0/0/0") b.push(`radius=${rad}`);
  for (const e of (n.effects ?? []).filter((e: any) => e.visible !== false))
    b.push(
      `${e.type}(${r(e.offset?.x ?? 0)},${r(e.offset?.y ?? 0)} blur=${r(e.radius ?? 0)} spread=${r(e.spread ?? 0)} ${hex(resolveColor(scene, e.color, e.colorVar))})`,
    );
  if (n.opacity < 1) b.push(`opacity=${r(n.opacity)}`);
  if (n.type === "TEXT") {
    const lh = n.lineHeight;
    const ls = n.letterSpacing;
    b.push(
      `${JSON.stringify(n.textData?.characters).replace(/\u2028/g, "⏎(shift+enter)")} ${n.fontName?.family} ${n.fontName?.style} ${shownSize(n)} lh=${lh?.units === "RAW" ? r(lh.value) : lh?.units === "PIXELS" ? `${r(lh.value)}px` : lh?.units === "PERCENT" ? `${r(lh.value)}%` : "auto"} ls=${ls?.value ? `${r(ls.value)}${ls.units === "PERCENT" ? "%" : "px"}` : 0} align=${n.textAlignHorizontal ?? "LEFT"} color=${paints(scene, n.fillPaints)}${n.textDecoration && n.textDecoration !== "NONE" ? ` ${n.textDecoration}` : ""}${n.textCase && n.textCase !== "ORIGINAL" ? ` ${n.textCase}` : ""}${n.leadingTrim === "CAP_HEIGHT" ? " trim=cap" : ""}`,
    );
  }
  return b.join(" | ");
}

/** Flat, depth-annotated lines of the resolved tree (hidden layers skipped). */
export function inspectNode(scene: Scene, id: string): InspectLine[] {
  const node = findNode(scene, id);
  if (!node) throw new Error(`node ${id} not found`);
  const lines: InspectLine[] = [];
  const show = (n: VNode, depth: number) => {
    if (n.visible === false) return;
    lines.push({ depth, text: describe(scene, n), id: n.guid ? gid(n.guid) : undefined });
    if (n.type === "VECTOR" || n.type === "BOOLEAN_OPERATION") return; // icon internals: render as SVG
    for (const k of n.kids) show(k, depth + 1);
  };
  show(expand(scene, node), 0);
  return lines;
}

export const formatInspect = (lines: InspectLine[]): string =>
  lines.map((l) => `${"  ".repeat(l.depth)}${l.text}`).join("\n");
