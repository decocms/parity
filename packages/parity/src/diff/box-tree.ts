/**
 * Box-tree diff — the numeric answer to "everything is a little off".
 *
 * The visual-diff path reports a pixelmatch percentage and an LLM paragraph.
 * Neither can say `margin-top: 32 → 24`, so on every real migration a person
 * ends up doing the comparison by eye: screenshot, screenshot, "the top margin
 * is wrong", "the logo is not centred". That feedback is not actionable by an
 * agent and it does not converge.
 *
 * This module is the deterministic half. Given two subtree snapshots (see
 * `../engine/box-tree.ts` for the reader), it aligns the trees and reports
 * numeric deltas sorted by magnitude. No LLM, no tokens, reproducible run to
 * run — which also means a fix loop can gate on it.
 *
 * Deliberately pure: the reader owns the browser, this owns the comparison, so
 * the alignment and ranking rules are unit-testable without Playwright.
 */

import type { BoxNode } from "../engine/box-tree.ts";
import { canonicalLabel, type LabelAliases } from "../migrate/aliases.ts";
import { TOLERANCES } from "../checks/tolerances.ts";

export interface BoxDelta {
  /** Structural path of the node, e.g. `header>div[0]>a[2]`. */
  key: string;
  /** `data-section` / `data-testid` / id, when the markup carries one. */
  label: string | null;
  /** Longhand CSS property, or a `rect.*` pseudo-property. */
  prop: string;
  prod: string;
  cand: string;
  /** Signed px difference (cand − prod) when both sides parse as a length. */
  deltaPx: number | null;
  /** Ordering weight — bigger sorts first. */
  weight: number;
}

export interface UnmatchedNode {
  key: string;
  label: string | null;
  tag: string;
  /**
   * True when this node has no counterpart but something inside it does — the
   * port dropped a wrapper, it did not drop the content. Read as "only in prod"
   * it looks like a missing element, which is how a reader ends up hunting for
   * something that is not gone.
   */
  contentsPaired?: boolean;
}

export interface BoxTreeDiff {
  /** Nodes paired across the two trees. */
  matched: number;
  onlyInProd: UnmatchedNode[];
  onlyInCand: UnmatchedNode[];
  /** Property differences on matched nodes, biggest first. */
  deltas: BoxDelta[];
  /** True when either reader hit its node/depth cap, so absence is not proof. */
  truncated: boolean;
}

export interface DiffBoxTreesOptions {
  /**
   * Differences at or below this many px are dropped. 1px is subpixel rounding
   * and font-metric noise between two engines rendering the same thing; a real
   * spacing regression is never 1px.
   */
  tolerancePx?: number;
  /** Cap on reported deltas. The tail is noise once the head is fixed. */
  maxDeltas?: number;
  truncated?: boolean;
  /**
   * Plan-derived spelling table for the label pass. Two stacks name the same
   * component differently; without this the label pass only pairs nodes whose
   * markup happens to agree. See `../migrate/aliases.ts`.
   */
  aliases?: LabelAliases;
}

/**
 * Properties whose *value* (not magnitude) changing is a layout decision rather
 * than a nudge — a flex direction flip or `object-fit: cover → contain` breaks a
 * component in a way no px delta describes. Weighted above a typical spacing
 * miss so they surface first.
 */
const STRUCTURAL_PROPS = new Set([
  "display",
  "position",
  "flex-direction",
  "justify-content",
  "align-items",
  "align-self",
  "justify-self",
  "text-align",
  "object-fit",
  "overflow",
  "white-space",
  "visibility",
  "grid-template-columns",
  "grid-template-rows",
]);

/**
 * Type on a node that actually carries text. A heading rendered at 48px/400
 * where production has 22px/500 is a defect essentially every time: nobody
 * arrives at the wrong type by a strategy decision, whereas container geometry
 * differs between two stacks constantly and legitimately.
 *
 * Only when the node bears text — a `font-size` difference on an empty wrapper
 * is inherited and changes nothing anybody sees.
 */
const TYPE_PROPS = new Set([
  "font-size",
  "font-weight",
  "line-height",
  "letter-spacing",
  "text-transform",
  "text-align",
]);

/**
 * Ranking, in three tiers, because magnitude alone ranks a report backwards.
 *
 * On a real PLP the loudest row was `body rect.height 53046px → 5892px`: the
 * legacy page ships its whole listing in one document, the port mounts a
 * three-page window and appends as sentinels cross. A true statement about two
 * pagination strategies, uninformative as parity, and structurally guaranteed
 * to be the biggest number on the page. Two rows below it sat a heading at
 * twice production's size and the wrong weight, shipped four hours earlier —
 * found only because someone read past the top of the table.
 *
 * So type outranks any px delta, a value change outranks a nudge, and a px
 * delta's weight is capped: past a few hundred pixels "huge" is all the
 * ordering that is left, and letting it climb without limit buries everything
 * that localizes a defect.
 */
const TYPE_CHANGE_WEIGHT = 2_000;
const STRUCTURAL_CHANGE_WEIGHT = 1_000;
const VALUE_CHANGE_WEIGHT = 8;
const PX_WEIGHT_CEILING = 999;

/** How much a numeric difference is worth for ordering. */
function pxWeight(deltaPx: number): number {
  return Math.min(Math.abs(deltaPx), PX_WEIGHT_CEILING);
}

/** True when this property/node pair is a statement about type. */
function isTypeChange(prop: string, node: BoxNode): boolean {
  return TYPE_PROPS.has(prop) && Boolean(node.text);
}

/**
 * Parse a single CSS length to px. Returns null for anything that is not one
 * unambiguous px value — `auto`, `normal`, percentages, multi-value shorthands,
 * colors. Callers then fall back to a string comparison, which is correct:
 * `margin: auto` vs `margin: 0px` is a real difference with no meaningful
 * magnitude.
 */
export function parsePx(value: string): number | null {
  const v = value.trim();
  if (!v) return null;
  const m = /^(-?\d+(?:\.\d+)?)px$/.exec(v);
  if (!m?.[1]) return null;
  return Number.parseFloat(m[1]);
}

/** Round to 2dp so 12.000000001 and 12 compare equal and print clean. */
const r2 = (n: number) => Math.round(n * 100) / 100;

function indexByKey(nodes: BoxNode[]): Map<string, BoxNode> {
  const out = new Map<string, BoxNode>();
  for (const n of nodes) if (!out.has(n.key)) out.set(n.key, n);
  return out;
}

/** Parent's structural path, or null at the subtree root. */
function parentKey(key: string): string | null {
  const i = key.lastIndexOf(">");
  return i < 0 ? null : key.slice(0, i);
}

/** `display: none` and a collapsed box are the same thing to a reader. */
const isHidden = (n: BoxNode) => n.styles.display === "none" || n.rect.width * n.rect.height === 0;

/** Big enough that "it is not rendering" is a claim about the layout, not noise. */
const substantial = (n: BoxNode) => n.rect.width >= 8 && n.rect.height >= 8;

/**
 * The `sr-only` signature: taken out of flow and collapsed to a sliver, so the
 * text inside is read by a screen reader and never seen. Its box carries no
 * layout information, which is the point of it.
 */
function isVisuallyHidden(n: BoxNode): boolean {
  const pos = n.styles.position;
  if (pos !== "absolute" && pos !== "fixed") return false;
  return n.rect.width <= 1 || n.rect.height <= 1;
}

/**
 * Two sanity checks on a pairing that rests on position alone. Neither applies
 * to an anchored pairing: when a label proves the identity, a box that collapsed
 * or lost its text is the defect being hunted and gets reported as one. It is
 * the position that never justifies the claim.
 *
 *  - A rendered box and a collapsed one are not the same element.
 *  - Neither are a box carrying text and a box carrying none. `textContent`
 *    includes descendants, so this is really "these two subtrees have nothing
 *    in common" — which is how a menu scrim came to be measured against a nav
 *    row holding New In / Men / Women.
 */
function sameKindOfBox(p: BoxNode, c: BoxNode): boolean {
  if (isHidden(p) !== isHidden(c) && (substantial(p) || substantial(c))) return false;
  if (Boolean(p.text) !== Boolean(c.text)) return false;
  if (textsDisagree(p, c)) return false;
  return true;
}

/** Words long enough to identify something. Prices and punctuation drop out. */
function contentTokens(n: BoxNode): Set<string> {
  const out = new Set<string>();
  for (const w of (n.text ?? "").toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
    if (w.length >= 3) out.add(w);
  }
  return out;
}

/**
 * Two boxes whose text has no word in common are not the same element, however
 * well their positions line up.
 *
 * This is the residue the other guards miss. Prod's action cluster began with a
 * 32px icon button where the port's began with its 180px search pill: same
 * paired parent, same path segment, both rendered, both carrying text. Every
 * structural check passed and the report read `rect.width 32px → 180px`, which
 * is worse than an absurd number because it looks like a defect someone should
 * fix. The only evidence available was the words inside — one said "Buscar",
 * the other named a different action.
 *
 * Both sides must have tokens, so a pairing is never refused for text one side
 * simply does not have (`text` is already truncated at 40 chars, and a
 * container inherits its descendants' text). Overlap of a single word is
 * enough — truncation and a stray nested label must not break a good pairing.
 */
function textsDisagree(p: BoxNode, c: BoxNode): boolean {
  const pt = contentTokens(p);
  if (pt.size === 0) return false;
  const ct = contentTokens(c);
  if (ct.size === 0) return false;
  for (const w of pt) if (ct.has(w)) return false;
  return true;
}

/**
 * A text anchor: enough characters to identify an element across two stacks.
 * Deliberately tag-blind — prod's `<button>New In` and the port's `<a>New In`
 * are the same nav item, and that difference is the finding, not a reason to
 * refuse the pairing.
 */
function textAnchor(n: BoxNode): string | null {
  const t = n.text?.trim();
  return t && t.length >= 3 ? t : null;
}

/**
 * Index by a key. A key more than one node claims is dropped — a duplicate
 * cannot disambiguate anything, and picking the first would pair two unrelated
 * elements and report confident nonsense.
 *
 * One kind of duplicate is not ambiguity, though: `textContent` includes
 * descendants, so a nav, its `ul`, its `li` and its `button` all read as
 * `"New In"`. Dropping that group would throw away the best anchor on the page.
 * When the claimants form a single ancestor chain the innermost one is the
 * element the text actually belongs to, so the chain collapses to it.
 */
function uniqueIndex(
  nodes: BoxNode[],
  keyOf: (n: BoxNode) => string | null,
): Map<string, BoxNode> {
  const groups = new Map<string, BoxNode[]>();
  for (const n of nodes) {
    const k = keyOf(n);
    if (!k) continue;
    const list = groups.get(k) ?? [];
    list.push(n);
    groups.set(k, list);
  }
  const out = new Map<string, BoxNode>();
  for (const [k, list] of groups) {
    const innermost = list.filter(
      (n) => !list.some((o) => o !== n && o.key.startsWith(`${n.key}>`)),
    );
    const only = innermost.length === 1 ? innermost[0] : undefined;
    if (only) out.set(k, only);
  }
  return out;
}

/**
 * Anchors — pairings backed by evidence from the markup rather than by
 * position. A `data-section` attribute (canonicalised through the plan's alias
 * table) first, then a unique text run. Both sides must be unique.
 */
function anchorPairs(
  prod: BoxNode[],
  cand: BoxNode[],
  aliases: LabelAliases | undefined,
  usedP: Set<BoxNode>,
  usedC: Set<BoxNode>,
): Array<[BoxNode, BoxNode]> {
  const keys: Array<(n: BoxNode) => string | null> = [
    // The subtree root is the one pairing both sides agree on by construction:
    // it is what `--selector` and `--cand-selector` named. Anchoring it pins the
    // top of every wrapper chain, which is what tells the propagation below
    // where prod's extra wrapper stops corresponding to anything.
    (n) => (parentKey(n.key) ? null : VIRTUAL_ROOT),
    (n) => (n.label ? canonicalLabel(aliases, n.label) : null),
    textAnchor,
  ];
  const pairs: Array<[BoxNode, BoxNode]> = [];
  for (const keyOf of keys) {
    const pi = uniqueIndex(
      prod.filter((n) => !usedP.has(n)),
      keyOf,
    );
    const ci = uniqueIndex(
      cand.filter((n) => !usedC.has(n)),
      keyOf,
    );
    for (const [k, p] of pi) {
      const c = ci.get(k);
      if (!c || usedC.has(c)) continue;
      pairs.push([p, c]);
      usedP.add(p);
      usedC.add(c);
    }
  }
  return pairs;
}

/**
 * A stand-in parent for the nodes that have none, so the descent below has one
 * place to start from whether the snapshot has a single root or several.
 */
const VIRTUAL_ROOT = "\u0000root";

/**
 * Children of each key, in document order. A node whose parent is not in the
 * snapshot — the root itself, or anything left dangling by the depth cap —
 * hangs off the virtual root, so nothing drops out of the descent.
 */
function childIndex(nodes: BoxNode[]): Map<string, BoxNode[]> {
  const present = new Set(nodes.map((n) => n.key));
  const out = new Map<string, BoxNode[]>();
  for (const n of nodes) {
    const parent = parentKey(n.key);
    const pk = parent && present.has(parent) ? parent : VIRTUAL_ROOT;
    const list = out.get(pk) ?? [];
    list.push(n);
    out.set(pk, list);
  }
  return out;
}

/**
 * Propagate anchors along the wrapper chains, in both directions.
 *
 * Wrapper `div`s carry no label and no text, so nothing identifies them
 * directly — but if two leaves are provably the same element, their parents are
 * very probably the same element too. Walking up in lockstep from each anchor
 * turns one identified leaf into an identified chain, which is what lets the
 * diff survive two stacks that nest the same section differently. Downward, the
 * same argument only holds through an only child: with two children there is
 * nothing to say which is which, so the descent stops there and leaves the
 * question to the anchors.
 *
 * Two rules keep it honest. The nearest claim to an anchor wins, because
 * evidence decays with distance — that is what stops a leaf anchor five levels
 * down from claiming a wrapper the root anchor already claims one level down,
 * which is exactly where prod's extra wrapper stops corresponding. And a node
 * that two anchors claim for different partners at the same distance is
 * dropped: disagreement between anchors is evidence that the chains do not
 * correspond, not a tie to break.
 */
function propagateAnchors(
  anchors: Array<[BoxNode, BoxNode]>,
  prodByKey: Map<string, BoxNode>,
  candByKey: Map<string, BoxNode>,
  usedP: Set<BoxNode>,
  usedC: Set<BoxNode>,
): Array<[BoxNode, BoxNode]> {
  const prodKids = childIndex([...prodByKey.values()]);
  const candKids = childIndex([...candByKey.values()]);
  const claims: Array<{ p: BoxNode; c: BoxNode; dist: number }> = [];

  for (const [ap, ac] of anchors) {
    let p = ap;
    let c = ac;
    for (let dist = 1; ; dist++) {
      const pk = parentKey(p.key);
      const ck = parentKey(c.key);
      if (!pk || !ck) break;
      const pp = prodByKey.get(pk);
      const cc = candByKey.get(ck);
      if (!pp || !cc || pp.tag !== cc.tag || !sameKindOfBox(pp, cc)) break;
      claims.push({ p: pp, c: cc, dist });
      p = pp;
      c = cc;
    }

    p = ap;
    c = ac;
    for (let dist = 1; ; dist++) {
      const pp = prodKids.get(p.key);
      const cc = candKids.get(c.key);
      if (pp?.length !== 1 || cc?.length !== 1) break;
      const [pn] = pp;
      const [cn] = cc;
      if (!pn || !cn || pn.tag !== cn.tag || !sameKindOfBox(pn, cn)) break;
      claims.push({ p: pn, c: cn, dist });
      p = pn;
      c = cn;
    }
  }

  const disputed = new Set<string>();
  const partners = new Map<string, Set<string>>();
  for (const { p, c, dist } of claims) {
    for (const [a, b] of [
      [`p:${p.key}:${dist}`, c.key],
      [`c:${c.key}:${dist}`, p.key],
    ] as const) {
      const set = partners.get(a) ?? new Set<string>();
      set.add(b);
      partners.set(a, set);
      if (set.size > 1) disputed.add(a);
    }
  }

  claims.sort((a, b) => a.dist - b.dist);
  const pairs: Array<[BoxNode, BoxNode]> = [];
  for (const { p, c, dist } of claims) {
    if (usedP.has(p) || usedC.has(c)) continue;
    if (disputed.has(`p:${p.key}:${dist}`) || disputed.has(`c:${c.key}:${dist}`)) continue;
    pairs.push([p, c]);
    usedP.add(p);
    usedC.add(c);
  }
  return pairs;
}

/**
 * Pair nodes across two trees, strongest evidence first: labelled and
 * text-identified nodes, then their ancestor chains, then — for whatever is
 * left — the structural path.
 *
 * The order is the point. Pairing by path first is what produced the worst
 * class of false report: two stacks that lay a header out in the opposite order
 * (`div[0]>div[1]>div[0]` against `div[0]>div[0]`) collide on the index, so the
 * visible desktop row pairs against the hidden mobile one. That mispairing then
 * sorts to the top of the delta table, because a wrong pairing produces bigger
 * numbers than any real defect. Path is the weakest evidence available, so it
 * runs last and only where anchors have not already settled the region.
 */
export function alignBoxTrees(
  prod: BoxNode[],
  cand: BoxNode[],
  aliases?: LabelAliases,
): { pairs: Array<[BoxNode, BoxNode]>; onlyInProd: BoxNode[]; onlyInCand: BoxNode[] } {
  const prodByKey = indexByKey(prod);
  const candByKey = indexByKey(cand);
  const usedP = new Set<BoxNode>();
  const usedC = new Set<BoxNode>();

  const anchors = anchorPairs(prod, cand, aliases, usedP, usedC);
  const pairs: Array<[BoxNode, BoxNode]> = [
    ...anchors,
    ...propagateAnchors(anchors, prodByKey, candByKey, usedP, usedC),
  ];

  /**
   * Descend from what is already paired, matching children by their own path
   * segment (`div[0]`, which is the tag plus its index among same-tag
   * siblings). Two properties matter:
   *
   * A child is only offered a pairing under a paired PARENT. The nearest paired
   * *ancestor* is not enough, and treating it as enough is what let a real run
   * pair prod's full-screen menu scrim against the port's desktop nav row: both
   * sat at `header>div[0]>div[0]`, their shared parent was unpaired, and the
   * subtree root three levels up was accepted as the ancestor that justified
   * it. One mispairing then generated eighteen of the twenty-five rows in the
   * report — a 900px scrim measured against a 28px nav row.
   *
   * And matching is RELATIVE to the pair, not by absolute path, so once an
   * anchor bridges an extra wrapper on one side the whole subtree below it
   * keeps pairing. Where the two structures agree this is identical to matching
   * on the absolute path.
   */
  const lastSegment = (key: string) => key.slice(key.lastIndexOf(">") + 1);
  const prodKids = childIndex(prod);
  const candKids = childIndex(cand);
  const queue: Array<[string, string]> = [
    [VIRTUAL_ROOT, VIRTUAL_ROOT],
    ...pairs.map(([p, c]): [string, string] => [p.key, c.key]),
  ];
  for (let i = 0; i < queue.length; i++) {
    const at = queue[i];
    if (!at) continue;
    const [pKey, cKey] = at;
    const kids = prodKids.get(pKey);
    const candSiblings = candKids.get(cKey);
    if (!kids || !candSiblings) continue;
    const bySegment = new Map<string, BoxNode>();
    for (const n of candSiblings) if (!usedC.has(n)) bySegment.set(lastSegment(n.key), n);
    for (const pn of kids) {
      if (usedP.has(pn)) continue;
      const cn = bySegment.get(lastSegment(pn.key));
      if (!cn || usedC.has(cn)) continue;
      if (!sameKindOfBox(pn, cn)) continue;
      pairs.push([pn, cn]);
      usedP.add(pn);
      usedC.add(cn);
      queue.push([pn.key, cn.key]);
    }
  }

  return {
    pairs,
    onlyInProd: prod.filter((p) => !usedP.has(p)),
    onlyInCand: cand.filter((c) => !usedC.has(c)),
  };
}

/** `rect` fields compared as pseudo-properties, so they rank with the rest. */
function rectProps(n: BoxNode): Record<string, string> {
  return {
    "rect.width": `${r2(n.rect.width)}px`,
    "rect.height": `${r2(n.rect.height)}px`,
    "rect.offsetX": `${r2(n.rect.x)}px`,
    "rect.offsetY": `${r2(n.rect.y)}px`,
  };
}

export function diffBoxTrees(
  prod: BoxNode[],
  cand: BoxNode[],
  opts: DiffBoxTreesOptions = {},
): BoxTreeDiff {
  const tolerancePx = opts.tolerancePx ?? TOLERANCES.geometry.boxTreeTolerancePx.value;
  const maxDeltas = opts.maxDeltas ?? 200;
  const { pairs, onlyInProd, onlyInCand } = alignBoxTrees(prod, cand, opts.aliases);

  const deltas: BoxDelta[] = [];
  for (const [p, c] of pairs) {
    // A visually-hidden node's box is a technique, not a layout: `sr-only` is a
    // 1px absolutely-positioned element holding the label a sighted user reads
    // off an icon instead. Comparing its geometry against a rendered box
    // produces four or five rows — width, position, overflow, white-space —
    // that are all one fact, and the fact is worth one row.
    if (isVisuallyHidden(p) !== isVisuallyHidden(c)) {
      const hiddenOnProd = isVisuallyHidden(p);
      deltas.push({
        key: p.key,
        label: p.label,
        prop: "visually-hidden",
        prod: hiddenOnProd ? "yes" : "no",
        cand: hiddenOnProd ? "no" : "yes",
        deltaPx: null,
        weight: STRUCTURAL_CHANGE_WEIGHT,
      });
      continue;
    }
    const pAll = { ...p.styles, ...rectProps(p) };
    const cAll = { ...c.styles, ...rectProps(c) };
    for (const prop of Object.keys(pAll)) {
      const a = pAll[prop] ?? "";
      const b = cAll[prop] ?? "";
      if (a === b) continue;

      const pa = parsePx(a);
      const pb = parsePx(b);
      if (pa !== null && pb !== null) {
        const d = r2(pb - pa);
        if (Math.abs(d) <= tolerancePx) continue;
        deltas.push({
          key: p.key,
          label: p.label,
          prop,
          prod: a,
          cand: b,
          deltaPx: d,
          weight: isTypeChange(prop, p) ? TYPE_CHANGE_WEIGHT + pxWeight(d) : pxWeight(d),
        });
        continue;
      }

      const weight = isTypeChange(prop, p)
        ? TYPE_CHANGE_WEIGHT
        : STRUCTURAL_PROPS.has(prop)
          ? STRUCTURAL_CHANGE_WEIGHT
          : VALUE_CHANGE_WEIGHT;
      deltas.push({
        key: p.key,
        label: p.label,
        prop,
        prod: a || "(empty)",
        cand: b || "(empty)",
        deltaPx: null,
        weight,
      });
    }
  }

  // Stable order: weight desc, then key/prop so two runs print identically.
  deltas.sort(
    (x, y) => y.weight - x.weight || x.key.localeCompare(y.key) || x.prop.localeCompare(y.prop),
  );

  const pairedKeys = { prod: pairs.map(([p]) => p.key), cand: pairs.map(([, c]) => c.key) };
  const brief =
    (side: "prod" | "cand") =>
    (n: BoxNode): UnmatchedNode => ({
      key: n.key,
      label: n.label,
      tag: n.tag,
      contentsPaired: pairedKeys[side].some((k) => k.startsWith(`${n.key}>`)),
    });
  return {
    matched: pairs.length,
    onlyInProd: onlyInProd.map(brief("prod")),
    onlyInCand: onlyInCand.map(brief("cand")),
    deltas: deltas.slice(0, maxDeltas),
    // The delta cap counts as truncation. It did not, and that was a false
    // negative the disclaimer did not cover: a caller that resolves a visual
    // difference to a node and finds no delta for it would read "nothing
    // explains this" when the explanation had merely been sliced off the end
    // of a sorted list. `truncated` is the one flag saying absence is not
    // proof, so every way of producing absence has to set it.
    truncated: (opts.truncated ?? false) || deltas.length > maxDeltas,
  };
}

/** True when the two subtrees are the same shape and within tolerance. */
/**
 * A diff of nothing against nothing. Both selectors matched an element with
 * nothing inside it — a harness route that failed to mount the component, a
 * section that rendered empty, a `--cand-selector` typo that happened to hit a
 * bare wrapper — so there are no deltas, and no deltas reads as agreement.
 *
 * It has to be its own verdict, because the dangerous failure is not the one
 * that produces a wrong answer, it is the one that produces the answer you were
 * hoping for. "geometry: clean" on a component that never rendered is a green
 * gate a convergence loop will happily exit through.
 *
 * Narrow on purpose: one node on each side and nothing to say about it. A thin
 * but real comparison — one element against one element with a delta between
 * them — is a measurement, and a side with content the other lacks is reported
 * as unmatched rather than as nothing.
 */
export function isBoxTreeInconclusive(diff: BoxTreeDiff): boolean {
  const prodNodes = diff.matched + diff.onlyInProd.length;
  const candNodes = diff.matched + diff.onlyInCand.length;
  return prodNodes <= 1 && candNodes <= 1 && diff.deltas.length === 0;
}

export function isGeometryClean(diff: BoxTreeDiff): boolean {
  return (
    !isBoxTreeInconclusive(diff) &&
    diff.deltas.length === 0 &&
    diff.onlyInProd.length === 0 &&
    diff.onlyInCand.length === 0
  );
}

/**
 * Render the diff as the table a human or an agent reads. Plain text on
 * purpose: it goes into a terminal, a PR comment and an agent prompt, and the
 * whole point is that the numbers are the message.
 */
export function formatBoxTreeDiff(diff: BoxTreeDiff, opts: { limit?: number } = {}): string {
  const limit = opts.limit ?? 40;
  if (isBoxTreeInconclusive(diff)) {
    return `geometry: INCONCLUSIVE — ${diff.matched} node(s) paired, so nothing was compared. Check that both selectors match something with content.`;
  }
  if (isGeometryClean(diff)) {
    return `geometry: clean (${diff.matched} nodes matched)${diff.truncated ? " — TRUNCATED, absence is not proof" : ""}`;
  }

  const lines: string[] = [];
  const shown = diff.deltas.slice(0, limit);
  const keyW = Math.max(4, ...shown.map((d) => d.key.length));
  const propW = Math.max(4, ...shown.map((d) => d.prop.length));

  lines.push(`${"node".padEnd(keyW)}  ${"property".padEnd(propW)}  prod → cand`);
  for (const d of shown) {
    const change =
      d.deltaPx === null
        ? `${d.prod} → ${d.cand}`
        : `${d.prod} → ${d.cand}   ${d.deltaPx > 0 ? "+" : ""}${d.deltaPx}`;
    lines.push(`${d.key.padEnd(keyW)}  ${d.prop.padEnd(propW)}  ${change}`);
  }
  if (diff.deltas.length > shown.length) {
    lines.push(`… ${diff.deltas.length - shown.length} more`);
  }
  // "only in prod" on a node whose contents paired reads as a missing element,
  // and sends a reader hunting for something that is not gone. It is a dropped
  // wrapper, which is a normal outcome of porting between two stacks.
  const unmatched = (n: UnmatchedNode, side: string) =>
    `${n.key.padEnd(keyW)}  ${"—".padEnd(propW)}  ${
      n.contentsPaired ? `wrapper only in ${side} — its contents paired` : `only in ${side}`
    }${n.label ? ` (${n.label})` : ""}`;
  for (const n of diff.onlyInProd) lines.push(unmatched(n, "prod"));
  for (const n of diff.onlyInCand) lines.push(unmatched(n, "cand"));
  if (diff.truncated) lines.push("TRUNCATED — node cap hit; absence of a delta is not proof");
  return lines.join("\n");
}
