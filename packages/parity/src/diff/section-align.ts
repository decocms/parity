/**
 * Which section of one page is which section of the other, when the two were built on different stacks (#1067): a
 * VTEX IO block and a FastStore component share no class, no key and no tag order, so a token diff of the two pages
 * is `unaligned` and judges nothing. Sections are paired by what a reader would call the same: the name each stack
 * gave it when both gave the same, the heading, the landmark it is, the texts and links it holds, and only then its
 * place between two sections already paired. What pairs nothing is said, with what was found on each side.
 *
 * `gate`'s pairing (commands/gate.ts) pairs one stack's page with itself across time and needs the same name on both
 * sides: across two stacks the names are the first thing that differs.
 */
import { type ServerDoc, type Token, contentOf } from "./server-html.ts";

/** What a section is made of, whatever the stack: the kinds of thing a reader finds in it, not their values. */
export const PARTS = [
  "heading",
  "image",
  "price",
  "installments",
  "buy",
  "form",
  "list",
  "shelf",
] as const;
export type Part = (typeof PARTS)[number];

export interface SectionRead {
  name: string;
  heading: string;
  /** header / footer / nav, when the section is one; "" otherwise. */
  landmark: string;
  /** Texts, alts and links (`contentOf`). */
  items: Set<string>;
  parts: Set<Part>;
  /** Elements in it: a section of 3 nodes and one of 300 are not one section renamed. */
  size: number;
}

/** `#` is what `readServerHtml` leaves of a number. */
const PRICE = /(?:R\$|US\$|\$|€|£)\s*#|#\s*(?:reais|BRL)\b/i;
const INSTALLMENTS = /\b#\s*x\b|\bem até\b|parcel|installment|sem juros|interest[- ]free/i;
const BUY =
  /^(?:adicionar (?:à|a|ao) (?:sacola|carrinho|bolsa)|add to (?:cart|bag)|comprar|buy)\b/i;
const LANDMARK_OF: Record<string, string> = {
  header: "header",
  footer: "footer",
  nav: "nav",
  banner: "header",
  contentinfo: "footer",
  navigation: "nav",
};

function partsOf(tokens: Token[]): Set<Part> {
  const parts = new Set<Part>();
  let prices = 0;
  let items = 0;
  let control = "";
  for (const t of tokens) {
    if (/^h[1-3]$/.test(t.tag)) parts.add("heading");
    else if (t.tag === "img" || t.tag === "picture") parts.add("image");
    else if (t.tag === "input" || t.tag === "select" || t.tag === "form") parts.add("form");
    else if (t.tag === "li") items++;
    if (t.tag === "button" || t.tag === "a") control = t.tag;
    else if (t.tag === `/${control}`) control = "";
    if (t.text !== undefined) {
      if (PRICE.test(t.text)) prices++;
      if (INSTALLMENTS.test(t.text)) parts.add("installments");
      if (control && BUY.test(t.text)) parts.add("buy");
    }
    if (t.tag === "button" && BUY.test(t.attrs["aria-label"] ?? "")) parts.add("buy");
  }
  if (prices) parts.add("price");
  // A run of prices is a list of products, whatever element holds it.
  if (prices >= 3) parts.add("shelf");
  if (items >= 3) parts.add("list");
  return parts;
}

/**
 * What pairs a section is read whole, even when the products differ: a product's name and price pair nothing, and
 * the menu, the footer and a shelf's heading are the site's, the same on both.
 */
export function readSections(doc: ServerDoc): SectionRead[] {
  return doc.sections.map((s) => {
    const tokens = doc.tokens.slice(s.from, s.to);
    const role = tokens[0]?.attrs.role ?? "";
    return {
      name: s.name,
      heading: (s.heading ?? "").toLowerCase(),
      landmark: LANDMARK_OF[s.tag ?? ""] ?? LANDMARK_OF[role] ?? "",
      items: new Set(contentOf(tokens).keys()),
      parts: partsOf(tokens),
      size: tokens.filter((t) => !t.tag.startsWith("/")).length,
    };
  });
}

export type PairedBy = "name" | "heading" | "landmark" | "content" | "position";
export interface Alignment {
  pairs: Array<{ prod: number; cand: number; by: PairedBy }>;
  prodOnly: number[];
  candOnly: number[];
  /** Prod sections whose counterpart sits elsewhere in cand's order (the fewest that explain it). */
  moved: number[];
  /** Too little paired to say which is which: nothing above is a finding then. */
  unaligned: boolean;
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z\d]+/g, "");
/** Names a section gets from its tag when nothing marks it: two of them say nothing about being one section. */
const GENERIC = /^(div|section|header|footer|nav|main|aside|article|span|ul|form)$/;
const jaccard = <T>(a: Set<T>, b: Set<T>) => {
  if (!a.size || !b.size) return 0;
  let common = 0;
  for (const x of a) if (b.has(x)) common++;
  return common / (a.size + b.size - common);
};
/** Below this, a pair is a coincidence: a parts match alone (1 at most) never pairs two sections. */
const PAIR_MIN = 2;

function scored(a: SectionRead, b: SectionRead): { score: number; by: PairedBy } {
  const reasons: Array<[PairedBy, number]> = [
    ["name", norm(a.name) && !GENERIC.test(a.name) && norm(a.name) === norm(b.name) ? 4 : 0],
    ["heading", a.heading && a.heading === b.heading ? 3 : 0],
    ["landmark", a.landmark && a.landmark === b.landmark ? 3 : 0],
    ["content", 4 * jaccard(a.items, b.items)],
  ];
  const score = reasons.reduce((n, [, v]) => n + v, 0) + jaccard(a.parts, b.parts);
  const by = reasons.reduce((best, r) => (r[1] > best[1] ? r : best))[0];
  return { score, by };
}

/** Indices (into `xs`) of a longest increasing run: the pairs that kept their order. */
function keptOrder(xs: number[]): Set<number> {
  const tails: number[] = [];
  const prev: number[] = xs.map(() => -1);
  for (let i = 0; i < xs.length; i++) {
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if ((xs[tails[mid] as number] as number) < (xs[i] as number)) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0) prev[i] = tails[lo - 1] as number;
    tails[lo] = i;
  }
  const out = new Set<number>();
  for (
    let i = tails.length ? (tails[tails.length - 1] as number) : -1;
    i >= 0;
    i = prev[i] as number
  )
    out.add(i);
  return out;
}

export function alignSections(prod: SectionRead[], cand: SectionRead[]): Alignment {
  const options: Array<{ i: number; j: number; score: number; by: PairedBy }> = [];
  prod.forEach((a, i) => {
    cand.forEach((b, j) => {
      const s = scored(a, b);
      if (s.score >= PAIR_MIN) options.push({ i, j, ...s });
    });
  });
  // Relative place only breaks a tie: two shelves with the same heading pair in their order.
  const at = (i: number, n: number) => (n > 1 ? i / (n - 1) : 0);
  options.sort(
    (p, q) =>
      q.score - p.score ||
      Math.abs(at(p.i, prod.length) - at(p.j, cand.length)) -
        Math.abs(at(q.i, prod.length) - at(q.j, cand.length)) ||
      p.i - q.i,
  );
  const ofProd = new Map<number, { j: number; by: PairedBy }>();
  const taken = new Set<number>();
  for (const o of options) {
    if (ofProd.has(o.i) || taken.has(o.j)) continue;
    ofProd.set(o.i, { j: o.j, by: o.by });
    taken.add(o.j);
  }
  const byMeaning = [...ofProd].sort((p, q) => p[0] - q[0]);
  const kept = keptOrder(byMeaning.map(([, v]) => v.j));
  const moved = byMeaning.filter((_, k) => !kept.has(k)).map(([i]) => i);

  // Between two sections paired in order, as many left on each side as on the other are the same ones in place: no
  // section came or went there. One more on a side, and nothing tells which one it was.
  const anchors = [
    [-1, -1],
    ...byMeaning.filter((_, k) => kept.has(k)).map(([i, v]) => [i, v.j]),
    [prod.length, cand.length],
  ] as Array<[number, number]>;
  for (let k = 1; k < anchors.length; k++) {
    const [pi, pj] = anchors[k - 1] as [number, number];
    const [ni, nj] = anchors[k] as [number, number];
    const left = range(pi + 1, ni).filter((i) => !ofProd.has(i));
    const right = range(pj + 1, nj).filter((j) => !taken.has(j));
    if (left.length && left.length === right.length)
      left.forEach((i, n) => {
        ofProd.set(i, { j: right[n] as number, by: "position" });
        taken.add(right[n] as number);
      });
  }
  const pairs = [...ofProd]
    .sort((p, q) => p[0] - q[0])
    .map(([i, v]) => ({ prod: i, cand: v.j, by: v.by }));
  const meaningful = pairs.filter((p) => p.by !== "position").length;
  return {
    pairs,
    prodOnly: range(0, prod.length).filter((i) => !ofProd.has(i)),
    candOnly: range(0, cand.length).filter((j) => !taken.has(j)),
    moved,
    // Position alone pairs a whole page when both have as many sections: that is a guess, not an alignment.
    unaligned: prod.length > 1 && meaningful * 2 < prod.length,
  };
}

const range = (from: number, to: number) =>
  Array.from({ length: Math.max(0, to - from) }, (_, k) => from + k);

/**
 * A prod section nothing on cand was paired with, and that no unpaired cand section could be either: what it is made
 * of is not there in anything left over of a like size. With such a candidate it is not missing, it is not settled.
 */
export function couldBe(a: SectionRead, b: SectionRead): boolean {
  const ratio = Math.max(a.size, b.size) / Math.max(1, Math.min(a.size, b.size));
  return ratio <= 4 && (jaccard(a.parts, b.parts) >= 0.5 || (!a.parts.size && !b.parts.size));
}
