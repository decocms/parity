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

/** Weight given to a non-numeric change, in "px-equivalent" units. */
const VALUE_CHANGE_WEIGHT = 8;
const STRUCTURAL_CHANGE_WEIGHT = 40;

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

/**
 * Labels are a better alignment key than structure when they exist, because the
 * two sides are different stacks: a FastStore section and its deco original
 * agree on `data-section="Header/Menu"` and agree on almost no wrapper markup.
 * Only unique labels are used — a label appearing twice on one side cannot
 * disambiguate anything.
 */
function uniqueLabelIndex(nodes: BoxNode[]): Map<string, BoxNode> {
  const seen = new Map<string, BoxNode | null>();
  for (const n of nodes) {
    if (!n.label) continue;
    seen.set(n.label, seen.has(n.label) ? null : n);
  }
  const out = new Map<string, BoxNode>();
  for (const [k, v] of seen) if (v) out.set(k, v);
  return out;
}

/**
 * Pair nodes across two trees: exact structural key first, then unique label
 * for whatever is left over. Two passes rather than one scoring function
 * because a wrong pairing produces a confidently wrong delta table, and the
 * cheap deterministic rules cover the cases that matter.
 */
export function alignBoxTrees(
  prod: BoxNode[],
  cand: BoxNode[],
): { pairs: Array<[BoxNode, BoxNode]>; onlyInProd: BoxNode[]; onlyInCand: BoxNode[] } {
  const candByKey = indexByKey(cand);
  const pairs: Array<[BoxNode, BoxNode]> = [];
  const usedCand = new Set<BoxNode>();
  const leftoverProd: BoxNode[] = [];

  for (const p of prod) {
    const c = candByKey.get(p.key);
    if (c && !usedCand.has(c)) {
      pairs.push([p, c]);
      usedCand.add(c);
    } else {
      leftoverProd.push(p);
    }
  }

  const leftoverCand = cand.filter((c) => !usedCand.has(c));
  const candByLabel = uniqueLabelIndex(leftoverCand);
  const stillProd: BoxNode[] = [];
  for (const p of leftoverProd) {
    const c = p.label ? candByLabel.get(p.label) : undefined;
    if (c && !usedCand.has(c)) {
      pairs.push([p, c]);
      usedCand.add(c);
    } else {
      stillProd.push(p);
    }
  }

  return {
    pairs,
    onlyInProd: stillProd,
    onlyInCand: cand.filter((c) => !usedCand.has(c)),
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
  const tolerancePx = opts.tolerancePx ?? 1;
  const maxDeltas = opts.maxDeltas ?? 200;
  const { pairs, onlyInProd, onlyInCand } = alignBoxTrees(prod, cand);

  const deltas: BoxDelta[] = [];
  for (const [p, c] of pairs) {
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
          weight: Math.abs(d),
        });
        continue;
      }

      deltas.push({
        key: p.key,
        label: p.label,
        prop,
        prod: a || "(empty)",
        cand: b || "(empty)",
        deltaPx: null,
        weight: STRUCTURAL_PROPS.has(prop) ? STRUCTURAL_CHANGE_WEIGHT : VALUE_CHANGE_WEIGHT,
      });
    }
  }

  // Stable order: weight desc, then key/prop so two runs print identically.
  deltas.sort(
    (x, y) => y.weight - x.weight || x.key.localeCompare(y.key) || x.prop.localeCompare(y.prop),
  );

  const brief = (n: BoxNode): UnmatchedNode => ({ key: n.key, label: n.label, tag: n.tag });
  return {
    matched: pairs.length,
    onlyInProd: onlyInProd.map(brief),
    onlyInCand: onlyInCand.map(brief),
    deltas: deltas.slice(0, maxDeltas),
    truncated: opts.truncated ?? false,
  };
}

/** True when the two subtrees are the same shape and within tolerance. */
export function isGeometryClean(diff: BoxTreeDiff): boolean {
  return diff.deltas.length === 0 && diff.onlyInProd.length === 0 && diff.onlyInCand.length === 0;
}

/**
 * Render the diff as the table a human or an agent reads. Plain text on
 * purpose: it goes into a terminal, a PR comment and an agent prompt, and the
 * whole point is that the numbers are the message.
 */
export function formatBoxTreeDiff(diff: BoxTreeDiff, opts: { limit?: number } = {}): string {
  const limit = opts.limit ?? 40;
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
  for (const n of diff.onlyInProd) {
    lines.push(`${n.key.padEnd(keyW)}  ${"—".padEnd(propW)}  only in prod${n.label ? ` (${n.label})` : ""}`);
  }
  for (const n of diff.onlyInCand) {
    lines.push(`${n.key.padEnd(keyW)}  ${"—".padEnd(propW)}  only in cand${n.label ? ` (${n.label})` : ""}`);
  }
  if (diff.truncated) lines.push("TRUNCATED — node cap hit; absence of a delta is not proof");
  return lines.join("\n");
}
