/**
 * An opening of production against the same opening on a candidate: triggered on both sides, then compared.
 *
 * Production's side is the recording (`open-states.json`); the candidate's is opened live with the same reader, so
 * both are what became visible after the same gesture. The comparison is about contents first — which links, in
 * which order, at which level — because two drawers of the same size with other links are a different menu, and a
 * pixel or box comparison calls them close. The panel's box tree is compared the way a closed component is, and
 * how it closes (Escape, a click outside) and whether focus moves into it are compared as facts.
 *
 * Never "same" by default: an opening that does not open on one side is `inconclusive` and names that side, and
 * two panels with nothing in either (no link, no box) are "nothing compared", not equal.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { type BoxTreeDiff, diffBoxTrees, isGeometryClean } from "../diff/box-tree.ts";
import { launchBrowser, newContext } from "../engine/browser.ts";
import { captureRules } from "../engine/capture-options.ts";
import { acceptCookieBanner } from "../engine/cookie-banner.ts";
import {
  type FoundTrigger,
  type OpenFacts,
  type OpenLink,
  openOne,
  rankTriggers,
  scanRawTriggers,
} from "../engine/open-states.ts";
import { recordingRules } from "../storage/capture-store.ts";
import type { Viewport } from "../types/schema.ts";
import {
  type OpenStatesRecord,
  type RecordedOpenView,
  type RecordedOpening,
  readOpenStates,
  readRecordedTree,
} from "./open-states.ts";

export type OpenVerdict = "same" | "differs" | "inconclusive";

export interface LinkDiff {
  prod: number;
  cand: number;
  /** In production, not on the candidate (`text → href`). */
  missing: string[];
  /** On the candidate, not in production. */
  extra: string[];
  /** The first place where the shared links are in another order, or null. */
  outOfOrder: { at: number; prod: string; cand: string } | null;
  /** Links per level (1 = shown on open, 2 = inside a submenu). */
  levels: { prod: [number, number]; cand: [number, number] };
}

export interface OpenComparison {
  id: string;
  kind: string;
  label: string;
  viewport: Viewport;
  page: string;
  verdict: OpenVerdict;
  /** For `inconclusive`: which side could not be read. */
  side?: "prod" | "cand";
  reason?: string;
  /** Each difference, one line, in English (the hub words them in pt-BR from the fields). */
  differences: string[];
  links?: LinkDiff;
  /** The open panel's size on each side, in CSS px: `[width, height]`. */
  panel?: { prod: [number, number]; cand: [number, number] };
  geometry?: {
    matched: number;
    deltas: number;
    onlyInProd: number;
    onlyInCand: number;
    top: string[];
  };
  facts?: { prod: OpenFacts; cand: OpenFacts };
  /** The candidate's open picture, when one was taken. */
  candShot?: string;
  /** The label of the trigger used on the candidate. */
  candTrigger?: string;
}

export interface OpenCompareReport {
  version: 1;
  comparedAt: string;
  cand: string;
  recordedAt: string | null;
  results: OpenComparison[];
  counts: { same: number; differs: number; inconclusive: number };
  /** Why nothing was compared, when nothing was. */
  nothing?: string;
}

const norm = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();
const linkKey = (l: OpenLink) => `${norm(l.text)} → ${l.href.replace(/\/$/, "") || "/"}`;

/** Which links, in which order, at which level. Pure, exported for the test. */
export function diffLinks(prod: OpenLink[], cand: OpenLink[]): LinkDiff {
  const p = prod.map(linkKey);
  const c = cand.map(linkKey);
  const inC = new Set(c);
  const inP = new Set(p);
  const sharedP = p.filter((k) => inC.has(k));
  const sharedC = c.filter((k) => inP.has(k));
  let outOfOrder: LinkDiff["outOfOrder"] = null;
  for (let i = 0; i < Math.min(sharedP.length, sharedC.length); i++) {
    if (sharedP[i] !== sharedC[i]) {
      outOfOrder = { at: i, prod: sharedP[i] as string, cand: sharedC[i] as string };
      break;
    }
  }
  const lv = (ls: OpenLink[]): [number, number] => [
    ls.filter((l) => l.level === 1).length,
    ls.filter((l) => l.level === 2).length,
  ];
  return {
    prod: p.length,
    cand: c.length,
    missing: [...new Set(p.filter((k) => !inC.has(k)))],
    extra: [...new Set(c.filter((k) => !inP.has(k)))],
    outOfOrder,
    levels: { prod: lv(prod), cand: lv(cand) },
  };
}

/** Panel size differences below this are rendering noise between two stacks. */
const BOX_TOLERANCE_PX = 4;

/**
 * The verdict of one opening opened on both sides. Pure over what each side read: exported for the test.
 * Both sides opened: one that did not is `inconclusive` before it gets here.
 */
export function judgeOpening(
  prod: { view: RecordedOpenView; tree: ReturnType<typeof readRecordedTree> },
  cand: {
    box: RecordedOpenView["box"];
    links: OpenLink[];
    tree: ReturnType<typeof readRecordedTree>;
    facts: OpenFacts;
  },
): Pick<
  OpenComparison,
  "verdict" | "reason" | "differences" | "links" | "panel" | "geometry" | "facts"
> {
  const links = diffLinks(prod.view.links, cand.links);
  const differences: string[] = [];
  if (links.missing.length)
    differences.push(
      `${links.missing.length} link(s) of production missing: ${links.missing.slice(0, 5).join("; ")}`,
    );
  if (links.extra.length)
    differences.push(
      `${links.extra.length} link(s) production does not have: ${links.extra.slice(0, 5).join("; ")}`,
    );
  if (links.outOfOrder)
    differences.push(
      `links in another order from #${links.outOfOrder.at + 1}: production "${links.outOfOrder.prod}", candidate "${links.outOfOrder.cand}"`,
    );
  if (links.levels.prod[1] > 0 && links.levels.cand[1] === 0)
    differences.push(
      `production has a second level (${links.levels.prod[1]} link(s)); the candidate opens none`,
    );
  const dw = cand.box.width - prod.view.box.width;
  const dh = cand.box.height - prod.view.box.height;
  if (Math.abs(dw) > BOX_TOLERANCE_PX || Math.abs(dh) > BOX_TOLERANCE_PX)
    differences.push(
      `panel ${Math.round(prod.view.box.width)}×${Math.round(prod.view.box.height)} in production, ${Math.round(cand.box.width)}×${Math.round(cand.box.height)} on the candidate`,
    );
  let geometry: OpenComparison["geometry"];
  let diff: BoxTreeDiff | null = null;
  if (prod.tree?.length && cand.tree?.length) {
    diff = diffBoxTrees(prod.tree, cand.tree, { tolerancePx: 2, maxDeltas: 20 });
    geometry = {
      matched: diff.matched,
      deltas: diff.deltas.length,
      onlyInProd: diff.onlyInProd.length,
      onlyInCand: diff.onlyInCand.length,
      top: diff.deltas.slice(0, 5).map((d) => `${d.key} ${d.prop}: ${d.prod} → ${d.cand}`),
    };
  }
  const facts = { prod: prod.view.facts, cand: cand.facts };
  const panel: OpenComparison["panel"] = {
    prod: [Math.round(prod.view.box.width), Math.round(prod.view.box.height)],
    cand: [Math.round(cand.box.width), Math.round(cand.box.height)],
  };
  const fact = (k: keyof OpenFacts, what: string) => {
    const a = facts.prod[k];
    const b = facts.cand[k];
    if (a !== null && b !== null && a !== b)
      differences.push(
        `${what}: ${a ? "yes" : "no"} in production, ${b ? "yes" : "no"} on the candidate`,
      );
  };
  fact("escapeCloses", "Escape closes it");
  fact("outsideCloses", "a click outside closes it");
  fact("focusInside", "focus moves into it");
  fact("focusOpens", "the keyboard opens it");
  // Nothing on either side to hold against the other: not a pass.
  if (!links.prod && !links.cand && !geometry)
    return {
      verdict: "inconclusive",
      reason: "nothing compared: neither side's panel has a link or a box tree",
      differences,
      links,
      panel,
      facts,
    };
  const geometryDiffers = diff !== null && !isGeometryClean(diff);
  if (geometryDiffers && geometry)
    differences.push(
      `box tree: ${geometry.deltas} property difference(s), ${geometry.onlyInProd} element(s) only in production, ${geometry.onlyInCand} only on the candidate`,
    );
  return {
    verdict: differences.length ? "differs" : "same",
    differences,
    links,
    panel,
    ...(geometry ? { geometry } : {}),
    facts,
  };
}

/** The candidate's trigger for a recorded opening: the same kind and name, else the one of its kind. */
export function pairTrigger(s: RecordedOpening, found: FoundTrigger[]): FoundTrigger | null {
  const same = found.filter((f) => f.kind === s.kind && f.action === s.action);
  const byName = same.find((f) => norm(f.raw.label) === norm(s.label) && norm(s.label) !== "");
  if (byName) return byName;
  const anyAction = found.filter((f) => f.kind === s.kind);
  const named = anyAction.find((f) => norm(f.raw.label) === norm(s.label) && norm(s.label) !== "");
  if (named) return named;
  // One of its kind on each side is the same opening whatever it is called ("Abrir menu" / "Menu").
  return anyAction.length === 1 ? (anyAction[0] as FoundTrigger) : null;
}

export interface CompareOptions {
  recordingDir: string;
  cand: string;
  /** Opening ids to compare; absent = all. */
  ids?: string[];
  viewports?: Viewport[];
  /** Where the candidate's open pictures go. */
  shotDir?: string;
}

/** Open each recorded opening on the candidate and compare. */
export async function compareOpenStates(o: CompareOptions): Promise<OpenCompareReport> {
  const record: OpenStatesRecord | null = readOpenStates(o.recordingDir);
  const report: OpenCompareReport = {
    version: 1,
    comparedAt: new Date().toISOString(),
    cand: o.cand,
    recordedAt: record?.recordedAt ?? null,
    results: [],
    counts: { same: 0, differs: 0, inconclusive: 0 },
  };
  if (!record) {
    report.nothing = "production's open states are not recorded (parity open-states record)";
    return report;
  }
  const states = record.states.filter((s) => !o.ids || o.ids.includes(s.id));
  if (!states.length) {
    report.nothing = o.ids
      ? `no recorded opening is ${o.ids.join(", ")}`
      : "the recording holds no opening";
    return report;
  }
  const vps = (o.viewports ?? record.viewports).filter((v) => record.viewports.includes(v));
  if (o.shotDir) mkdirSync(o.shotDir, { recursive: true });
  // As the pages of the recording were captured.
  const { capture } = captureRules(undefined, recordingRules(o.recordingDir), [o.cand]);
  const browser = await launchBrowser({ headless: true, capture });
  try {
    for (const vp of vps) {
      const mine = states.filter((s) => s.views[vp]);
      if (!mine.length) continue;
      const ctx = await newContext(browser, { viewport: vp });
      const page = await ctx.newPage();
      ctx.on("page", (p) => {
        if (p !== page) void p.close().catch(() => undefined);
      });
      try {
        for (const s of mine) {
          const v = s.views[vp];
          if (!v) continue;
          const base = { id: s.id, kind: s.kind, label: s.label, viewport: vp, page: v.page };
          if (v.status !== "open") {
            report.results.push({
              ...base,
              verdict: "inconclusive",
              side: "prod",
              reason: `it did not open in production's recording: ${v.why}`,
              differences: [],
            });
            continue;
          }
          const url = new URL(v.page, o.cand).href;
          const load = async () => {
            const res = await page
              .goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 })
              .catch(() => null);
            await page.waitForLoadState("networkidle", { timeout: 8_000 }).catch(() => undefined);
            await page.waitForTimeout(600);
            await acceptCookieBanner(page).catch(() => false);
            return Boolean(res && res.status() < 400);
          };
          if (!(await load())) {
            report.results.push({
              ...base,
              verdict: "inconclusive",
              side: "cand",
              reason: `the candidate's ${v.page} did not load`,
              differences: [],
            });
            continue;
          }
          const found = rankTriggers(await scanRawTriggers(page), 24).openers;
          const t = pairTrigger(s, found);
          if (!t) {
            report.results.push({
              ...base,
              verdict: "inconclusive",
              side: "cand",
              reason: `no ${s.kind} trigger like "${s.label}" is visible on the candidate at ${vp}`,
              differences: [],
            });
            continue;
          }
          const got = await openOne(
            page,
            url,
            { selector: t.raw.selector, action: t.action },
            {
              reload: async () => void (await load()),
              ...(o.shotDir ? { shotDir: o.shotDir, shotName: `${s.id}.${vp}` } : {}),
            },
          );
          if (got.status !== "open") {
            report.results.push({
              ...base,
              verdict: "inconclusive",
              side: "cand",
              reason:
                got.status === "navigates"
                  ? `on the candidate "${t.raw.label}" leaves the page (to ${got.to}) instead of opening`
                  : `it does not open on the candidate ("${t.raw.label}": ${got.why})`,
              differences: [],
              candTrigger: t.raw.label,
            });
            continue;
          }
          const judged = judgeOpening(
            { view: v, tree: readRecordedTree(o.recordingDir, v) },
            { box: got.box, links: got.links, tree: got.boxTree, facts: got.facts },
          );
          report.results.push({
            ...base,
            ...judged,
            candTrigger: t.raw.label,
            ...(got.shot ? { candShot: got.shot } : {}),
          });
        }
      } finally {
        await ctx.close().catch(() => undefined);
      }
    }
  } finally {
    await browser.close().catch(() => undefined);
  }
  for (const r of report.results) report.counts[r.verdict]++;
  if (!report.results.length) report.nothing = `no recorded opening exists at ${vps.join(", ")}`;
  return report;
}

/** 1 = an opening differs; 2 = nothing compared, or one could not be judged; 0 = every one the same. */
export function compareExit(r: OpenCompareReport): 0 | 1 | 2 {
  if (r.counts.differs) return 1;
  if (!r.results.length || r.counts.inconclusive) return 2;
  return 0;
}

export const OPEN_COMPARE_FILE = "open-states-compare.json";

/** The newest comparison, for the hub: `<.parity>/open-states-compare.json`, merged by opening and viewport. */
export function saveComparison(dir: string, r: OpenCompareReport): string {
  const file = join(resolve(dir), OPEN_COMPARE_FILE);
  let prev: OpenCompareReport | null = null;
  try {
    prev = JSON.parse(readFileSync(file, "utf8")) as OpenCompareReport;
  } catch {}
  const key = (x: OpenComparison) => `${x.id}::${x.viewport}`;
  const fresh = new Set(r.results.map(key));
  const results = [...(prev?.results ?? []).filter((x) => !fresh.has(key(x))), ...r.results];
  const counts = { same: 0, differs: 0, inconclusive: 0 };
  for (const x of results) counts[x.verdict]++;
  writeFileSync(file, `${JSON.stringify({ ...r, results, counts }, null, 2)}\n`, "utf8");
  return file;
}

/** The comparison on disk, or null (nothing compared yet). */
export function readComparison(dir: string): OpenCompareReport | null {
  try {
    return JSON.parse(readFileSync(join(dir, OPEN_COMPARE_FILE), "utf8")) as OpenCompareReport;
  } catch {
    return null;
  }
}
