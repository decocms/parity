import type { ClickRead, ElementRead, ElementsRead, SectionRead, SectionsRead } from "../engine/probe-read.ts";
import type { ConsoleEntry, NetworkEntry } from "../types/schema.ts";
import { diffConsole } from "./console.ts";
import {
  type Inventory,
  type MultisetDiff,
  type MultisetEntry,
  multisetDiff,
  normalizeSrc,
} from "./inventory.ts";

/**
 * The judgments behind `parity probe`, pure so they are tested without a browser. One rule runs
 * through all of them: a read that found nothing is `inconclusive`, never `match`. An empty diff
 * over zero items is the answer an agent hopes to hear, so every verdict carries what was read.
 *
 * - `match`        read on both sides, nothing differs in what was asked
 * - `differs`      read, and it differs
 * - `inconclusive` could not read or compare (a side did not answer, the scope matched nothing,
 *                  zero items on both sides, an unbounded page with an empty diff)
 * - `read`         one side only by request: nothing was compared (`compared: false`)
 */
export type ProbeVerdict = "match" | "differs" | "inconclusive" | "read";

export interface ProbeOptions {
  /** Entries listed per category. The totals are always complete. */
  limit: number;
  allowMissing: boolean;
  /** Section / page height difference below this is not a difference, px. */
  heightTolPx: number;
  /** Element box difference below this is not a difference, px. */
  rectTolPx: number;
}

export const DEFAULT_PROBE_OPTIONS: ProbeOptions = {
  limit: 20,
  allowMissing: false,
  // Sub-pixel rounding and a 1-2px border differ between engines; a deliberate layout change is
  // far larger. Same order of magnitude as the visual module's geometry slack.
  heightTolPx: 8,
  rectTolPx: 2,
};

const cut = <T>(xs: T[], n: number): T[] => xs.slice(0, n);

/** Where two sequences stop agreeing, and the two sequences from there (capped). */
export interface OrderDivergence {
  /** Index of the first position that differs; the shorter length when one is a prefix of the other. */
  firstDivergence: number;
  prod: string[];
  cand: string[];
  totals: { prod: number; cand: number };
}

/**
 * Sequence comparison for `--ordered`. The multiset diff cannot see "same products, different
 * order" (a sort that does not reorder), so this is the position-by-position read. Null = the
 * sequences are identical. A prefix with extra trailing items diverges AT the end of the shorter
 * one: the extra items are the difference, not a reorder of the shared ones.
 */
export function orderDiff(prod: string[], cand: string[], limit: number): OrderDivergence | null {
  const n = Math.min(prod.length, cand.length);
  let i = 0;
  while (i < n && prod[i] === cand[i]) i++;
  if (i === prod.length && i === cand.length) return null;
  return {
    firstDivergence: i,
    prod: prod.slice(i, i + limit),
    cand: cand.slice(i, i + limit),
    totals: { prod: prod.length, cand: cand.length },
  };
}

// ---- link / image / text sets ------------------------------------------------------------------

export interface SetReport {
  verdict: ProbeVerdict;
  compared: boolean;
  /** Items read per side (duplicates counted) and distinct. */
  read: { prod: number | null; cand: number | null };
  distinct?: { prod: number; cand: number };
  missingOnCand?: MultisetEntry[];
  extraOnCand?: MultisetEntry[];
  /** Totals when the lists above are cut to `limit`. */
  totals?: { missingOnCand: number; extraOnCand: number };
  /** Items of the single side that was read, when nothing was compared. */
  items?: string[];
  reason?: string;
  /** A difference that is read, but over a page that appends on scroll: batches landed, not the migration. */
  caveat?: string;
  /** With `--ordered`: the first position where the two sequences differ. Absent = same order. */
  order?: OrderDivergence;
}

export function judgeSet(
  prod: Inventory | undefined,
  cand: Inventory | undefined,
  o: ProbeOptions,
  ctx: { within?: string; unbounded?: boolean; ordered?: boolean } = {},
): SetReport {
  if (!prod && !cand) {
    return { verdict: "inconclusive", compared: false, read: { prod: null, cand: null }, reason: "no side was read" };
  }
  const scopeEmpty = (side: string, inv: Inventory | undefined) =>
    ctx.within && inv && inv.scopeMatches === 0 ? `--within "${ctx.within}" matched nothing on ${side}` : null;
  if (!prod || !cand) {
    const only = (prod ?? cand) as Inventory;
    const empty = scopeEmpty(prod ? "prod" : "cand", only);
    return {
      verdict: empty ? "inconclusive" : "read",
      compared: false,
      read: { prod: prod?.items.length ?? null, cand: cand?.items.length ?? null },
      items: cut(only.items, o.limit),
      ...(empty ? { reason: empty } : {}),
    };
  }
  const read = { prod: prod.items.length, cand: cand.items.length };
  const empty = scopeEmpty("prod", prod) ?? scopeEmpty("cand", cand);
  if (empty && !o.allowMissing) return { verdict: "inconclusive", compared: false, read, reason: empty };
  const d: MultisetDiff = multisetDiff(prod.items, cand.items);
  const base = {
    compared: true,
    read,
    distinct: d.distinct,
    missingOnCand: cut(d.missingOnCand, o.limit),
    extraOnCand: cut(d.extraOnCand, o.limit),
    totals: { missingOnCand: d.missingOnCand.length, extraOnCand: d.extraOnCand.length },
  };
  if (read.prod === 0 && read.cand === 0) {
    return { ...base, verdict: "inconclusive", reason: "zero items on both sides: nothing was compared" };
  }
  const order = ctx.ordered ? orderDiff(prod.items, cand.items, o.limit) : null;
  if (!d.same || order) {
    return {
      ...base,
      ...(order ? { order } : {}),
      verdict: "differs",
      ...(ctx.unbounded
        ? { caveat: "the page appends content as it is scrolled: how many batches landed differs per run, so read the differences, do not count them" }
        : {}),
    };
  }
  if (ctx.unbounded) {
    return {
      ...base,
      verdict: "inconclusive",
      reason: "the page appends content as it is scrolled: an empty diff over a bounded capture is not a match",
    };
  }
  return { ...base, verdict: "match" };
}

// ---- sections ------------------------------------------------------------------------------------

export interface SectionPair {
  name: string;
  prod: { top: number; height: number; placeholder: boolean } | null;
  cand: { top: number; height: number; placeholder: boolean } | null;
  /** cand.height - prod.height; null when unpaired. */
  delta: number | null;
}

export interface SectionsReport {
  verdict: ProbeVerdict;
  compared: boolean;
  read: { prod: number | null; cand: number | null };
  pageHeight: { prod: number | null; cand: number | null; delta: number | null; comparable: boolean };
  sections: SectionPair[];
  /** Pairs that differ (unpaired, height beyond tolerance, placeholder on one side). */
  differing: number;
  reason?: string;
}

const brief = (s: SectionRead) => ({ top: s.top, height: s.height, placeholder: s.placeholder });

/** Pair by name and occurrence index: the n-th `ProductShelf` on prod with the n-th on cand. */
export function pairSections(prod: SectionRead[], cand: SectionRead[]): SectionPair[] {
  const seen = new Map<string, number>();
  const nth = (s: SectionRead) => {
    const i = seen.get(s.name) ?? 0;
    seen.set(s.name, i + 1);
    return i;
  };
  const byKey = new Map<string, SectionRead>();
  for (const s of cand) byKey.set(`${s.name}#${nth(s)}`, s);
  seen.clear();
  const out: SectionPair[] = [];
  const used = new Set<string>();
  for (const s of prod) {
    const k = `${s.name}#${nth(s)}`;
    const c = byKey.get(k);
    if (c) used.add(k);
    out.push({ name: s.name, prod: brief(s), cand: c ? brief(c) : null, delta: c ? c.height - s.height : null });
  }
  seen.clear();
  for (const s of cand) {
    const k = `${s.name}#${nth(s)}`;
    if (!used.has(k)) out.push({ name: s.name, prod: null, cand: brief(s), delta: null });
  }
  return out;
}

export function judgeSections(
  prod: SectionsRead | undefined,
  cand: SectionsRead | undefined,
  o: ProbeOptions,
  ctx: { unbounded?: boolean } = {},
): SectionsReport {
  const read = { prod: prod?.sections.length ?? null, cand: cand?.sections.length ?? null };
  if (!prod || !cand) {
    const one = prod ?? cand;
    return {
      verdict: one ? (one.sections.length === 0 ? "inconclusive" : "read") : "inconclusive",
      compared: false,
      read,
      pageHeight: { prod: prod?.pageHeight ?? null, cand: cand?.pageHeight ?? null, delta: null, comparable: false },
      sections: one ? one.sections.map((s) => ({ name: s.name, prod: prod ? brief(s) : null, cand: cand ? brief(s) : null, delta: null })) : [],
      differing: 0,
      ...(!one ? { reason: "no side was read" } : one.sections.length === 0 ? { reason: "no sections found" } : {}),
    };
  }
  const sections = pairSections(prod.sections, cand.sections);
  const differing = sections.filter(
    (p) =>
      !p.prod ||
      !p.cand ||
      Math.abs(p.delta ?? 0) > o.heightTolPx ||
      p.prod.placeholder !== p.cand.placeholder,
  ).length;
  const delta = cand.pageHeight - prod.pageHeight;
  const comparable = !ctx.unbounded;
  const heightDiffers = comparable && Math.abs(delta) > Math.max(o.heightTolPx, prod.pageHeight * 0.01);
  const base = {
    compared: true,
    read,
    pageHeight: { prod: prod.pageHeight, cand: cand.pageHeight, delta, comparable },
    sections,
    differing,
  };
  if (prod.sections.length === 0 && cand.sections.length === 0) {
    return { ...base, verdict: "inconclusive", reason: "no sections found on either side: nothing was compared" };
  }
  if (differing > 0 || heightDiffers) return { ...base, verdict: "differs" };
  return { ...base, verdict: "match" };
}

// ---- console ---------------------------------------------------------------------------------------

export interface ConsoleSide {
  /** Console entries of the page (all types) read, before `--match`. */
  entriesRead: number;
  /** Errors + warnings that matched. */
  matched: number;
  distinct: number;
  byClass: Record<string, number>;
  first: Array<{ type: string; cls: string; text: string }>;
}

export interface ConsoleReport {
  verdict: ProbeVerdict;
  compared: boolean;
  match: string | null;
  prod: ConsoleSide | null;
  cand: ConsoleSide | null;
  /** Distinct messages cand logs that prod does not. */
  newOnCand: Array<{ type: string; cls: string; text: string }>;
  /** Every new message counted by class, before `limit` cuts `newOnCand`: the short output leads with it. */
  newByClass?: Record<string, number>;
  resolvedOnCand: number;
  reason?: string;
}

function matcher(src: string | undefined): RegExp | null {
  if (!src) return null;
  try {
    return new RegExp(src, "i");
  } catch {
    return new RegExp(src.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
  }
}

export function judgeConsole(
  prod: ConsoleEntry[] | undefined,
  cand: ConsoleEntry[] | undefined,
  o: ProbeOptions,
  match?: string,
): ConsoleReport {
  const re = matcher(match);
  const pick = (es: ConsoleEntry[] | undefined) =>
    es?.filter((e) => (e.type === "error" || e.type === "warning") && (!re || re.test(e.text)));
  const mp = pick(prod);
  const mc = pick(cand);
  const d = diffConsole(mp ?? [], mc ?? [], { errorsOnly: false });
  const side = (all: ConsoleEntry[] | undefined, m: ConsoleEntry[] | undefined, cl: typeof d.prodErrors): ConsoleSide | null => {
    if (!all || !m) return null;
    const byClass: Record<string, number> = {};
    for (const c of cl) byClass[c.cls] = (byClass[c.cls] ?? 0) + 1;
    return {
      entriesRead: all.length,
      matched: m.length,
      distinct: cl.length,
      byClass,
      first: cut(cl, o.limit).map((c) => ({ type: c.entry.type, cls: c.cls, text: c.entry.text.slice(0, 240) })),
    };
  };
  const newOnCand = cut(d.newInCand, o.limit).map((c) => ({ type: c.entry.type, cls: c.cls, text: c.entry.text.slice(0, 240) }));
  const newByClass: Record<string, number> = {};
  for (const c of d.newInCand) newByClass[c.cls] = (newByClass[c.cls] ?? 0) + 1;
  const out = {
    match: match ?? null,
    prod: side(prod, mp, d.prodErrors),
    cand: side(cand, mc, d.candErrors),
    newOnCand,
    ...(prod && cand ? { newByClass } : {}),
    resolvedOnCand: d.resolvedInCand.length,
  };
  if (!prod && !cand) return { ...out, verdict: "inconclusive", compared: false, reason: "no side was read" };
  if (!prod || !cand) return { ...out, verdict: "read", compared: false };
  return { ...out, compared: true, verdict: d.newInCand.length > 0 ? "differs" : "match" };
}

// ---- requests ------------------------------------------------------------------------------------

export interface RequestSide {
  requestsRead: number;
  matched: number;
  byStatus: Record<string, number>;
  first: Array<{ url: string; status: number; type: string }>;
}

export interface RequestsReport {
  verdict: ProbeVerdict;
  compared: boolean;
  match: string;
  prod: RequestSide | null;
  cand: RequestSide | null;
  missingOnCand?: MultisetEntry[];
  extraOnCand?: MultisetEntry[];
  reason?: string;
}

const trimUrl = (u: string) => (u.length > 140 ? `${u.slice(0, 137)}...` : u);

export function judgeRequests(
  prod: NetworkEntry[] | undefined,
  cand: NetworkEntry[] | undefined,
  o: ProbeOptions,
  match: string,
): RequestsReport {
  const re = matcher(match) as RegExp;
  const pick = (n: NetworkEntry[] | undefined) => n?.filter((r) => re.test(r.url));
  const mp = pick(prod);
  const mc = pick(cand);
  const side = (all: NetworkEntry[] | undefined, m: NetworkEntry[] | undefined): RequestSide | null => {
    if (!all || !m) return null;
    const byStatus: Record<string, number> = {};
    for (const r of m) byStatus[String(r.status)] = (byStatus[String(r.status)] ?? 0) + 1;
    return {
      requestsRead: all.length,
      matched: m.length,
      byStatus,
      first: cut(m, o.limit).map((r) => ({ url: trimUrl(r.url), status: r.status, type: r.resourceType })),
    };
  };
  const out = { match, prod: side(prod, mp), cand: side(cand, mc) };
  if (!prod && !cand) return { ...out, verdict: "inconclusive", compared: false, reason: "no side was read" };
  if (!prod || !cand) return { ...out, verdict: "read", compared: false };
  const key = (r: NetworkEntry) => normalizeSrc(r.url) ?? r.url;
  const d = multisetDiff((mp ?? []).map(key), (mc ?? []).map(key));
  const diff = { missingOnCand: cut(d.missingOnCand, o.limit), extraOnCand: cut(d.extraOnCand, o.limit) };
  if (!mp?.length && !mc?.length && !o.allowMissing) {
    return { ...out, ...diff, compared: true, verdict: "inconclusive", reason: "no request matched on either side: nothing was compared" };
  }
  return { ...out, ...diff, compared: true, verdict: d.same ? "match" : "differs" };
}

// ---- element -------------------------------------------------------------------------------------

export interface ElementReport {
  verdict: ProbeVerdict;
  compared: boolean;
  found: { prod: number | null; cand: number | null };
  prod?: ElementRead | null;
  cand?: ElementRead | null;
  /** cand - prod, per box edge. */
  delta?: { x: number; y: number; w: number; h: number };
  styleDiff?: Record<string, [prod: string, cand: string]>;
  textSame?: boolean;
  /** With `--ordered`: the first position where the element's links differ. */
  linksOrder?: OrderDivergence;
  reason?: string;
}

export function judgeElement(
  prod: ElementsRead | undefined,
  cand: ElementsRead | undefined,
  o: ProbeOptions,
  target: string,
  ordered = false,
): ElementReport {
  const found = { prod: prod?.found ?? null, cand: cand?.found ?? null };
  const sides = { prod: prod?.first ?? null, cand: cand?.first ?? null };
  if (!prod && !cand) return { verdict: "inconclusive", compared: false, found, reason: "no side was read" };
  if (!prod || !cand) {
    const one = prod ?? cand;
    return {
      verdict: one?.found ? "read" : "inconclusive",
      compared: false,
      found,
      ...sides,
      ...(one?.found ? {} : { reason: `${target} matched nothing` }),
    };
  }
  if (prod.found === 0 || cand.found === 0) {
    const missing = [prod.found === 0 ? "prod" : "", cand.found === 0 ? "cand" : ""].filter(Boolean).join(" and ");
    if (!o.allowMissing) {
      return { verdict: "inconclusive", compared: false, found, ...sides, reason: `${target} matched nothing on ${missing} (--allow-missing to treat as a finding)` };
    }
    return { verdict: prod.found === cand.found ? "match" : "differs", compared: true, found, ...sides };
  }
  const p = prod.first as ElementRead;
  const c = cand.first as ElementRead;
  const delta = { x: c.rect.x - p.rect.x, y: c.rect.y - p.rect.y, w: c.rect.w - p.rect.w, h: c.rect.h - p.rect.h };
  const styleDiff: Record<string, [string, string]> = {};
  for (const k of Object.keys(p.styles)) {
    if (p.styles[k] !== c.styles[k]) styleDiff[k] = [p.styles[k] as string, c.styles[k] ?? ""];
  }
  const moved = Object.values(delta).some((v) => Math.abs(v) > o.rectTolPx);
  const textSame = p.text === c.text;
  const linksOrder = ordered ? orderDiff(p.links, c.links, o.limit) : null;
  const differs =
    prod.found !== cand.found ||
    moved ||
    Object.keys(styleDiff).length > 0 ||
    !textSame ||
    p.visible !== c.visible ||
    !!linksOrder;
  return {
    verdict: differs ? "differs" : "match",
    compared: true,
    found,
    ...sides,
    delta,
    styleDiff,
    textSame,
    ...(linksOrder ? { linksOrder } : {}),
  };
}

// ---- click ---------------------------------------------------------------------------------------

export interface ClickReport {
  verdict: ProbeVerdict | "finding";
  compared: boolean;
  prod?: ClickRead | null;
  cand?: ClickRead | null;
  differences?: string[];
  reason?: string;
}

const opened = (c: ClickRead) => c.dialogsAfter > c.dialogsBefore;

export function judgeClick(prod: ClickRead | null | undefined, cand: ClickRead | null | undefined, hasBoth: boolean): ClickReport {
  if (hasBoth && (!prod || !cand)) {
    const m = [!prod ? "prod" : "", !cand ? "cand" : ""].filter(Boolean).join(" and ");
    return { verdict: "inconclusive", compared: false, prod, cand, reason: `the click target was not found on ${m}` };
  }
  if (!hasBoth) {
    const one = prod ?? cand;
    if (!one) return { verdict: "inconclusive", compared: false, prod, cand, reason: "the click target was not found" };
    return { verdict: one.obscured ? "finding" : "read", compared: false, prod, cand, ...(one.obscured ? { differences: [`the target is obscured by ${one.hit}`] } : {}) };
  }
  const p = prod as ClickRead;
  const c = cand as ClickRead;
  const differences: string[] = [];
  if (p.obscured !== c.obscured) differences.push(`obscured: prod=${p.obscured ? p.hit : "no"} cand=${c.obscured ? c.hit : "no"}`);
  if (p.navigated !== c.navigated) differences.push(`navigated: prod=${p.navigated} cand=${c.navigated}`);
  if (opened(p) !== opened(c)) differences.push(`dialog opened: prod=${opened(p)} cand=${opened(c)}`);
  if ((p.overlayShare ?? 0) > 0.2 !== ((c.overlayShare ?? 0) > 0.2)) differences.push(`overlay blocks the page: prod=${p.overlayShare} cand=${c.overlayShare}`);
  if (p.newErrors.length > 0 !== c.newErrors.length > 0) differences.push(`console errors after the click: prod=${p.newErrors.length} cand=${c.newErrors.length}`);
  return { verdict: differences.length ? "differs" : "match", compared: true, prod, cand, differences };
}
