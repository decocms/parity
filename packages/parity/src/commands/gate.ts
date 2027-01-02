import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import chalk from "chalk";
import * as cheerio from "cheerio";
import { z } from "zod";
import { isBlocked } from "../checks/click-blocker-parity.ts";
import { inViewport, isDeferred } from "../checks/first-viewport-ssr.ts";
import { registrableDomain } from "../checks/lib/staging.ts";
import { TOLERANCES } from "../checks/tolerances.ts";
import { diffConsole, parseSectionCrash } from "../diff/console.ts";
import { readPngSize } from "../diff/noise-mask.ts";
import { type ServerDoc, type Token, contentOf, readServerHtml } from "../diff/server-html.ts";
import { VIEWPORT_PRESETS, launchBrowser, newContext } from "../engine/browser.ts";
import {
  type CandProbe,
  judgeRecheck,
  markDegradedCaptures,
  recheckCand,
  watchesCandHealth,
} from "../engine/cand-health.ts";
import { isColdCandidate, planCandPrime, primeCandUrls } from "../engine/cand-prime.ts";
import { INTERACTIVE_SELECTOR } from "../engine/click-probe.ts";
import { capturePage } from "../engine/collect.ts";
import { type RecordedCaptureRules, captureRules } from "../engine/capture-options.ts";
import { loadGolden } from "../engine/golden.ts";
import { recordingRules } from "../storage/capture-store.ts";
import { emitEvent } from "../events.ts";
import { loadParityIgnore } from "../ignore/parser.ts";
import { emitMeasure } from "../measure-event.ts";
import { compareOpenStates } from "../migrate/open-states-compare.ts";
import {
  judgeOpenGate,
  openingsOfPages,
  readOpenBaseline,
  writeOpenBaseline,
} from "../migrate/open-states-gate.ts";
import type { ConsoleEntry, PageCapture, Viewport } from "../types/schema.ts";
import { Viewport as ViewportSchema } from "../types/schema.ts";
import { isLocalhost } from "../util/localhost.ts";
import { parsePageList } from "../util/pages.ts";
import { GATE_TOLERANCES as T } from "./gate-tolerances.ts";
import { resolveExplicitPages } from "./run.ts";
import { bound, clip, fullLine, writeFull } from "./short-output.ts";

/**
 * `parity gate` — "did this change break a page that was fine at the last accepted state?"
 *
 * A regression gate against a BASELINE OF THE CANDIDATE ITSELF, not a parity verdict against prod
 * (that stays `parity run`). It exists because a fixer can edit for 40 minutes, then a full run
 * (5-8 min) shows the round broke a listing at one viewport, made a page 500 px shorter, left a
 * drawer unclickable: each one a whole extra round to undo. Nothing cheap said "you just broke a
 * page that was fine" before the commit.
 *
 * Every decision here is a pure function of recorded numbers (`observe`, `judgeGate`) so it is
 * tested without a browser; `captureGate` is the only part that touches one, and it reuses
 * `capturePage` (with `lean: true`) and the priming/health code of `parity run` rather than
 * owning a second capture path.
 *
 * What it is NOT: it judges a page as it LOADS. A drawer that opens but ignores clicks, a cart
 * that does not add, a menu that does not expand, anything behind an interaction, is invisible to
 * it. That is `parity run`'s flows and `parity states`.
 *
 * Exit: 0 no regression AND at least one page compared against a baseline; 1 a regression; 2 could
 * not judge. An empty result is never a pass: no baseline, no pages, a cold or degraded candidate
 * and "every page was inconclusive" all exit 2.
 */

// ---- model --------------------------------------------------------------------------------------

export type GateVerdict = "regressed" | "improved" | "unchanged" | "new" | "inconclusive";

/** The classes that block. `generic` console errors, 404s, CSP and failed requests are noise at this speed. */
export type GateErrorClass = "section-crash" | "hydration" | "uncaught";

export interface GateError {
  cls: GateErrorClass;
  /** Stable identity: survives a changed line number or id in the message. */
  key: string;
  text: string;
  /** An uncaught error's script, no line and no build hash. Absent: the entry named none, or an older baseline. */
  script?: string;
}

export interface SectionContent {
  name: string;
  items: string[];
}

/** What one page x viewport looked like. Also the baseline file's per-key record. */
export interface GateEntry {
  status: number | null;
  htmlBytes: number | null;
  /** Texts and link targets of the server HTML, by section (`contentBySection`). Null = not read, or an older baseline. */
  content: SectionContent[] | null;
  errors: GateError[];
  pageHeight: number | null;
  interactive: number | null;
  /** Rendered interactive elements in the first viewport (the hidden-header case). Null = not measured. */
  viewportInteractive: number | null;
  /** First-viewport sections that came in the server HTML / that were deferred. Null = no probe. */
  ssrSections: string[] | null;
  deferredSections: string[] | null;
  /** Share (0-1) of click-probe points an overlay blocks. Null = no probe. */
  blockedShare: number | null;
  /**
   * Script bytes the page's own load requested (sum of `content-length`, else the body size, so a
   * browser-cache hit does not read as a lighter page). Null = not captured, or a script whose
   * size was unknown (an undercount is worse than none).
   */
  jsBytes: number | null;
  /**
   * The candidate was a local dev server when this was recorded (unbundled, unminified JS: its
   * weight says nothing about the build). Null = recorded before weight was tracked.
   */
  weightDev: boolean | null;
  /**
   * How the autoscroll ended (`PageCapture.scrollGrowth`), with the height read at the moment it
   * stopped. Null = not measured (older baseline, no scroll): read as "not known to append".
   */
  scroll: GateScroll | null;
}

interface GateScroll {
  grew: boolean;
  stoppedBy: "end" | "cap" | "depth" | "budget";
  /** Document height when the scroll stopped, before any in-flight batch landed. */
  stopHeight: number;
  /** Interactive elements at that moment. Null = not recorded (then the count is not comparable). */
  stopInteractive: number | null;
  /**
   * Viewport heights the scroll was limited to. Null = walked to the end of the page (a baseline
   * recorded before the depth limit existed): that height is not the one measured now.
   */
  depth: number | null;
}

export interface GateObservation {
  /** `<path>::<viewport>`, the `Issue.page` convention. */
  key: string;
  path: string;
  viewport: Viewport;
  /** Null when `unjudged` is set. */
  entry: GateEntry | null;
  /** Why this cell cannot be judged: the candidate was cold, degraded, never answered. */
  unjudged?: string;
  ms?: number;
}

export const gateKey = (path: string, viewport: Viewport): string => `${path}::${viewport}`;

const is2xx = (s: number | null): boolean => s !== null && s >= 200 && s < 300;

// ---- baseline file ------------------------------------------------------------------------------

const FORMAT_VERSION = 1;
export const BASELINE_FILE = "gate-baseline.json";

// Every field defaults: an older or hand-trimmed file loses signals (they are then not judged), it
// does not fail to load, and it never reads a missing field as a value.
const EntrySchema = z.object({
  status: z.number().nullable().default(null),
  htmlBytes: z.number().nullable().default(null),
  content: z
    .array(z.object({ name: z.string(), items: z.array(z.string()) }))
    .nullable()
    .default(null)
    .catch(null),
  errors: z
    .array(
      z.object({
        cls: z.enum(["section-crash", "hydration", "uncaught"]),
        key: z.string(),
        text: z.string().default(""),
        script: z.string().optional(),
      }),
    )
    .default([]),
  pageHeight: z.number().nullable().default(null),
  interactive: z.number().nullable().default(null),
  viewportInteractive: z.number().nullable().default(null),
  ssrSections: z.array(z.string()).nullable().default(null),
  deferredSections: z.array(z.string()).nullable().default(null),
  blockedShare: z.number().nullable().default(null),
  jsBytes: z.number().nullable().default(null),
  weightDev: z.boolean().nullable().default(null),
  scroll: z
    .object({
      grew: z.boolean(),
      stoppedBy: z.enum(["end", "cap", "depth", "budget"]),
      stopHeight: z.number(),
      stopInteractive: z.number().nullable().default(null),
      depth: z.number().nullable().default(null),
    })
    .nullable()
    .default(null),
});

const BaselineSchema = z.object({
  formatVersion: z.number().default(FORMAT_VERSION),
  recordedAt: z.string().optional(),
  cand: z.string().optional(),
  entries: z.record(z.string(), EntrySchema).default({}),
});
export type GateBaseline = z.infer<typeof BaselineSchema>;

export type BaselineRead = { baseline: GateBaseline } | { missing: true } | { error: string };

export function readBaseline(dir: string): BaselineRead {
  const file = join(dir, BASELINE_FILE);
  if (!existsSync(file)) return { missing: true };
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as { formatVersion?: unknown };
    if (typeof raw.formatVersion === "number" && raw.formatVersion > FORMAT_VERSION) {
      return {
        error: `${file}: formatVersion ${raw.formatVersion} is newer than this parity reads (${FORMAT_VERSION})`,
      };
    }
    return { baseline: BaselineSchema.parse(raw) };
  } catch (err) {
    // Not "missing": a baseline that exists and cannot be read must not quietly become "no baseline".
    return { error: `${file}: ${(err as Error).message}` };
  }
}

/** Merge `entries` into the baseline at `dir` (keys not re-measured are kept). Atomic: temp file + rename. */
export function writeBaseline(
  dir: string,
  cand: string,
  entries: Record<string, GateEntry>,
  prior: GateBaseline | null,
): string {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, BASELINE_FILE);
  const next: GateBaseline = {
    formatVersion: FORMAT_VERSION,
    recordedAt: new Date().toISOString(),
    cand,
    entries: { ...(prior?.entries ?? {}), ...entries },
  };
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  renameSync(tmp, file);
  return file;
}

// ---- observation (capture -> entry) -------------------------------------------------------------

/** Lines `capturePage` writes when parity itself gave up: our measurement failing, not the site. */
const MEASUREMENT_FAILURE = /^\[(capture-timeout|browser-disconnected|navigation-error)\]/;

/** First absolute URL in a console entry's own location (a frame or the failing resource). */
function urlOf(e: ConsoleEntry): string | null {
  const m = /https?:\/\/[^\s)]+/.exec(e.location ?? "");
  return m ? m[0] : null;
}

/**
 * A third-party script's error is not the candidate's. Judged by the entry's own URL against the
 * page's registrable domain; an entry naming no URL is kept (first-party until shown otherwise).
 */
function isThirdParty(e: ConsoleEntry, pageUrl: string): boolean {
  const u = urlOf(e);
  if (!u) return false;
  try {
    return registrableDomain(new URL(u).hostname) !== registrableDomain(new URL(pageUrl).hostname);
  } catch {
    return false;
  }
}

/**
 * The script an entry points at, comparable across builds: `/assets/cart-Bx3kQ9_z.js:1:20` -> `/assets/cart.js`.
 * A hash is 8 characters (Vite) or 16 to 32 hexadecimal ones (Next.js), and has a digit, a capital or `_`:
 * the last word of `shop-products.js` is a name. A chunk named only by its hash has no name to compare.
 */
function scriptOf(e: ConsoleEntry): string | undefined {
  const path = /^https?:\/\/[^/]+(\/[^?#:]*)/.exec(urlOf(e) ?? "")?.[1];
  return path?.replace(/[-.](?=[\w-]*[A-Z\d_])(?:[\w-]{8}|[0-9a-f]{16,32})(?=\.m?js$)/, "");
}

/** The blocking errors of a capture, by stable key. Pure. */
export function gateErrors(
  entries: ConsoleEntry[],
  pageUrl: string,
  ignorePatterns: string[] = [],
): GateError[] {
  const own = entries.filter((e) => !MEASUREMENT_FAILURE.test(e.text) && !isThirdParty(e, pageUrl));
  const out = new Map<string, GateError>();
  // Read one script at a time: `diffConsole` keeps the first of each message, and "x is not a function" thrown
  // by two scripts is two defects, of which the baseline may have only one.
  const byScript = new Map<string | undefined, ConsoleEntry[]>();
  for (const e of own) {
    const s = scriptOf(e);
    byScript.set(s, [...(byScript.get(s) ?? []), e]);
  }
  const found = [...byScript.values()].flatMap(
    (es) => diffConsole(es, [], { ignorePatterns, errorsOnly: true }).prodErrors,
  );
  for (const c of found) {
    let cls: GateErrorClass | null = null;
    if (c.cls === "section-crash" || c.cls === "hydration") cls = c.cls;
    // A `pageerror` is logged with its stack frame as `location` ("at fn (url:1:2)"); a console
    // message's location is a bare URL. That is the only thing telling an uncaught exception from
    // an app's own console.error, which is noise here.
    else if (
      c.cls === "generic" &&
      (/^at\s/.test(c.entry.location ?? "") || /^Uncaught\b/.test(c.entry.text))
    )
      cls = "uncaught";
    if (!cls) continue;
    // A section is named by the section: a different message from the same crashing section is
    // the same defect, and the message carries line numbers that move with every edit.
    const section = cls === "section-crash" ? parseSectionCrash(c.entry.text).section : undefined;
    const key = `${cls}:${section ?? c.key.slice(0, 160)}`;
    const script = cls === "uncaught" ? scriptOf(c.entry) : undefined;
    const id = script ? `${script} ${key}` : key;
    if (!out.has(id))
      out.set(id, { cls, key, text: c.entry.text.slice(0, 200), ...(script ? { script } : {}) });
  }
  return [...out.values()];
}

function docBytes(cap: PageCapture): number | null {
  const docs = cap.network.filter((n) => n.resourceType === "document" && n.method === "GET");
  return (docs.find((n) => n.url === cap.url || n.url === cap.finalUrl) ?? docs[0])?.bytes ?? null;
}

/** Sum of the script bytes of a capture, or null when any script's size is unknown (or none ran). */
function scriptBytes(cap: PageCapture): number | null {
  const scripts = cap.network.filter((n) => n.resourceType === "script");
  if (scripts.length === 0 || scripts.some((n) => n.bytes === null)) return null;
  return scripts.reduce((sum, n) => sum + (n.bytes ?? 0), 0);
}

/**
 * What a reader finds in a stretch of server HTML, digits out (prices, counts). A link is its path and query: the
 * candidate points at its own host or at the one it will live on, and either is the same link.
 */
const textsAndLinks = (tokens: Token[]): string[] => [
  ...new Set(
    [...contentOf(tokens).keys()].map((x) => x.replace(/^\/\/[^/]+(?=\/)/, "").slice(0, 200)),
  ),
];

/** Every section of a document with what it holds, and last what is in none: content that leaves a section is still on the page. */
function contentBySection(doc: ServerDoc): SectionContent[] {
  const inSection = (i: number) => doc.sections.some((s) => i >= s.from && i < s.to);
  return [
    ...doc.sections.map((s) => ({
      name: s.name,
      items: textsAndLinks(doc.tokens.slice(s.from, s.to)),
    })),
    { name: "", items: textsAndLinks(doc.tokens.filter((_, i) => !inSection(i))) },
  ];
}

export interface ObserveContext {
  candUrl: string;
  /** Set when the whole candidate was cold: nothing it answered can be judged. */
  cold?: string;
  /** This URL's priming load never answered. */
  primeFailed?: boolean;
  /** The priming load of this URL answered: the server was demonstrably up when the gate started. */
  primedOk?: boolean;
  ignorePatterns?: string[];
}

/**
 * Capture -> entry, or a reason the cell cannot be judged. "Never answered" is a regression only
 * when the priming load of the same URL did answer and the server was not found degraded after:
 * without that, a page that did not load says nothing about the code.
 */
export function observe(
  path: string,
  viewport: Viewport,
  cap: PageCapture | undefined,
  ctx: ObserveContext,
): GateObservation {
  const base = { key: gateKey(path, viewport), path, viewport };
  const no = (unjudged: string): GateObservation => ({ ...base, entry: null, unjudged });
  if (ctx.cold) return no(ctx.cold);
  if (ctx.primeFailed) return no("the priming load never answered: the candidate is cold or down");
  if (!cap) return no("not captured");
  if (cap.candDegraded) return no(`candidate degraded: ${cap.candDegraded}`);
  if (cap.status === 0 && !ctx.primedOk) {
    return no(
      "never answered, and nothing shows the server was up (a remote candidate is not primed)",
    );
  }
  const fv = cap.firstViewport;
  const view = fv && fv.serverChars > 0 ? fv.sections.filter(inViewport) : null;
  const names = (ss: typeof view) => (ss ? [...new Set(ss.map((s) => s.name))] : null);
  const pts = cap.clickProbe?.points ?? [];
  const url = cap.finalUrl || cap.url;
  return {
    ...base,
    ms: cap.durationMs,
    entry: {
      status: cap.status,
      htmlBytes: docBytes(cap),
      content: cap.serverHtml
        ? contentBySection(readServerHtml(cap.serverHtml, url, [new URL(url).host]))
        : null,
      errors: gateErrors(cap.console, url, ctx.ignorePatterns),
      pageHeight: cap.gateProbe?.pageHeight ?? null,
      interactive: cap.gateProbe?.interactive ?? null,
      viewportInteractive: cap.gateProbe?.viewportInteractive ?? null,
      ssrSections: names(view?.filter((s) => !isDeferred(s)) ?? null),
      deferredSections: names(view?.filter(isDeferred) ?? null),
      blockedShare: pts.length > 0 ? pts.filter(isBlocked).length / pts.length : null,
      jsBytes: scriptBytes(cap),
      weightDev: isLocalhost(ctx.candUrl),
      scroll: cap.scrollGrowth
        ? {
            grew: cap.scrollGrowth.grew,
            stoppedBy: cap.scrollGrowth.stoppedBy,
            stopHeight: cap.scrollGrowth.finalHeight,
            stopInteractive: cap.scrollGrowth.interactiveAtStop ?? null,
            depth: cap.scrollGrowth.depthViewports ?? null,
          }
        : null,
    },
  };
}

// ---- verdict ------------------------------------------------------------------------------------

export interface GateCell {
  key: string;
  page: string;
  viewport: Viewport;
  verdict: GateVerdict;
  /** The single most important reason. */
  reason: string;
  /** Every reason found, most important first. */
  reasons: string[];
  /** Whether a baseline entry existed for this key. */
  baselined: boolean;
  /** The rules that actually had both sides to compare: a cell judged on `status` alone says so. */
  judgedOn: string[];
  ms?: number;
}

export interface GateCounts {
  /** Judged against a baseline entry: unchanged + improved + regressed-with-baseline. */
  compared: number;
  unchanged: number;
  improved: number;
  /** All regressed cells, including a new page that fails an absolute signal. */
  regressed: number;
  new: number;
  inconclusive: number;
}

export interface GateReport {
  cells: GateCell[];
  counts: GateCounts;
  summary: string;
  exit: 0 | 1 | 2;
}

export interface GateJudgeInput {
  observations: GateObservation[];
  /** Null = there is no baseline file at all. */
  baseline: GateBaseline | null;
  /** Prod's page height in CSS px per `<path>::<viewport>`, from `--golden`. */
  goldenHeights?: Record<string, number>;
  /** Prod's interactive elements over its whole page, same keys, from `--golden`. */
  goldenInteractive?: Record<string, number>;
  /** Bytes of prod's server HTML, same keys, from `--golden`. */
  goldenHtml?: Record<string, number>;
  /** Texts and links of each section of prod's server HTML, same keys, from `--golden`. */
  goldenContent?: Record<string, string[][]>;
}

const R = TOLERANCES.clickProbe.blockedShareMin.value;

/**
 * Which candidate section each baseline section became. Not the n-th of its name: a home page repeats a type (three
 * `ProductShelf`), so when the first one's wrapper stops being server-rendered the n-th pairing measures its loss
 * against the next shelf, whose rotated products then read as "other content" and hide it. A pair is the same name
 * with the most items in common, the most overlapping pairs first; position only breaks a tie. What overlaps nothing
 * is paired by place only while no section came or went: a new campaign renames, and replaces, the section it is in.
 */
function pairSections(was: SectionContent[], now: SectionContent[]): (number | undefined)[] {
  const sets = now.map((s) => new Set(s.items));
  const pairs: { i: number; j: number; common: number }[] = [];
  was.forEach((a, i) => {
    now.forEach((b, j) => {
      if (a.name !== b.name) return;
      const common = a.items.filter((x) => sets[j]?.has(x)).length;
      if (common) pairs.push({ i, j, common });
    });
  });
  pairs.sort(
    (p, q) => q.common - p.common || Math.abs(p.i - p.j) - Math.abs(q.i - q.j) || p.i - q.i,
  );
  const out: (number | undefined)[] = was.map(() => undefined);
  const taken = new Set<number>();
  for (const { i, j } of pairs) {
    if (out[i] !== undefined || taken.has(j)) continue;
    out[i] = j;
    taken.add(j);
  }
  if (was.length === now.length)
    out.forEach((j, i) => {
      if (j === undefined && !taken.has(i)) out[i] = i;
    });
  return out;
}

/**
 * Did the server stop sending something prod's server sends? Section by section of the baseline, whose stack marks its
 * sections as the candidate does and prod's may not. What the candidate never had is not this change's doing, and what
 * prod defers is in no section of prod's here.
 * A string = why nothing can be said: too little of prod's content was in the baseline, or a section changed it for as
 * much new content (other products, another campaign).
 */
function contentLost(
  prod: string[][],
  was: SectionContent[],
  now: SectionContent[],
): string[] | string {
  const holders = (sections: string[][]) => {
    const n = new Map<string, number>();
    for (const s of sections) for (const x of new Set(s)) n.set(x, (n.get(x) ?? 0) + 1);
    return (x: string) => n.get(x) ?? 0;
  };
  const [inProd, inWas, inNow] = [
    holders(prod),
    holders(was.map((s) => s.items)),
    holders(now.map((s) => s.items)),
  ];
  const pair = pairSections(was, now);
  const lost: string[] = [];
  let replaced = "";
  was.forEach((section, i) => {
    const j = pair[i];
    const same = j === undefined ? undefined : now[j];
    const own = section.items.filter(inProd);
    const gone = own.filter(
      (x) =>
        !inNow(x) ||
        // Also in the menu, and still there: lost here all the same, if prod sends it in as many places. In fewer, the
        // place it left can be one prod defers.
        (inNow(x) < inWas(x) && inProd(x) >= inWas(x) && !same?.items.includes(x)),
    );
    if (own.length < T.contentMin.value || gone.length / own.length <= T.contentLostShare.value)
      return;
    const came = same?.items.filter((x) => !inWas(x)).length ?? 0;
    if (came >= gone.length) replaced = section.name || "the page";
    else lost.push(...gone);
  });
  if (lost.length) return [...new Set(lost)];
  if (replaced) return `${replaced} holds other content now`;
  const all = new Set(prod.flat());
  const covered = [...all].filter(inWas).length;
  return !covered || covered / all.size < T.contentCoverage.value
    ? "the baseline holds too little of prod's"
    : [];
}

/** Judge one entry against its baseline entry. Pure. Reasons come out most important first. */
function judgeEntry(
  cur: GateEntry,
  b: GateEntry,
  prodHeight: number | undefined,
  prodInteractive: number | undefined,
  prodHtml: number | undefined,
  prodContent: string[][] | undefined,
  siteUncaught: Map<string, string>,
): {
  bad: string[];
  good: string[];
  judgedOn: string[];
  skipped: string[];
  unknown: string[];
  note?: string;
} {
  const unknown: string[] = [];
  const bad: string[] = [];
  const good: string[] = [];
  const on: string[] = [];
  const skipped: string[] = [];
  // A page that appends content as it is scrolled has no height or element count of its own: both
  // are the number of batches the capture let land. They are comparable only when both captures
  // were stopped by the same cap, and then the height is the one read at the stop. Anything else
  // (one side stopped by `end` or `budget`, an older baseline that never recorded how it ended)
  // is two different pages, so these two rules say nothing: not `regressed`, and not a pass either.
  const unbounded = b.scroll?.grew === true || cur.scroll?.grew === true;
  // Height and element count are read over a fixed scroll depth. A baseline recorded at another
  // depth (or before the depth existed, when the walk went to the end of the page) is a different
  // measurement of the same page: the gap between them is not a change the code made.
  const sameDepth = (b.scroll?.depth ?? null) === (cur.scroll?.depth ?? null);
  const samePoint =
    b.scroll?.grew === true &&
    cur.scroll?.grew === true &&
    b.scroll.stoppedBy === "cap" &&
    cur.scroll.stoppedBy === "cap";
  // Both read at the moment the scroll stopped, so an in-flight batch landing after it (which the
  // post-scroll `gateProbe` sees) cannot move them.
  const heightOf = (e: GateEntry): number | null =>
    unbounded && e.scroll ? e.scroll.stopHeight : e.pageHeight;
  const interactiveOf = (e: GateEntry): number | null =>
    unbounded ? (e.scroll?.stopInteractive ?? null) : e.interactive;

  if (b.status !== null && cur.status !== null) {
    on.push("status");
    if (is2xx(b.status) && !is2xx(cur.status)) {
      bad.push(
        cur.status === 0
          ? `no answer where the baseline answered ${b.status}`
          : `status ${b.status} -> ${cur.status}`,
      );
    } else if (!is2xx(b.status) && is2xx(cur.status))
      good.push(`status ${b.status} -> ${cur.status}`);
  }

  on.push("errors");
  const had = new Set(b.errors.map((e) => e.key));
  const has = new Set(cur.errors.map((e) => e.key));
  const notes: string[] = [];
  for (const e of cur.errors) {
    if (had.has(e.key)) continue;
    // The site threw this very exception before the change, on another page: a race in shared code (a cart that is
    // not ready) lands on a page in one capture and on another in the next. Said, and not held against the change.
    // The same exception is the same message from the same script: "x is not a function" alone is any defect.
    const at = e.script && siteUncaught.get(`${e.script} ${e.key}`);
    if (at) notes.push(`${e.key} is not new: the baseline has it on ${at}`);
    else bad.push(`new ${e.cls}: ${e.key.slice(e.cls.length + 1) || e.text}`);
  }
  for (const e of b.errors) if (!has.has(e.key)) good.push(`${e.cls} gone: ${e.key}`);

  const content = !prodContent
    ? null
    : !b.content
      ? "the baseline has none"
      : !cur.content
        ? "it was not read on this run"
        : contentLost(prodContent, b.content, cur.content);
  const lost = Array.isArray(content) ? content : null;
  // Said beside whatever the verdict is, and no verdict of its own: an older baseline would block every run.
  if (typeof content === "string") notes.push(`server content not compared: ${content}`);
  const note = notes.join("; ") || undefined;
  if (lost) on.push("server-content");
  if (lost?.length)
    bad.push(
      `server HTML no longer sends ${lost.length} texts and links prod's sends: ${lost
        .slice(0, 5)
        .map((x) => JSON.stringify(x.slice(0, 60)))
        .join(", ")}`,
    );

  if (b.htmlBytes && cur.htmlBytes !== null) {
    on.push("html-size");
    const share = T.htmlCollapseRatio.value;
    if (cur.htmlBytes < b.htmlBytes * share) {
      const text = `server HTML ${kb(b.htmlBytes)} -> ${kb(cur.htmlBytes)}`;
      // A page that server-renders what prod defers halves its document when it is fixed. With prod's content still
      // there, smaller is better, prod's own size included. With no such reading, prod's size says so only while the
      // page came closer to it and did not collapse against it too: that is still a loader that throws.
      const toward =
        prodHtml !== undefined &&
        cur.htmlBytes >= prodHtml * share &&
        Math.abs(cur.htmlBytes - prodHtml) < Math.abs(b.htmlBytes - prodHtml);
      if (lost && !lost.length) good.push(`${text}, with the content prod sends`);
      else if (toward) good.push(`${text}, toward prod's ${kb(prodHtml)}`);
      else bad.push(prodHtml === undefined ? text : `${text}, prod has ${kb(prodHtml)}`);
    }
  }

  // Page weight. Not judged (silently, `judgedOn` omits it) when either side is a dev server or the
  // baseline predates weight: neither is a measurement of the build. Judged on a remote candidate,
  // where a side that did not capture it is "unknown", never "unchanged".
  if (b.weightDev === false && cur.weightDev === false) {
    on.push("weight");
    for (const [name, was, now] of [
      ["JS", b.jsBytes, cur.jsBytes],
      ["server HTML", b.htmlBytes, cur.htmlBytes],
    ] as const) {
      if (was == null || now == null) {
        unknown.push(
          `${name} weight was not captured on ${was == null ? "the baseline" : "this run"}`,
        );
        continue;
      }
      const grew = now - was;
      const text = `${name} ${kb(was)} -> ${kb(now)} (${grew > 0 ? "+" : "-"}${kb(Math.abs(grew))})`;
      const big =
        Math.abs(grew) >= T.weightMinBytes.value && Math.abs(grew) / was >= T.weightRel.value;
      if (big && grew > 0) bad.push(text);
      else if (big) good.push(text);
    }
  }

  if (b.blockedShare !== null && cur.blockedShare !== null) {
    on.push("click-blockers");
    if (b.blockedShare < R && cur.blockedShare >= R) {
      bad.push(
        `an overlay now blocks ${Math.round(cur.blockedShare * 100)}% of the viewport's click points`,
      );
    }
  }

  if (b.ssrSections && cur.deferredSections) {
    on.push("first-viewport");
    const lost = b.ssrSections.filter((n) => cur.deferredSections?.includes(n));
    if (lost.length)
      bad.push(`first-viewport section ${lost.join(", ")} was server-rendered, now deferred`);
    const won = (b.deferredSections ?? []).filter((n) => cur.ssrSections?.includes(n));
    if (won.length) good.push(`first-viewport section ${won.join(", ")} now server-rendered`);
  }

  // Read at the top of the page after the scroll, so it is the same place on both sides whatever
  // the page appends below, and no scroll-stop comparability applies.
  if (b.viewportInteractive != null && cur.viewportInteractive != null) {
    on.push("first-viewport-controls");
    const drop = b.viewportInteractive - cur.viewportInteractive;
    if (
      drop >= T.viewportDropMin.value &&
      drop / b.viewportInteractive >= T.viewportDropRel.value
    ) {
      bad.push(
        `first viewport shows ${cur.viewportInteractive} links and buttons, was ${b.viewportInteractive}`,
      );
    }
  }

  const bi = interactiveOf(b);
  const ci = interactiveOf(cur);
  if (!sameDepth || (unbounded && (!samePoint || bi === null || ci === null))) {
    skipped.push("interactive");
  } else if (bi && ci !== null) {
    on.push("interactive");
    const dropped = (from: number) =>
      from - ci >= T.interactiveDropMin.value && (from - ci) / from >= T.interactiveDropRel.value;
    if (dropped(bi)) {
      const text = `interactive elements ${bi} -> ${ci}`;
      // A candidate that renders controls prod does not have (a second mobile menu, every slide of a carousel) loses
      // them when it is fixed. Only down to prod's own count: under it, something prod has is gone too. Prod's is
      // counted over its whole page, so on a longer page than the gate reads it only excuses less.
      const prod = unbounded ? undefined : prodInteractive;
      if (prod === undefined) bad.push(text);
      else if (dropped(prod)) bad.push(`${text}, below prod's ${prod}`);
      // Within the tolerance of prod's count, and further from it than the baseline was.
      else if (Math.abs(ci - prod) > Math.abs(bi - prod))
        bad.push(`${text}, away from prod's ${prod}`);
      else good.push(`${text}, toward prod's ${prod}`);
    }
  }

  const bh = heightOf(b);
  const ch = heightOf(cur);
  if (!sameDepth || (unbounded && !samePoint)) skipped.push("height");
  else if (bh && ch !== null) {
    on.push("height");
    const delta = ch - bh;
    if (Math.abs(delta) >= T.heightMinPx.value && Math.abs(delta) / bh > T.heightRel.value) {
      const text = `page height ${Math.round(bh)} -> ${Math.round(ch)} px (${delta > 0 ? "+" : ""}${Math.round(delta)})`;
      // With prod's height, direction matters: closing the gap is the migration working. Without
      // it a change either way is only "different from what was accepted", and says so.
      // Prod's golden height is a full-page screenshot's: not the bounded region measured here.
      const prod = unbounded ? undefined : prodHeight;
      if (prod === undefined) bad.push(text);
      else if (Math.abs(ch - prod) > Math.abs(bh - prod))
        bad.push(`${text}, away from prod's ${Math.round(prod)}`);
      else good.push(`${text}, toward prod's ${Math.round(prod)}`);
    }
  }
  return { bad, good, judgedOn: on, skipped, unknown, note };
}

const describeScroll = (s: GateScroll | null): string =>
  s
    ? `${s.depth ? `read over ${s.depth} viewport heights` : "read at the end of the page"}, ${s.grew ? `grew, stopped by ${s.stoppedBy}` : "did not grow"}`
    : "scroll not recorded";

const kb = (n: number): string => `${Math.round(n / 1024)} KB`;

export function judgeGate(input: GateJudgeInput): GateReport {
  const { baseline } = input;
  const siteUncaught = new Map(
    Object.entries(baseline?.entries ?? {}).flatMap(([at, e]) =>
      e.errors
        .filter((x) => x.cls === "uncaught" && x.script)
        .map((x) => [`${x.script} ${x.key}`, at] as const),
    ),
  );
  const cells: GateCell[] = input.observations.map((o) => {
    const cell = {
      key: o.key,
      page: o.path,
      viewport: o.viewport,
      ...(o.ms !== undefined ? { ms: o.ms } : {}),
    };
    if (!o.entry) {
      const reason = o.unjudged ?? "not judged";
      return {
        ...cell,
        verdict: "inconclusive",
        reason,
        reasons: [reason],
        baselined: false,
        judgedOn: [],
      };
    }
    const b = baseline?.entries[o.key];
    if (!b) {
      // No baseline entry: only what is wrong on its face can be said, and it is said as such.
      const bad: string[] = [];
      if (!is2xx(o.entry.status)) bad.push(`new page answers ${o.entry.status} (no baseline)`);
      for (const e of o.entry.errors.filter((x) => x.cls === "section-crash"))
        bad.push(`new page: section-crash ${e.key.slice("section-crash:".length)} (no baseline)`);
      return bad.length
        ? {
            ...cell,
            verdict: "regressed",
            reason: bad[0] as string,
            reasons: bad,
            baselined: false,
            judgedOn: ["status", "section-crash"],
          }
        : {
            ...cell,
            verdict: "new",
            reason: "no baseline entry for this page",
            reasons: ["no baseline entry for this page"],
            baselined: false,
            judgedOn: ["status", "section-crash"],
          };
    }
    const { bad, good, judgedOn, skipped, unknown, note } = judgeEntry(
      o.entry,
      b,
      input.goldenHeights?.[o.key],
      input.goldenInteractive?.[o.key],
      input.goldenHtml?.[o.key],
      input.goldenContent?.[o.key],
      siteUncaught,
    );
    const said = (reason: string) => (note ? `${reason} (${note})` : reason);
    const noted = (reasons: string[]) => (note ? [...reasons, note] : reasons);
    if (bad.length)
      return {
        ...cell,
        verdict: "regressed",
        reason: bad[0] as string,
        reasons: noted(bad),
        baselined: true,
        judgedOn,
      };
    if (good.length)
      return {
        ...cell,
        verdict: "improved",
        reason: said(good[0] as string),
        reasons: noted(good),
        baselined: true,
        judgedOn,
      };
    if (skipped.length || unknown.length) {
      const why =
        (b.scroll?.depth ?? null) !== (o.entry.scroll?.depth ?? null)
          ? "the baseline was measured over a different scroll depth"
          : "the page appends content on scroll and the two captures did not stop at the same point";
      const reason = [
        ...(skipped.length
          ? [
              `${skipped.join(" and ")} not judged: ${why} (baseline ${describeScroll(b.scroll)}, now ${describeScroll(o.entry.scroll)}); re-run, or re-record the baseline`,
            ]
          : []),
        ...unknown,
      ].join("; ");
      return {
        ...cell,
        verdict: "inconclusive",
        reason: said(reason),
        reasons: noted([reason]),
        baselined: true,
        judgedOn,
      };
    }
    return {
      ...cell,
      verdict: "unchanged",
      reason: said("same as baseline"),
      reasons: noted([]),
      baselined: true,
      judgedOn,
    };
  });

  const n = (v: GateVerdict) => cells.filter((c) => c.verdict === v).length;
  const counts: GateCounts = {
    compared: cells.filter((c) => c.baselined && c.verdict !== "inconclusive").length,
    unchanged: n("unchanged"),
    improved: n("improved"),
    regressed: n("regressed"),
    new: n("new"),
    inconclusive: n("inconclusive"),
  };
  const parts = [`${counts.compared} compared`, `${counts.unchanged} unchanged`];
  if (counts.improved) parts.push(`${counts.improved} improved`);
  parts.push(`${counts.regressed} regressed`);
  if (counts.new) parts.push(`${counts.new} new (no baseline)`);
  if (counts.inconclusive) parts.push(`${counts.inconclusive} inconclusive`);

  let exit: 0 | 1 | 2;
  let summary = parts.join(", ");
  if (counts.regressed > 0) exit = 1;
  else if (counts.compared === 0) {
    exit = 2;
    summary = `nothing compared: ${
      cells.length === 0
        ? "no pages"
        : baseline === null
          ? "no baseline"
          : counts.inconclusive === cells.length
            ? "every page was inconclusive"
            : "no page has a baseline entry"
    } (${parts.join(", ")})`;
  } else if (counts.inconclusive > 0) {
    exit = 2;
    summary += `: ${counts.inconclusive} page(s) could not be judged, treat them as unverified`;
  } else exit = 0;
  return { cells, counts, summary, exit };
}

/** Why `--update-baseline` must not write: a baseline made of unjudgeable pages records nothing. */
export function updateRefusal(observations: GateObservation[]): string[] {
  if (observations.length === 0) return ["no pages were observed"];
  return observations.filter((o) => !o.entry).map((o) => `${o.key}: ${o.unjudged ?? "not judged"}`);
}

// ---- golden -------------------------------------------------------------------------------------

const pathAndQuery = (url: string): string => {
  try {
    const u = new URL(url);
    return (u.pathname || "/") + u.search;
  } catch {
    return url;
  }
};

/**
 * Pages and prod heights out of a `--record` recording. Heights come from the full-page
 * screenshot's header, in CSS px, the unit `scrollHeight` is in: the visual pass pins the pixel ratio to 1, so the
 * viewport's own ratio is divided out only of an image wide enough to have been taken at it. A page whose screenshot is gone simply has no height. The interactive count is read
 * from prod's recorded DOM with the selector the gate counts by; a DOM with fewer than a drop can be measured from is no reading: any drop would be excused.
 * An answer that is not 2xx (a bot challenge, an error page) says nothing about what prod sends.
 * The server HTML's size is of the body as recorded, unzipped: against a candidate measured zipped it can only make the gate stricter.
 */
export function goldenPages(dir: string):
  | {
      pages: string[];
      heights: Record<string, number>;
      interactive: Record<string, number>;
      html: Record<string, number>;
      content: Record<string, string[][]>;
    }
  | { error: string } {
  const g = loadGolden(dir);
  if ("error" in g) return g;
  const { prodPages, candPages } = g.rec.ctx;
  const idOf = (p: PageCapture) => p.pairKey ?? pathAndQuery(p.url);
  const pages: string[] = [];
  const heights: Record<string, number> = {};
  const interactive: Record<string, number> = {};
  const html: Record<string, number> = {};
  const content: Record<string, string[][]> = {};
  for (const c of candPages.filter((p) => p.pass === "visual")) {
    const path = pathAndQuery(c.url);
    if (!pages.includes(path)) pages.push(path);
    const prod = prodPages.find(
      (p) => p.pass === "visual" && p.viewport === c.viewport && idOf(p) === idOf(c),
    );
    // Before the height too: a challenge or error page is short, and a collapse toward it is no improvement.
    if (!is2xx(prod?.status ?? null)) continue;
    const png = prod ? readPngSize(prod.screenshotPath) : null;
    if (png) {
      const { viewport, deviceScaleFactor: ratio = 1 } = VIEWPORT_PRESETS[c.viewport];
      const scaled = png.width >= (viewport?.width ?? 0) * ratio;
      heights[gateKey(path, c.viewport)] = png.height / (scaled ? ratio : 1);
    }
    const controls = prod?.html ? cheerio.load(prod.html)(INTERACTIVE_SELECTOR).length : 0;
    if (controls >= T.interactiveDropMin.value) interactive[gateKey(path, c.viewport)] = controls;
    if (prod?.serverHtml) {
      html[gateKey(path, c.viewport)] = Buffer.byteLength(prod.serverHtml);
      const url = prod.finalUrl || prod.url;
      const doc = readServerHtml(prod.serverHtml, url, [new URL(url).host]);
      content[gateKey(path, c.viewport)] = doc.sections.map((s) =>
        textsAndLinks(doc.tokens.slice(s.from, s.to)),
      );
    }
  }
  return { pages, heights, interactive, html, content };
}

// ---- capture ------------------------------------------------------------------------------------

export interface GateCaptureResult {
  observations: GateObservation[];
  primeMs: number;
  captureMs: number;
  /** Set when the run noticed the candidate degrading while it ran. */
  degraded: boolean;
}

/**
 * One browser, strictly sequential navigations: a local dev server degrades under concurrent and
 * aborted requests, and that is the harness failing, not the site. Prime first (the same
 * sequential first-load `parity run` does), skip every page whose prime never answered, capture
 * the rest lean, then re-request the primed URLs and withhold whatever carries evidence of a
 * server that went bad meanwhile (`markDegradedCaptures`).
 */
async function captureGate(
  cand: string,
  paths: string[],
  viewports: Viewport[],
  /** The rules of the `--golden` it is compared with. */
  rules?: RecordedCaptureRules,
): Promise<GateCaptureResult> {
  const browser = await launchBrowser({
    headless: true,
    capture: captureRules(undefined, rules, [cand]).capture,
  });
  const ignorePatterns = loadParityIgnore().ignoreConsolePatterns;
  const urlOf = (p: string) => new URL(p, cand).toString();
  try {
    const t0 = Date.now();
    const baselines = new Map<string, CandProbe>();
    const primeUrls = planCandPrime(cand, paths.map(urlOf), new Set());
    const primed = new Set<string>();
    const prime = await primeCandUrls(
      browser,
      primeUrls,
      primed,
      { viewport: viewports[0] as Viewport },
      baselines,
    );
    const primeFailed = new Set(prime.failed);
    const cold = isColdCandidate({ total: prime.attempted, failed: prime.failed.length })
      ? `the candidate is cold: ${prime.failed.length} of ${prime.attempted} priming loads never answered`
      : undefined;
    const primeMs = Date.now() - t0;

    const caps = new Map<string, PageCapture>();
    const t1 = Date.now();
    if (!cold) {
      for (const viewport of viewports) {
        const ctx = await newContext(browser, { viewport, cohortCookieValue: "control" });
        try {
          for (const path of paths) {
            const url = urlOf(path);
            if (primeFailed.has(url)) continue;
            const page = await ctx.newPage();
            try {
              const cap = await capturePage(page, {
                url,
                side: "cand",
                viewport,
                screenshotPath: "",
                settleMs: 800,
                timeoutMs: 20_000,
                skipScreenshot: true,
                noNetworkIdle: true,
                lean: true,
              });
              caps.set(gateKey(path, viewport), cap);
            } catch {
              /* left out: the cell reads "not captured" */
            } finally {
              await page.close().catch(() => undefined);
            }
          }
        } finally {
          await ctx.close().catch(() => undefined);
        }
      }
    }
    const captureMs = Date.now() - t1;

    let degraded = false;
    if (!cold && watchesCandHealth(cand)) {
      const after = await recheckCand([...baselines.keys()]);
      degraded = markDegradedCaptures(
        [...caps.values()],
        baselines,
        judgeRecheck(baselines, after),
      ).degraded;
    }

    const observations = viewports.flatMap((viewport) =>
      paths.map((path) =>
        observe(path, viewport, caps.get(gateKey(path, viewport)), {
          candUrl: cand,
          cold,
          primeFailed: primeFailed.has(urlOf(path)),
          primedOk: baselines.has(urlOf(path)),
          ignorePatterns,
        }),
      ),
    );
    return { observations, primeMs, captureMs, degraded };
  } finally {
    await browser.close().catch(() => undefined);
  }
}

/** Cells listed per viewport and verdict in the short form; the counts are always complete. */
const BRIEF_CELLS = 8;

/**
 * The default text: the verdict and summary first (agents were `tail`-ing for them, and printing the
 * exit code by hand), then what could not be judged, then per viewport the cells that moved with
 * their reasons. Unchanged cells are one count: twenty identical lines were what pushed the verdict
 * off a `head`.
 */
export function gateBrief(
  report: GateReport,
  written: { path: string } | { error: string },
  cap: Pick<GateCaptureResult, "primeMs" | "captureMs">,
): string {
  const word =
    report.exit === 0
      ? "no regression"
      : report.exit === 1
        ? "REGRESSED"
        : "could NOT judge, not a pass";
  const lines = [`gate: exit ${report.exit}, ${word} · ${report.summary}`];
  const cut = (xs: GateCell[], what: string, line: (c: GateCell) => string) => [
    ...xs.slice(0, BRIEF_CELLS).map(line),
    ...(xs.length > BRIEF_CELLS ? [`  … ${xs.length - BRIEF_CELLS} more ${what}`] : []),
  ];
  const inconclusive = report.cells.filter((c) => c.verdict === "inconclusive");
  lines.push(
    ...cut(
      inconclusive,
      "inconclusive",
      (c) => `! inconclusive ${c.page} [${c.viewport}]: ${c.reason}`,
    ),
  );
  const viewports = [...new Set(report.cells.map((c) => c.viewport))];
  for (const vp of viewports) {
    const mine = report.cells.filter((c) => c.viewport === vp);
    const n = (v: GateVerdict) => mine.filter((c) => c.verdict === v).length;
    const tally = (["regressed", "improved", "new", "inconclusive", "unchanged"] as const)
      .filter((v) => n(v) > 0)
      .map((v) => `${n(v)} ${v}`)
      .join(", ");
    lines.push(`${vp}: ${tally}`);
    for (const v of ["regressed", "new", "improved"] as const) {
      const xs = mine.filter((c) => c.verdict === v);
      lines.push(
        ...cut(xs, v, (c) => {
          const extra = c.reasons.length > 1 ? ` (+${c.reasons.length - 1} more reason(s))` : "";
          // The reason is clipped here, not by `bound`, so the count of the others survives a long one.
          return `  ${v === "regressed" ? "REGRESSED" : v} ${c.page}: ${clip(c.reason, 150)}${extra}`;
        }),
      );
    }
  }
  lines.push(
    `prime ${(cap.primeMs / 1000).toFixed(1)}s, capture ${(cap.captureMs / 1000).toFixed(1)}s`,
  );
  return bound(lines, [fullLine(written, "--json")]);
}

// ---- command ------------------------------------------------------------------------------------

export interface GateFlags {
  cand?: string;
  pages?: string;
  pagesFile?: string;
  golden?: string;
  viewports?: string;
  dir?: string;
  only?: string;
  updateBaseline?: boolean;
  json?: boolean;
}

/** Injectable seam: tests replace the browser. */
export interface GateDeps {
  capture: typeof captureGate;
  /** Opens the page's openings on the candidate; absent = `compareOpenStates`. */
  openStates?: typeof compareOpenStates;
}

function fail(flags: GateFlags, code: string, message: string): number {
  if (flags.json) console.log(JSON.stringify({ exit: 2, error: { code, message } }));
  else console.error(chalk.red(`  gate: ${message}`));
  return 2;
}

const normalize = (p: string): string => (p.startsWith("/") ? p : `/${p}`);

export async function gateCommand(
  flags: GateFlags,
  deps: GateDeps = { capture: captureGate },
): Promise<number> {
  const startedAt = Date.now();
  const meta: GateMeta = {};
  const exit = await gateCommandInner(flags, deps, meta);
  const dir = resolve(flags.dir ?? ".parity");
  emitMeasure(dir, { command: "gate", seconds: (Date.now() - startedAt) / 1000, ...meta, exit });
  // A gate that could not judge for want of a baseline is never silent: `parity time` counts
  // the commits that went in under it and the round summary says so.
  if (meta.baseline === "missing" && existsSync(dir))
    emitEvent(dir, "gate-no-baseline", { cand: flags.cand });
  return exit;
}

type GateMeta = { pages?: number; viewports?: number; baseline?: "recorded" | "missing" };

async function gateCommandInner(flags: GateFlags, deps: GateDeps, meta: GateMeta): Promise<number> {
  if (!flags.cand) return fail(flags, "no_cand", "--cand <url> is required");
  try {
    new URL(flags.cand);
  } catch {
    return fail(flags, "bad_cand", `--cand "${flags.cand}" is not a URL`);
  }
  const viewports: Viewport[] = [];
  for (const v of (flags.viewports ?? "mobile,desktop")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)) {
    const r = ViewportSchema.safeParse(v);
    if (!r.success)
      return fail(flags, "bad_viewport", `--viewports: "${v}" is not mobile, tablet or desktop`);
    if (!viewports.includes(r.data)) viewports.push(r.data);
  }
  if (viewports.length === 0) return fail(flags, "bad_viewport", "--viewports is empty");

  const dir = resolve(flags.dir ?? ".parity");
  const read = readBaseline(dir);
  if ("error" in read) return fail(flags, "baseline_unreadable", read.error);
  const baseline = "baseline" in read ? read.baseline : null;
  if (!baseline && !flags.updateBaseline) {
    meta.baseline = "missing";
    return fail(
      flags,
      "no_baseline",
      `nothing compared: no baseline at ${join(dir, BASELINE_FILE)}. Run once with --update-baseline on a state known to be good.`,
    );
  }

  // Pages: --pages/--pages-file, else the golden's, else whatever the baseline already tracks.
  let paths: string[] | null = null;
  let heights: Record<string, number> | undefined;
  let interactive: Record<string, number> | undefined;
  let html: Record<string, number> | undefined;
  let content: Record<string, string[][]> | undefined;
  try {
    const explicit = resolveExplicitPages(flags.pagesFile, flags.pages);
    if (explicit) paths = explicit.map((p) => normalize(p.cand));
  } catch (err) {
    return fail(flags, "bad_pages", (err as Error).message);
  }
  if (flags.golden) {
    const g = goldenPages(flags.golden);
    if ("error" in g) return fail(flags, "bad_golden", g.error);
    paths ??= g.pages;
    heights = g.heights;
    interactive = g.interactive;
    html = g.html;
    content = g.content;
  }
  const only = flags.only ? parsePageList(flags.only, { fallback: [] }).map(normalize) : null;
  if (!paths && baseline) {
    paths = [...new Set(Object.keys(baseline.entries).map((k) => k.slice(0, k.lastIndexOf("::"))))];
    // A baseline-derived list has nothing to filter: --only names exactly the pages to gate,
    // including one the baseline has never seen (judged as new).
    if (only) paths = only;
  } else if (paths && only) {
    paths = paths.filter((p) => only.includes(p));
  }
  if (!paths || paths.length === 0) {
    return fail(
      flags,
      "no_pages",
      only
        ? "--only matched none of the pages"
        : "no pages: pass --pages, --pages-file or --golden",
    );
  }
  paths = [...new Set(paths)];
  meta.pages = paths.length;
  meta.viewports = viewports.length;

  const rules = flags.golden ? recordingRules(flags.golden) : undefined;
  const cap = await deps
    .capture(flags.cand, paths, viewports, ...(rules ? [rules] : []))
    .catch((err: Error) => err);
  if (cap instanceof Error) return fail(flags, "capture_failed", cap.message);
  // What opens on these pages (a drawer captured closed is a shell on both sides): opened on the candidate and
  // compared with the recording's open state. Only openings placed on a row of these pages: a page with none pays nothing.
  const ids = flags.golden ? openingsOfPages(dir, paths) : [];
  let openFailed = "";
  const opened = ids.length
    ? await (deps.openStates ?? compareOpenStates)({
        recordingDir: flags.golden as string,
        cand: flags.cand,
        ids,
        viewports,
      }).catch((err: Error) => {
        openFailed = `openings: not compared (${err.message.split("\n")[0]})`;
        return null;
      })
    : null;

  if (flags.updateBaseline) {
    const why = updateRefusal(cap.observations);
    if (why.length > 0) {
      if (flags.json)
        console.log(JSON.stringify({ exit: 2, baselineWritten: false, refused: why }));
      else {
        console.error(chalk.red("  gate: baseline NOT written, these pages could not be judged:"));
        for (const w of why) console.error(chalk.red(`    ${w}`));
      }
      return 2;
    }
    const entries = Object.fromEntries(cap.observations.map((o) => [o.key, o.entry as GateEntry]));
    const file = writeBaseline(dir, flags.cand, entries, baseline);
    if (opened?.results.length) writeOpenBaseline(dir, flags.cand, opened);
    meta.baseline = "recorded";
    // A baseline can record a page that is already broken; say so rather than bless it quietly.
    const broken = cap.observations.filter(
      (o) => o.entry && (!is2xx(o.entry.status) || o.entry.errors.length > 0),
    );
    if (flags.json) {
      console.log(
        JSON.stringify({
          exit: 0,
          baselineWritten: true,
          file,
          pages: cap.observations.length,
          withDefects: broken.map((o) => o.key),
        }),
      );
    } else {
      console.log(
        chalk.green(`  baseline written: ${cap.observations.length} page x viewport -> ${file}`),
      );
      for (const o of broken) {
        console.log(
          chalk.yellow(
            `  ! ${o.key} was recorded WITH a defect (status ${o.entry?.status}, ${o.entry?.errors.length} error(s)): future runs will treat it as accepted`,
          ),
        );
      }
    }
    return 0;
  }

  const report = judgeGate({
    observations: cap.observations,
    baseline,
    goldenHeights: heights,
    goldenInteractive: interactive,
    goldenHtml: html,
    goldenContent: content,
  });
  const open = opened ? judgeOpenGate(opened, readOpenBaseline(dir)) : null;
  // An opening that was the same as production's at the baseline and is not now is a regression like a page's.
  if (open?.regressed.length) {
    report.exit = 1;
    report.summary += `; ${open.line}`;
  }
  const full = {
    exit: report.exit,
    summary: report.summary,
    counts: report.counts,
    ...(open ? { openStates: open } : {}),
    ...(openFailed ? { openStatesFailed: openFailed } : {}),
    cells: report.cells,
    degraded: cap.degraded,
    timing: { primeMs: cap.primeMs, captureMs: cap.captureMs },
  };
  const written = writeFull("gate", full);
  if (flags.json) console.log(JSON.stringify(full));
  else {
    console.log(gateBrief(report, written, cap));
    if (open && !open.regressed.length) console.log(`  ${open.line}`);
    if (openFailed) console.log(`  ${openFailed}`);
  }
  return report.exit;
}
