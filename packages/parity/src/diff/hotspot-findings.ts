import type { BoxNode } from "../engine/box-tree.ts";
import type { BoxDelta } from "./box-tree.ts";
import type { BBox } from "./heatmap-regions.ts";
import { TOLERANCES } from "../checks/tolerances.ts";

/**
 * Turn "there is a red blob at 24,18" into "the logo moved 5px left".
 *
 * A heatmap says WHERE a difference is, in pixels. That is the wrong unit for
 * whoever has to fix it: a bounding box does not name an element, a property or
 * a file, so the agent receiving it re-derives all three by eye and guesses.
 * That guessing loop is the thing `parity plan touch` was added to count, and on
 * one real page it ran fourteen rounds.
 *
 * The join is nearly free because the two coordinate systems already agree:
 * `BoxNode.rect` is relative to the subtree root (see `engine/box-tree.ts`), and
 * the heatmap is a crop of that same root. So every hotspot can be resolved to
 * the nodes sitting under it, and every node carries the numeric deltas the
 * box-tree diff already computed.
 *
 * Deliberately pure — no browser, no filesystem. The rules below are the ones a
 * test has to be able to pin.
 *
 * There was an image-space probe here that slid the candidate crop over prod's
 * looking for an exact shift. It is gone: it demanded a byte-exact match after
 * the shift, which text almost never gives (subpixel positioning re-rasterises
 * a glyph run that moves by a fraction), so it returned `null` on every real
 * case it was tried against while costing seconds per hotspot. The box tree
 * already reports `rect.offsetX`/`rect.offsetY` per node, with the element name
 * and the exact px — the same answer, for free, and it survives the pixels not
 * being identical, which is precisely when you need it.
 */

export type FindingType =
  | "offset"
  | "size"
  | "typography"
  | "color"
  | "spacing"
  | "image-source"
  | "missing"
  | "extra"
  | "unattributed"
  /** Page-level, not a hotspot: cand scrolls sideways where prod does not. See `commands/heatmap.ts`. */
  | "horizontal-overflow";

export interface AttributedNode {
  key: string;
  label: string | null;
  tag: string;
  rect: BoxNode["rect"];
  deltas: BoxDelta[];
}

export interface HotspotFinding {
  type: FindingType;
  hotspot: BBox;
  /** Nodes under the hotspot, most specific first. Empty when unattributed. */
  nodes: AttributedNode[];
  /** One line, already phrased for whoever fixes it. English — it ships. */
  summary: string;
  /**
   * The delta the type was decided by, when one was. Lets a consumer judge the
   * claim by its number (`parity run` drops sub-pixel offsets) instead of
   * re-parsing the sentence.
   */
  because?: BoxDelta;
  /**
   * True when the box tree hit its node/depth cap, so "no node here" is not
   * evidence that no element is there.
   */
  truncated: boolean;
}

/** Which longhand properties make a delta read as which kind of defect. */
const TYPOGRAPHY_PROPS =
  /^(font-family|font-weight|font-size|font-style|line-height|letter-spacing|text-transform)$/;
const COLOR_PROPS = /^(color|background-color|border-color|fill|stroke)$/;
const SPACING_PROPS = /^(margin|padding|gap|row-gap|column-gap)/;
const SIZE_PROPS = /^(rect\.(width|height)|width|height)$/;
/**
 * `diff/box-tree.ts` names these `rect.offsetX` / `rect.offsetY` (see
 * `rectProps`). This regex used to read `rect.(x|y|top|left)` — property names
 * nothing emits — so the single most common migration defect, an element in the
 * wrong place, was typed `unattributed` and escalated for a full
 * `--box-tree --computed-styles --css-source` round that had nothing left to
 * find. Nothing caught it because no test exercised this bucket; there is one now.
 */
const POSITION_PROPS = /^rect\.(offsetX|offsetY)$/;

/**
 * Below this a box-geometry delta is rasterisation, not layout: a box at
 * 920.02px and one at 920px (or 219.98px wide against 220px) land on the same
 * device pixels and differ only in how an edge is anti-aliased. It is the same
 * 1px line `diff/box-tree.ts` draws by default ("subpixel rounding and
 * font-metric noise"); the heatmap explainer has to run that diff at zero
 * tolerance so every differing pixel can still be named, which is why the
 * floor lives here, at classification, instead. `rect.*` only: a 0.5px
 * `font-size` or `letter-spacing` change re-flows text and is real.
 */
export const SUBPIXEL_PX = TOLERANCES.geometry.subpixelPx.value;

export function isSubpixelGeometry(d: Pick<BoxDelta, "prop" | "deltaPx"> | undefined): boolean {
  return !!d?.prop.startsWith("rect.") && d.deltaPx != null && Math.abs(d.deltaPx) < SUBPIXEL_PX;
}

const WHITE = /^(white|#fff|#ffffff|rgba?\(255, 255, 255(, 1)?\))$/i;
const TRANSPARENT = /^(transparent|rgba\(0, 0, 0, 0\))$/i;

/**
 * `body { background: white }` against a transparent body paints the same
 * pixels: a transparent root lets the canvas show, and the canvas is white.
 * Seen live on a site compared against a copy of itself — prod's body carries
 * `bg-base-200` (white), cand's carries nothing — where that one delta sat on
 * the only delta-bearing node under every unexplained region (body intersects
 * all of them), and a carousel's resampled pixels were filed as
 * "background-color: rgb(255, 255, 255) → rgba(0, 0, 0, 0)", high severity.
 * A delta that cannot change a pixel cannot explain one.
 */
function isRootCanvasNoop(d: BoxDelta): boolean {
  if ((d.key !== "body" && d.key !== "html") || d.prop !== "background-color") return false;
  const sides = [d.prod.trim(), d.cand.trim()];
  return sides.some((v) => WHITE.test(v)) && sides.some((v) => TRANSPARENT.test(v));
}

/** Tags whose pixels come from an image file, so a host difference can explain them. */
const IMAGE_TAGS = new Set(["img", "picture", "svg", "video", "canvas"]);

/**
 * Rank a hotspot's candidate nodes. A node carrying deltas explains the blob; a
 * node carrying none merely contains it, and the smallest container is the most
 * specific thing we can name.
 */
function rankNodes(a: AttributedNode, b: AttributedNode): number {
  const aExplains = a.deltas.length > 0;
  const bExplains = b.deltas.length > 0;
  if (aExplains !== bExplains) return aExplains ? -1 : 1;
  return a.rect.width * a.rect.height - b.rect.width * b.rect.height;
}

function intersects(rect: BoxNode["rect"], box: BBox): boolean {
  return (
    rect.x < box.x + box.width &&
    rect.x + rect.width > box.x &&
    rect.y < box.y + box.height &&
    rect.y + rect.height > box.y
  );
}

export interface AttributeArgs {
  hotspots: readonly BBox[];
  /** Prod-side subtree snapshot — the reference geometry. */
  nodes: readonly BoxNode[];
  /**
   * Cand-side snapshot, consulted only when no prod node under a hotspot has a
   * delta. An element that moved leaves TWO regions in the diff: where prod has
   * it and where cand put it. Prod's geometry only covers the first, so the
   * second used to come back "unattributed" — a red blob with no name sitting
   * right below a finding that already explained it.
   */
  candNodes?: readonly BoxNode[];
  deltas: readonly BoxDelta[];
  truncated: boolean;
  /** Hosts serving images on only one side, when they differ. */
  imageHostDelta?: readonly string[];
  /** Max nodes named per hotspot. More than a few is noise, not detail. */
  maxNodesPerHotspot?: number;
}

export function attributeHotspots(args: AttributeArgs): HotspotFinding[] {
  const max = args.maxNodesPerHotspot ?? 3;
  const deltasByKey = new Map<string, BoxDelta[]>();
  for (const d of args.deltas) {
    if (isRootCanvasNoop(d)) continue;
    const list = deltasByKey.get(d.key);
    if (list) list.push(d);
    else deltasByKey.set(d.key, [d]);
  }

  const under = (nodes: readonly BoxNode[], hotspot: BBox): AttributedNode[] =>
    nodes
      .filter((n) => intersects(n.rect, hotspot))
      .map((n) => ({
        key: n.key,
        label: n.label,
        tag: n.tag,
        rect: n.rect,
        deltas: deltasByKey.get(n.key) ?? [],
      }));

  return args.hotspots.map((hotspot) => {
    let found = under(args.nodes, hotspot);
    if (!found.some((n) => n.deltas.length > 0) && args.candNodes) {
      found = [...under(args.candNodes, hotspot).filter((n) => n.deltas.length > 0), ...found];
    }
    const candidates = found.sort(rankNodes).slice(0, max);

    const { type, because } = classify(candidates, args.imageHostDelta ?? []);
    return {
      type,
      hotspot,
      nodes: candidates,
      truncated: args.truncated,
      summary: describe(type, hotspot, candidates, args.imageHostDelta ?? [], because),
      ...(because ? { because } : {}),
    };
  });
}

/**
 * Pick the type AND the delta that decided it.
 *
 * Returning the deciding delta is not a convenience. The summary has to quote
 * the same property the type came from, or the finding contradicts itself —
 * `[color] text-align: start → left` is a sentence nobody can act on, and it is
 * what you get when the type is chosen from one delta and the prose printed
 * from whichever happened to sort first.
 */
function classify(
  nodes: readonly AttributedNode[],
  imageHostDelta: readonly string[],
): { type: FindingType; because: BoxDelta | null } {
  const deltas = nodes.flatMap((n) => n.deltas);
  // Position first. "The content is identical, it is in the wrong place" is the
  // strongest thing we can say, and saying it first stops a fixer from
  // rewriting a component whose only problem is a margin.
  //
  // Except sub-pixel geometry, which goes last: it explains a ring of
  // anti-aliased edges and nothing more, and letting it win would file a real
  // colour change on the same node as "0.02px further left" — a claim
  // `parity run` drops as imperceptible, taking the colour change down with it.
  const real = (d: BoxDelta) => !isSubpixelGeometry(d);
  const byKind: [FindingType, (d: BoxDelta) => boolean][] = [
    ["offset", (d) => POSITION_PROPS.test(d.prop) && real(d)],
    ["typography", (d) => TYPOGRAPHY_PROPS.test(d.prop)],
    ["color", (d) => COLOR_PROPS.test(d.prop)],
    ["size", (d) => SIZE_PROPS.test(d.prop) && real(d)],
    ["spacing", (d) => SPACING_PROPS.test(d.prop)],
    ["offset", (d) => POSITION_PROPS.test(d.prop)],
    ["size", (d) => SIZE_PROPS.test(d.prop)],
  ];
  for (const [type, matches] of byKind) {
    const because = deltas.find(matches);
    if (because) return { type, because };
  }
  // Only when an image is actually under the hotspot. `imageHostDelta` is a
  // page-wide fact, and any storefront migration has at least one divergent
  // host — so without this check every unexplained hotspot, including a font
  // rendering difference over body text, gets labelled "not a CSS bug, both
  // sides use different image providers" and the fixer is told to stand down
  // on a real defect.
  if (imageHostDelta.length > 0 && nodes.some((n) => IMAGE_TAGS.has(n.tag))) {
    return { type: "image-source", because: null };
  }
  // A delta we have no bucket for still explains the blob — naming it beats
  // calling the hotspot unattributed when we can in fact point at a property.
  if (deltas[0]) return { type: "unattributed", because: deltas[0] };
  // No node, or a node with no delta. The blob is real either way — the box
  // tree just cannot say what produced it, and claiming a type here would be
  // inventing one.
  return { type: "unattributed", because: null };
}

function nodeName(n: AttributedNode): string {
  if (!n.label) return n.key;
  return n.label === n.key ? n.label : `${n.label} (${n.key})`;
}

function describe(
  type: FindingType,
  hotspot: BBox,
  nodes: readonly AttributedNode[],
  imageHostDelta: readonly string[],
  because: BoxDelta | null,
): string {
  const where = `at ${hotspot.x},${hotspot.y} — ${hotspot.width}×${hotspot.height}`;
  const owner = because ? nodes.find((n) => n.deltas.includes(because)) : undefined;
  const who = owner ? nodeName(owner) : nodes[0] ? nodeName(nodes[0]) : null;

  if (type === "offset" && because?.deltaPx != null) {
    const px = Math.abs(because.deltaPx);
    const horizontal = because.prop === "rect.offsetX";
    const dir = because.deltaPx < 0 ? (horizontal ? "left" : "up") : horizontal ? "right" : "down";
    return `${who ?? "Content"} sits ${px}px further ${dir} than prod (${because.prop}: ${because.prod} → ${because.cand}) ${where}.`;
  }
  if (type === "image-source") {
    return `${who ?? "An image"} ${where} differs and the two sides serve images from different hosts (${imageHostDelta.join(", ")}) — recompression alone moves pixels, so this cannot reach zero until both use the same provider.`;
  }
  const delta = because;
  if (delta) {
    const arrow = `${delta.prop}: ${delta.prod} → ${delta.cand}`;
    const px = delta.deltaPx != null ? ` (${delta.deltaPx > 0 ? "+" : ""}${delta.deltaPx}px)` : "";
    return `${who} ${where}: ${arrow}${px}.`;
  }
  if (who) {
    return `${who} ${where} renders differently, but no box-tree delta explains it — check the computed styles and the CSS source for this node.`;
  }
  return `Difference ${where} could not be attributed to any element in the box tree — the subtree may be truncated, or the difference may sit outside it.`;
}
