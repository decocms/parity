import type { CheckResult, FixedElement, Issue } from "../types/schema.ts";
import type { CheckContext } from "./index.ts";
import { unitCounts } from "./lib/counts.ts";
import { channelDistance, type ParsedColor, parseCssColor } from "./lib/css-color.ts";
import { type PagePair, pairCaptures } from "./lib/pairing.ts";
import { TOLERANCES } from "./tolerances.ts";

const T = TOLERANCES.fixedStyle;

/**
 * "Do the floating bars (position: fixed|sticky) look the same at load?"
 *
 * The defect class: a fixed header wrapper that is invisible at load (`opacity: 0`, revealed by a
 * scroll) and so invisible to the pixel pass on both sides, whose background is translucent with a
 * backdrop blur on prod and opaque with none on the candidate. The computed styles say so at load,
 * on identical rects; the capture records them (`engine/fixed-elements-probe.ts`) and this check is
 * a pure function of the recorded values, so `parity replay` and `--golden` judge it without a
 * browser.
 *
 * Pairing is by geometry, never by class or selector (utility class hashes differ between stacks):
 * same position kind, every rect edge within `rectTolPx`/`rectTolRatio`, and a compatible landmark
 * (same visible text, or same tag/role, or either side has no text). One cand element pairs with at
 * most one prod element.
 *
 * Per paired element ONE issue (not one per property: a header that differs in three properties is
 * one defect, and acceptance is by id), with the worst severity:
 *  - `backdrop-filter` on one side only, or background alpha differing by more than `alphaMedium`
 *    (translucent vs opaque), or two colours a channel distance of `channelMedium` apart: medium.
 *  - Smaller: blur radius, alpha under `alphaMedium`, colour shade, bottom border, box-shadow or
 *    background-image presence, visible-at-load vs hidden: low.
 *  - Site-wide escalation: a `medium` finding that repeats (same bar, same differing properties) on
 *    at least `siteWideMinPages` pages AND `siteWideRatio` of that viewport's judged page pairs is
 *    raised to `high` and shares a `rootCause`. A style defect on a bar present on every page is seen
 *    by every visitor; left per-page at medium, `rankTopIssues` (severity first) buries it under
 *    single-page highs. `low` findings (a drawer backdrop's blur radius) are never escalated.
 *  - z-index, top/bottom, pointer-events are recorded for the message and NEVER judged on their own:
 *    stacking order only means something against siblings that are not recorded, and `z-50` vs
 *    `z-[100]` is an ordinary difference between stacks with no visible effect. A rect difference
 *    beyond tolerance is not a pair at all (the visual checks own geometry).
 *  - A colour that cannot be parsed to alpha or sRGB (an unresolved `color-mix()`, display-p3) is not
 *    judged for that property; `rgb()`/`oklab()`/`oklch()`/`color(srgb)` serialisations of one
 *    colour compare equal.
 *
 * Presence is not this check's question: an element on one side only (a consent bar, a promo strip)
 * is no style finding (`html-structural` and the visual checks own it). A page pair where either
 * side has no probe, or has fixed elements but nothing pairs, is inconclusive; a pair with none on
 * both sides is not a unit at all. Zero compared units is `skipped`, never `pass`.
 *
 * Local dev candidate: computed styles are the stylesheet's, identical in a dev server and a
 * production build once settled, so unlike volume checks nothing is downgraded for `localhost`; a
 * dev page whose CSS never loaded has no fixed elements and lands in "nothing pairs" above.
 */
export function fixedStyleParity(ctx: CheckContext): CheckResult {
  const start = Date.now();
  const { pairs } = pairCaptures(ctx.prodPages, ctx.candPages);
  const issues: Issue[] = [];
  const judged: string[] = [];
  const unjudged: string[] = [];
  let withBars = 0;
  const sigs = new Map<Issue, { sig: string; vp: string }>();

  for (const pair of pairs) {
    const prod = pair.prod.fixedElements;
    const cand = pair.cand.fixedElements;
    if (!prod || !cand) {
      unjudged.push(pair.key);
      issues.push(
        inconclusive(
          pair,
          `no probe on ${!prod && !cand ? "either side" : !prod ? "prod" : "cand"}`,
        ),
      );
      continue;
    }
    const pEls = prod.elements.filter(renders);
    const cEls = cand.elements.filter(renders);
    if (pEls.length === 0 && cEls.length === 0) continue;
    withBars++;
    const matched = matchElements(pEls, cEls);
    if (matched.length === 0) {
      unjudged.push(pair.key);
      issues.push(
        inconclusive(
          pair,
          `${pEls.length} fixed/sticky element(s) on prod, ${cEls.length} on cand, none pairs by position, size and landmark`,
        ),
      );
      continue;
    }
    judged.push(pair.key);
    for (const j of judgeMatched(pair, matched)) {
      sigs.set(j.issue, { sig: j.sig, vp: pair.viewport });
      issues.push(j.issue);
    }
  }
  const siteWide = escalateSiteWide(issues, sigs, pairs, judged);

  const live = issues.filter((i) => !i.inconclusive);
  const compared = judged.length;
  const status: CheckResult["status"] = live.some(
    (i) => i.severity === "high" || i.severity === "critical",
  )
    ? "fail"
    : live.length > 0
      ? "warn"
      : compared === 0
        ? "skipped"
        : "pass";
  const summary =
    compared === 0
      ? `nothing compared: ${
          pairs.length === 0
            ? "no prod x cand page pairs"
            : withBars === 0 && unjudged.length === 0
              ? "no fixed/sticky elements on either side of any page pair"
              : `${unjudged.length} of ${pairs.length} page pair(s) had no probe or no element that pairs`
        }`
      : `${compared} page pair(s) compared, ${live.length} fixed-element style finding(s)${
          unjudged.length ? `, ${unjudged.length} not judged` : ""
        }${siteWide.map((w) => `; site-wide: ${w}`).join("")}`;

  return {
    name: "fixed-style-parity",
    status,
    severity: "medium",
    durationMs: Date.now() - start,
    summary,
    issues,
    ...unitCounts({ unit: "page-pair", judged, unjudged, issues }),
    data: { pairs: pairs.length, compared, notJudged: unjudged.length },
  };
}

/**
 * Raises a repeated `medium` to `high`. Grouped per viewport because the bar's size differs between
 * them and so does the denominator (a page can be judged on desktop and not on mobile). Returns one
 * "<bar> on N of M pages" note per escalated group for the summary.
 */
function escalateSiteWide(
  issues: Issue[],
  sigs: Map<Issue, { sig: string; vp: string }>,
  pairs: PagePair[],
  judged: string[],
): string[] {
  const judgedSet = new Set(judged);
  const total = new Map<string, number>();
  for (const p of pairs)
    if (judgedSet.has(p.key)) total.set(p.viewport, (total.get(p.viewport) ?? 0) + 1);

  const groups = new Map<string, Issue[]>();
  for (const i of issues) {
    const s = sigs.get(i);
    if (!s || i.severity !== "medium") continue;
    const k = `${s.vp}|${s.sig}`;
    groups.set(k, [...(groups.get(k) ?? []), i]);
  }
  const notes: string[] = [];
  for (const [k, g] of groups) {
    const vp = k.slice(0, k.indexOf("|"));
    const pages = new Set(g.map((i) => i.page)).size;
    const m = total.get(vp) ?? 0;
    if (pages < T.siteWideMinPages.value || pages < T.siteWideRatio.value * m) continue;
    for (const i of g) {
      i.severity = "high";
      i.rootCause = `fixed-style:${sigs.get(i)?.sig}`;
      i.summary += ` (site-wide: on ${pages} of ${m} pages)`;
    }
    notes.push(`[${vp}] on ${pages} of ${m} pages`);
  }
  return notes;
}

function inconclusive(pair: PagePair, why: string): Issue {
  return {
    id: `fixed-style:no-pair:${pair.key}`,
    severity: "low",
    inconclusive: true,
    category: "visual",
    page: pair.key,
    check: "fixed-style-parity",
    summary: `[${pair.viewport}] ${pair.key}: fixed-element styles not compared (${why})`,
    details:
      "Styles are compared between the SAME fixed/sticky element on both sides, found by position and size. Without a probe, or with nothing that pairs, there is nothing to compare, and that is not evidence the styles match. Re-capture with a current parity.",
  };
}

/** A zero-sized element paints nothing (the probe skips them; a hand-built or older recording may not). */
function renders(e: FixedElement): boolean {
  return e.rect.width > 0 && e.rect.height > 0;
}

const within = (a: number, b: number): boolean =>
  Math.abs(a - b) <= Math.max(T.rectTolPx.value, T.rectTolRatio.value * Math.max(a, b));

function rectDistance(a: FixedElement, b: FixedElement): number | null {
  if (a.position !== b.position) return null;
  const [p, c] = [a.rect, b.rect];
  if (
    !within(p.x, c.x) ||
    !within(p.y, c.y) ||
    !within(p.width, c.width) ||
    !within(p.height, c.height)
  )
    return null;
  return (
    Math.abs(p.x - c.x) +
    Math.abs(p.y - c.y) +
    Math.abs(p.width - c.width) +
    Math.abs(p.height - c.height)
  );
}

const norm = (s: string): string => s.toLowerCase().replace(/\s+/g, " ").trim();

/** 2 same text, 1 same tag/role or a side without text, null incompatible. */
function landmarkScore(a: FixedElement, b: FixedElement): number | null {
  const [la, lb] = [a.landmark, b.landmark];
  if (la.label && lb.label && norm(la.label) === norm(lb.label)) return 2;
  const kind = (l: FixedElement["landmark"]) => norm(l.role || l.tag);
  if (kind(la) === kind(lb) || !la.label || !lb.label) return 1;
  return null;
}

/** Greedy 1:1 pairing, best landmark then smallest rect distance first. */
function matchElements(prod: FixedElement[], cand: FixedElement[]): [FixedElement, FixedElement][] {
  const edges: { p: number; c: number; score: number; dist: number }[] = [];
  prod.forEach((p, pi) =>
    cand.forEach((c, ci) => {
      const dist = rectDistance(p, c);
      const score = dist === null ? null : landmarkScore(p, c);
      if (dist !== null && score !== null) edges.push({ p: pi, c: ci, score, dist });
    }),
  );
  edges.sort((a, b) => b.score - a.score || a.dist - b.dist);
  const usedP = new Set<number>();
  const usedC = new Set<number>();
  const out: [FixedElement, FixedElement][] = [];
  for (const e of edges) {
    if (usedP.has(e.p) || usedC.has(e.c)) continue;
    usedP.add(e.p);
    usedC.add(e.c);
    out.push([prod[e.p] as FixedElement, cand[e.c] as FixedElement]);
  }
  return out;
}

type Diff = { sev: "medium" | "low"; prop: string; text: string };

const blurRadius = (v: string): number | null => {
  const m = /blur\(\s*([\d.]+)px\s*\)/i.exec(v);
  return m ? Number.parseFloat(m[1] as string) : null;
};
const hasBackdrop = (v: string): boolean => !!v && v.trim().toLowerCase() !== "none";
const visibleAtLoad = (e: FixedElement): boolean =>
  e.visibility !== "hidden" && e.opacity > T.visibleOpacity.value;
const fmt = (n: number): string => String(Math.round(n * 100) / 100);

function diffElements(p: FixedElement, c: FixedElement): Diff[] {
  const out: Diff[] = [];

  const pb = hasBackdrop(p.backdropFilter);
  const cb = hasBackdrop(c.backdropFilter);
  if (pb !== cb) {
    out.push({
      sev: "medium",
      prop: "backdrop-filter",
      text: `backdrop-filter: prod ${p.backdropFilter} -> cand ${c.backdropFilter}`,
    });
  } else if (pb && cb) {
    const [rp, rc] = [blurRadius(p.backdropFilter), blurRadius(c.backdropFilter)];
    if (rp !== null && rc !== null && Math.abs(rp - rc) > T.blurPx.value)
      out.push({
        sev: "low",
        prop: "backdrop-blur",
        text: `backdrop-filter blur: prod ${rp}px -> cand ${rc}px`,
      });
  }

  const bgText = `background-color: prod ${p.backgroundColor} -> cand ${c.backgroundColor}`;
  const [pc, cc] = [parseCssColor(p.backgroundColor), parseCssColor(c.backgroundColor)];
  if (pc && cc) {
    const bg = judgeColor(pc, cc);
    if (bg) out.push({ sev: bg, prop: "background-color", text: bgText });
  }

  if (p.hasBackgroundImage !== c.hasBackgroundImage)
    out.push({
      sev: "low",
      prop: "background-image",
      text: `background-image: prod ${p.hasBackgroundImage ? "set" : "none"} -> cand ${c.hasBackgroundImage ? "set" : "none"}`,
    });
  if (p.hasBoxShadow !== c.hasBoxShadow)
    out.push({
      sev: "low",
      prop: "box-shadow",
      text: `box-shadow: prod ${p.hasBoxShadow ? "set" : "none"} -> cand ${c.hasBoxShadow ? "set" : "none"}`,
    });

  const [bwp, bwc] = [p.borderBottomWidth, c.borderBottomWidth];
  if (Math.abs(bwp - bwc) > T.borderPx.value || bwp >= 1 !== bwc >= 1) {
    out.push({
      sev: "low",
      prop: "border-bottom",
      text: `bottom border: prod ${fmt(bwp)}px -> cand ${fmt(bwc)}px`,
    });
  } else if (bwp >= 1 && bwc >= 1) {
    const [bp, bc] = [parseCssColor(p.borderBottomColor), parseCssColor(c.borderBottomColor)];
    if (bp && bc && judgeColor(bp, bc))
      out.push({
        sev: "low",
        prop: "border-color",
        text: `bottom border colour: prod ${p.borderBottomColor} -> cand ${c.borderBottomColor}`,
      });
  }

  if (visibleAtLoad(p) !== visibleAtLoad(c))
    out.push({
      sev: "low",
      prop: "visible-at-load",
      text: `visible at load: prod ${visibleAtLoad(p) ? "yes" : "no"} (opacity ${fmt(p.opacity)}) -> cand ${visibleAtLoad(c) ? "yes" : "no"} (opacity ${fmt(c.opacity)})`,
    });
  return out;
}

/** Severity of the difference between two parsed colours, null when they match. */
function judgeColor(a: ParsedColor, b: ParsedColor): "medium" | "low" | null {
  if (a.alpha !== null && b.alpha !== null) {
    const d = Math.abs(a.alpha - b.alpha);
    if (d > T.alphaMedium.value) return "medium";
    if (d > T.alphaLow.value) return "low";
    // Two nearly transparent colours paint nothing: their channels are not evidence.
    if (Math.min(a.alpha, b.alpha) < T.alphaLow.value) return null;
  }
  const dist = channelDistance(a, b);
  if (dist === null) return null;
  return dist >= T.channelMedium.value ? "medium" : dist > T.channelLow.value ? "low" : null;
}

const slug = (s: string): string =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 24);

/** How the element reads in a message: tag/role, its label, where it sits. */
export function describeFixed(e: FixedElement): string {
  const l = e.landmark;
  const kind = l.role ? `${l.tag}[role=${l.role}]` : l.tag;
  const where =
    e.position === "sticky"
      ? `sticky top ${e.top}`
      : e.top !== "auto"
        ? `fixed top ${e.top}`
        : `fixed bottom ${e.bottom}`;
  return `${kind}${l.label ? ` "${l.label}"` : ""} (${where}, ${e.rect.width}x${e.rect.height})`;
}

/**
 * One issue per distinct (element description, differences) on a page, with a count. A storefront
 * stacks several identical backdrops (one per drawer) and a real pair reported the same
 * `blur 4px -> 8px` four times per page; four copies of one cause are one finding.
 */
function judgeMatched(
  pair: PagePair,
  matched: [FixedElement, FixedElement][],
): { issue: Issue; sig: string }[] {
  const groups = new Map<string, { p: FixedElement; c: FixedElement; diffs: Diff[]; n: number }>();
  for (const [p, c] of matched) {
    const diffs = diffElements(p, c);
    if (diffs.length === 0) continue;
    const key = `${describeFixed(c)}|${diffs.map((d) => d.text).join(";")}`;
    const g = groups.get(key);
    if (g) g.n++;
    else groups.set(key, { p, c, diffs, n: 1 });
  }
  const seen = new Map<string, number>();
  // The signature carries no size, page or viewport, so desktop and mobile of one bar share a
  // `rootCause` and fold into one row; only the label and the differing properties name it.
  return [...groups.values()].map((g) => ({
    issue: toIssue(pair, g.p, g.c, g.diffs, g.n, seen),
    sig: `${slug(g.p.landmark.label || g.p.landmark.role || g.p.landmark.tag) || "element"}:${g.diffs
      .filter((d) => d.sev === "medium")
      .map((d) => d.prop)
      .sort()
      .join("+")}`,
  }));
}

function toIssue(
  pair: PagePair,
  p: FixedElement,
  c: FixedElement,
  diffs: Diff[],
  count: number,
  seen: Map<string, number>,
): Issue {
  const severity = diffs.some((d) => d.sev === "medium") ? "medium" : "low";
  const worst = diffs.filter((d) => d.sev === severity);
  const base = `fixed-style:${slug(p.landmark.label || p.landmark.role || p.landmark.tag) || "element"}:${pair.key}`;
  const n = (seen.get(base) ?? 0) + 1;
  seen.set(base, n);
  const extra = diffs.length - worst.length;
  return {
    id: n > 1 ? `${base}:${n}` : base,
    severity,
    category: "visual",
    page: pair.key,
    check: "fixed-style-parity",
    summary: `[${pair.viewport}] ${count > 1 ? `${count}x ` : ""}${describeFixed(c)} ${count > 1 ? "are" : "is"} styled differently from prod: ${worst.map((d) => d.text).join("; ")}${extra > 0 ? ` (+${extra} smaller)` : ""}`,
    details: `${diffs.map((d) => d.text).join("\n")}\nSame box on both sides (prod ${JSON.stringify(p.rect)}, cand ${JSON.stringify(c.rect)})${count > 1 ? `; ${count} elements on this page share this exact box and difference` : ""}; recorded at load, scrollY 0, which is why the pixel diff does not see an element that is hidden or faded until a scroll. z-index prod ${p.zIndex} / cand ${c.zIndex} is recorded but not judged. Page URL: ${pair.cand.url}`,
    suggestedFix:
      "Compare the element's computed background-color and backdrop-filter on prod and cand in devtools (Computed tab) and port the one the finding names; Tailwind v3 -> v4 renames (`backdrop-blur-*`, `bg-white/10`) are the usual cause.",
  };
}
