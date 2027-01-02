import { extname } from "node:path";
import { appendsOnScroll } from "../checks/lib/unbounded.ts";
import { hostsOf, imageInventory, linkInventory, textInventory } from "../diff/inventory.ts";
import {
  type ClickReport,
  type ConsoleReport,
  DEFAULT_PROBE_OPTIONS,
  type ElementReport,
  type ProbeOptions,
  type ProbeVerdict,
  type RequestsReport,
  type SectionPair,
  type SectionsReport,
  type SetReport,
  judgeClick,
  judgeConsole,
  judgeElement,
  judgeRequests,
  judgeSections,
  judgeSet,
} from "../diff/probe.ts";
import { launchBrowser, newContext } from "../engine/browser.ts";
import {
  type CaptureOptionSet,
  captureRules,
  describeCaptureOptions,
} from "../engine/capture-options.ts";
import { capturePage } from "../engine/collect.ts";
import { acceptCookieBanner } from "../engine/cookie-banner.ts";
import { goldenAge, loadGolden } from "../engine/golden.ts";
import {
  type ClickRead,
  type ElementsRead,
  type SectionsRead,
  readClick,
  readElement,
  readSections,
} from "../engine/probe-read.ts";
import {
  type ProbeStep,
  type StepsRun,
  describeStep,
  runSteps,
  validateSteps,
} from "../engine/probe-steps.ts";
import type { PageCapture, Viewport } from "../types/schema.ts";
import { Viewport as ViewportSchema } from "../types/schema.ts";
import {
  type Answer,
  answerOf,
  bound,
  clip,
  fullLine,
  headline,
  writeFull,
} from "./short-output.ts";

/**
 * `parity probe` — answer ONE question about ONE page, fast, with numbers.
 *
 * It exists because fix agents were writing a throwaway browser script for every measurement
 * (launch, two viewports, prod vs candidate, scroll-to-load, sleeps, JSON): dozens in one
 * migration, none of them calling `section`, `heatmap`, `locate` or `gate`, because none of those
 * answers "which links differ" or "where does this element start". The harness is the part nobody
 * should rewrite, so this is not a second one: it is `capturePage` with `lean` (the gate's path,
 * fixed-depth scroll, no screenshot, no vitals) plus a few in-page reads on the page it leaves open.
 *
 * What it is NOT: a verdict on a migration (that is `parity run`), a regression gate (`gate`), a
 * pixel comparison (`heatmap`). It reads what was asked and says what it read.
 *
 * Exit: 0 read, nothing differs in what was asked; 1 something differs; 2 could not read or
 * compare (a side did not answer, a selector matched nothing, zero items on both sides, an empty
 * diff over a page that appends on scroll). A difference wins over an inconclusive read: a finding
 * is a finding. One side only (`--cand` alone) reads and exits 0, with `compared: false`.
 *
 * The answer's first word says more than the exit code can (`probeAnswer`): `same`, `different`,
 * `could not judge` (one side only is this one, with exit 0) or `error`.
 */

export interface ProbeFlags {
  cand?: string;
  prod?: string;
  golden?: string;
  page?: string;
  viewports?: string;
  scroll?: string;
  sections?: boolean;
  links?: boolean;
  images?: boolean;
  text?: boolean;
  within?: string;
  console?: boolean;
  requests?: boolean;
  match?: string;
  select?: string;
  /**
   * Every `--select`, in order (the CLI collects the repeated flag; `select` is the first). Each is read on the
   * same loaded page: agents looped the command over selectors, paying a process, a browser and a page load each.
   */
  selects?: string[];
  /** Every `--page`, in order: one browser for all of them, one short answer per page. */
  pages?: string[];
  textAnchor?: string;
  ancestors?: string;
  screenshot?: string;
  click?: string;
  /**
   * Interaction steps in argument order (`--click`, `--click-text`, `--click-role`, `--type`,
   * `--select-option`), filled by the CLI's shared collector. Run before the read, same sequence
   * on both sides.
   */
  steps?: ProbeStep[];
  /** Compare the SEQUENCE of --links / --text / --images / --select links, not just the multiset. */
  ordered?: boolean;
  /** Save a viewport screenshot per side after the sequence: <path>-<side>-<viewport>.png. */
  shot?: string;
  allowMissing?: boolean;
  dismissConsent?: boolean;
  limit?: string;
  textMax?: string;
  pretty?: boolean;
  /** Print the full result as JSON (the shape code reads) instead of the short form. */
  json?: boolean;
}

type Side = "prod" | "cand";

/** One page x viewport on one side: the capture plus the live reads that were asked for. */
export interface SideRead {
  from: "live" | "golden";
  recordedAt?: string;
  url: string;
  cap: PageCapture;
  sections?: SectionsRead;
  element?: ElementsRead;
  /** The 2nd..nth `--select`, read on the same page after the first. */
  more?: Array<{ target: string; element?: ElementsRead; screenshot?: string }>;
  click?: ClickRead | null;
  screenshot?: string;
  /** The interaction sequence, when one was asked for. */
  steps?: StepsRun;
  /** Screenshot taken after the sequence. */
  shot?: string;
  ms: number;
}

/** A side that cannot be judged: it never answered, or answered with no document. */
export function unreadable(s: SideRead | undefined): string | null {
  if (!s) return null;
  // A side that did not get through the sequence is not in the state the read asks about: reading
  // it anyway would report the pre-interaction page as if it were the post-interaction one.
  if (s.steps?.failed)
    return `step ${s.steps.failed.index} (${s.steps.failed.step}) failed: ${s.steps.failed.error}`;
  if (s.cap.status === 0) return "no response (status 0): cold or unreachable";
  if (!s.cap.html) return "the document came back empty";
  return null;
}

export interface Modes {
  sections: boolean;
  links: boolean;
  images: boolean;
  text: boolean;
  console: boolean;
  requests: boolean;
  element: boolean;
  click: boolean;
  /** An interaction sequence precedes the read. */
  steps?: boolean;
}

/** Modes that need a layout: a recording stores the page's HTML and logs, not its geometry. */
export const needsLive = (m: Modes): string[] =>
  (["sections", "element", "click", "steps"] as const).filter((k) => m[k]);

export interface ViewportReport {
  sides: Partial<
    Record<
      Side,
      {
        status: number;
        finalUrl: string;
        from: string;
        pageHeight: number | null;
        ms: number;
        unreadable?: string;
        steps?: StepsRun;
        shot?: string;
      }
    >
  >;
  sections?: SectionsReport;
  links?: SetReport;
  images?: SetReport;
  text?: SetReport;
  console?: ConsoleReport;
  requests?: RequestsReport;
  element?: ElementReport;
  /** With more than one `--select`: every one of them, in order (`element` stays the first). */
  elements?: Array<ElementReport & { target: string }>;
  click?: ClickReport;
  screenshots?: string[];
}

export interface BuildInput {
  modes: Modes;
  prod?: SideRead;
  cand?: SideRead;
  within?: string;
  match?: string;
  target: string;
  /** Every `--select` when more than one was given; `target` is the first. */
  targets?: string[];
  textMax: number;
  opts: ProbeOptions;
  unreadOk?: boolean;
  ordered?: boolean;
}

/** All judgments for one viewport. Pure: the command only feeds it captures. */
export function buildViewportReport(i: BuildInput): ViewportReport {
  const { modes, opts } = i;
  const bad: Record<Side, string | null> = { prod: unreadable(i.prod), cand: unreadable(i.cand) };
  const prod = bad.prod ? undefined : i.prod;
  const cand = bad.cand ? undefined : i.cand;
  const hasBoth = !!i.prod && !!i.cand;
  const unbounded = (!!prod && appendsOnScroll(prod.cap)) || (!!cand && appendsOnScroll(cand.cap));
  const ownHosts = hostsOf(i.prod?.url, i.cand?.url, i.prod?.cap.finalUrl, i.cand?.cap.finalUrl);
  const inv = { ownHosts, within: i.within, textMax: i.textMax };
  const set = (f: typeof linkInventory): SetReport | undefined => {
    // A side that was asked for but could not be read makes the whole read inconclusive: judging
    // the other one alone would print "read" for a comparison that never happened.
    if (hasBoth && (bad.prod || bad.cand)) {
      return {
        verdict: "inconclusive",
        compared: false,
        read: { prod: null, cand: null },
        reason: `${bad.prod ? `prod: ${bad.prod}` : ""}${bad.prod && bad.cand ? "; " : ""}${bad.cand ? `cand: ${bad.cand}` : ""}`,
      };
    }
    return judgeSet(
      prod && f(prod.cap.html ?? "", inv),
      cand && f(cand.cap.html ?? "", inv),
      opts,
      { within: i.within, unbounded: hasBoth && unbounded, ordered: i.ordered },
    );
  };
  const blocked = (): string | null =>
    hasBoth && (bad.prod || bad.cand)
      ? `${bad.prod ? `prod: ${bad.prod}` : ""}${bad.prod && bad.cand ? "; " : ""}${bad.cand ? `cand: ${bad.cand}` : ""}`
      : null;
  const inconclusive = <
    T extends { verdict: ProbeVerdict | "finding"; compared: boolean; reason?: string },
  >(
    why: string,
    shape: Omit<T, "verdict" | "compared" | "reason">,
  ): T => ({ ...shape, verdict: "inconclusive", compared: false, reason: why }) as unknown as T;

  const report: ViewportReport = {
    sides: Object.fromEntries(
      (["prod", "cand"] as const)
        .filter((s) => i[s])
        .map((s) => {
          const r = i[s] as SideRead;
          return [
            s,
            {
              status: r.cap.status,
              finalUrl: r.cap.finalUrl,
              from: r.from,
              pageHeight: r.sections?.pageHeight ?? r.cap.gateProbe?.pageHeight ?? null,
              ms: r.ms,
              ...(r.steps ? { steps: r.steps } : {}),
              ...(r.shot ? { shot: r.shot } : {}),
              ...(bad[s] ? { unreadable: bad[s] as string } : {}),
            },
          ];
        }),
    ),
  };
  if (modes.sections) {
    const b = blocked();
    report.sections = b
      ? inconclusive<SectionsReport>(b, {
          read: { prod: null, cand: null },
          pageHeight: { prod: null, cand: null, delta: null, comparable: false },
          sections: [],
          differing: 0,
        })
      : judgeSections(prod?.sections, cand?.sections, opts, { unbounded: hasBoth && unbounded });
  }
  if (modes.links) report.links = set(linkInventory);
  if (modes.images) report.images = set(imageInventory);
  if (modes.text) report.text = set(textInventory);
  if (modes.console) {
    const b = blocked();
    report.console = b
      ? inconclusive<ConsoleReport>(b, {
          match: i.match ?? null,
          prod: null,
          cand: null,
          newOnCand: [],
          resolvedOnCand: 0,
        })
      : judgeConsole(prod?.cap.console, cand?.cap.console, opts, i.match);
  }
  if (modes.requests) {
    const b = blocked();
    report.requests = b
      ? inconclusive<RequestsReport>(b, { match: i.match ?? "", prod: null, cand: null })
      : judgeRequests(prod?.cap.network, cand?.cap.network, opts, i.match ?? "");
  }
  if (modes.element) {
    const b = blocked();
    report.element = b
      ? inconclusive<ElementReport>(b, { found: { prod: null, cand: null } })
      : judgeElement(prod?.element, cand?.element, opts, i.target, i.ordered);
    if (i.targets && i.targets.length > 1) {
      const nth = (r: SideRead | undefined, k: number) =>
        k === 0 ? r?.element : r?.more?.[k - 1]?.element;
      report.elements = i.targets.map((target, k) => ({
        target,
        ...(k === 0
          ? report.element
          : b
            ? inconclusive<ElementReport>(b, { found: { prod: null, cand: null } })
            : judgeElement(nth(prod, k), nth(cand, k), opts, target, i.ordered)),
      })) as ViewportReport["elements"];
    }
  }
  if (modes.click) {
    const b = blocked();
    report.click = b
      ? inconclusive<ClickReport>(b, {})
      : judgeClick(prod?.click, cand?.click, hasBoth);
  }
  const shots = (["prod", "cand"] as const)
    .flatMap((s) => [i[s]?.screenshot, ...(i[s]?.more ?? []).map((m) => m.screenshot)])
    .filter((x): x is string => !!x);
  if (shots.length) report.screenshots = shots;
  return report;
}

/** Every verdict in a report, flat: the exit code and the summary read this and nothing else. */
export function verdictsOf(r: ViewportReport): Array<ProbeVerdict | "finding"> {
  // `elements[0]` is `element`: counted once.
  return [
    r.sections,
    r.links,
    r.images,
    r.text,
    r.console,
    r.requests,
    r.element,
    ...(r.elements ?? []).slice(1),
    r.click,
  ]
    .filter((x): x is NonNullable<typeof x> => !!x)
    .map((x) => x.verdict);
}

export function exitCodeFor(verdicts: Array<ProbeVerdict | "finding">): 0 | 1 | 2 {
  if (verdicts.length === 0) return 2; // nothing was asked or read: never a pass
  if (verdicts.some((v) => v === "differs" || v === "finding")) return 1;
  if (verdicts.some((v) => v === "inconclusive")) return 2;
  return 0;
}

type SideReport = NonNullable<ViewportReport["sides"][Side]>;

/**
 * Why a side is a page that failed, and not one that cannot be compared. Two equal error pages match
 * in every mode, so a 5xx must never come out as `same`. A step that found no target is not here: the
 * page answered.
 */
function sideFailure(s: SideReport): string | null {
  if (s.status >= 500) return `the page answered HTTP ${s.status}`;
  return s.steps?.failed ? null : (s.unreadable ?? null);
}

/** `--allow-missing` with the element on neither side: a match in the JSON, but nothing was read. */
const readNothing = (e: ElementReport | undefined) =>
  e?.verdict === "match" && !e.found.prod && !e.found.cand;

export function viewportAnswer(v: ViewportReport): Answer {
  // First: what such a page "differs" in is the error page's content.
  if (Object.values(v.sides).some((s) => s && sideFailure(s))) return "error";
  const reads = verdictsOf(v).map((x): Answer => {
    if (x === "match") return "same";
    if (x === "differs") return "different";
    // One side's click that something covers: the page is broken, and there is no other side to differ from.
    return x === "finding" ? "error" : "could not judge";
  });
  if ([v.element, ...(v.elements ?? [])].some(readNothing)) reads.push("could not judge");
  return answerOf(reads);
}

export const probeAnswer = (viewports: Record<string, ViewportReport>): Answer =>
  answerOf(Object.values(viewports).map(viewportAnswer));

// ---- golden ----------------------------------------------------------------------------------------

const pathAndQuery = (url: string): string => {
  try {
    const u = new URL(url);
    return (u.pathname || "/") + u.search;
  } catch {
    return url;
  }
};

/**
 * Prod's recorded capture of `page` at `viewport`, as a SideRead. A recording keeps the
 * post-scroll HTML, console and network of each page, so everything inventory-shaped can be
 * answered without touching prod; geometry (sections, an element's box, a click) was not recorded.
 */
export function goldenSide(
  pages: PageCapture[],
  page: string,
  viewport: Viewport,
  meta: { recordedAt: string; prodUrl: string },
): SideRead | undefined {
  const hits = pages.filter(
    (p) => p.viewport === viewport && (p.pairKey ?? pathAndQuery(p.url)) === page,
  );
  const hit = hits.find((p) => p.pass === "visual") ?? hits[0];
  if (!hit) return undefined;
  return { from: "golden", recordedAt: meta.recordedAt, url: hit.url, cap: hit, ms: 0 };
}

// ---- scroll ----------------------------------------------------------------------------------------

export type ScrollMode = { kind: "none" } | { kind: "full" } | { kind: "depth"; n: number };

export function parseScroll(raw: string | undefined): ScrollMode | { error: string } {
  if (!raw) return { kind: "depth", n: -1 }; // resolved to the gate's depth by the caller
  if (raw === "none") return { kind: "none" };
  if (raw === "full") return { kind: "full" };
  const m = raw.match(/^depth:(\d+(?:\.\d+)?)$/);
  if (m && Number(m[1]) > 0) return { kind: "depth", n: Number(m[1]) };
  return { error: `--scroll "${raw}" is not none, full or depth:<viewports>` };
}

// ---- live capture --------------------------------------------------------------------------------------

function shotPath(base: string, side: Side, viewport: Viewport, nth = 0): string {
  const ext = extname(base);
  const n = nth > 0 ? `-${nth + 1}` : "";
  return `${ext ? base.slice(0, -ext.length) : base}-${side}-${viewport}${n}${ext || ".png"}`;
}

export interface LiveArgs {
  browser: Awaited<ReturnType<typeof launchBrowser>>;
  url: string;
  side: Side;
  viewport: Viewport;
  scroll: ScrollMode;
  modes: Modes;
  flags: ProbeFlags;
  ancestors: number;
  steps: ProbeStep[];
}

export async function liveSide(a: LiveArgs): Promise<SideRead> {
  const t0 = Date.now();
  const ctx = await newContext(a.browser, { viewport: a.viewport, cohortCookieValue: "control" });
  const page = await ctx.newPage();
  try {
    const cap = await capturePage(page, {
      url: a.url,
      side: a.side,
      viewport: a.viewport,
      screenshotPath: "",
      settleMs: 800,
      timeoutMs: 20_000,
      skipScreenshot: true,
      noNetworkIdle: true,
      lean: true,
      scrollToLoad: a.scroll.kind !== "none",
      ...(a.scroll.kind === "full" ? { scrollDepthViewports: 0 } : {}),
      ...(a.scroll.kind === "depth" && a.scroll.n > 0 ? { scrollDepthViewports: a.scroll.n } : {}),
    });
    const out: SideRead = { from: "live", url: a.url, cap, ms: 0 };
    if (cap.status === 0 || !cap.html) return { ...out, ms: Date.now() - t0 };
    if (a.flags.dismissConsent) await acceptCookieBanner(page, { loose: true }).catch(() => false);
    if (a.steps.length) {
      out.steps = await runSteps(page, a.steps);
      // The reads below look at `cap.html`, which was taken before the sequence: re-read it from
      // the page as the steps left it. Console and network keep accumulating in the same arrays.
      if (!out.steps.failed) {
        cap.html = await page.content().catch(() => cap.html);
        cap.finalUrl = page.url();
      }
    }
    if (a.flags.shot) {
      const path = shotPath(a.flags.shot, a.side, a.viewport);
      await page.screenshot({ path, animations: "disabled", timeout: 10_000 }).then(
        () => {
          out.shot = path;
        },
        () => undefined,
      );
    }
    if (out.steps?.failed) return { ...out, ms: Date.now() - t0 };
    if (a.modes.sections) out.sections = await readSections(page);
    const target = a.flags.select
      ? { sel: a.flags.select }
      : a.flags.textAnchor
        ? { anchor: a.flags.textAnchor }
        : a.flags.click
          ? a.flags.click.startsWith("text:")
            ? { anchor: a.flags.click.slice(5) }
            : { sel: a.flags.click }
          : null;
    if (target && (a.modes.element || a.modes.click)) {
      out.element = await readElement(page, target, a.ancestors);
      if (a.flags.screenshot && out.element?.first) {
        const path = shotPath(a.flags.screenshot, a.side, a.viewport);
        await page
          .locator("[data-parity-probe]")
          .first()
          .screenshot({ path, animations: "disabled", timeout: 5_000 })
          .then(
            () => {
              out.screenshot = path;
            },
            () => undefined,
          );
      }
      if (a.modes.click) {
        out.click = out.element?.first ? ((await readClick(page)) ?? null) : null;
      }
    }
    // The other selectors, on the page as it is: no second load, no second scroll.
    const rest = (a.flags.selects ?? []).slice(1);
    if (rest.length && a.modes.element) {
      out.more = [];
      for (const [k, sel] of rest.entries()) {
        const element = await readElement(page, { sel }, a.ancestors);
        const one: NonNullable<SideRead["more"]>[number] = { target: sel, element };
        if (a.flags.screenshot && element?.first) {
          const path = shotPath(a.flags.screenshot, a.side, a.viewport, k + 1);
          await page
            .locator("[data-parity-probe]")
            .first()
            .screenshot({ path, animations: "disabled", timeout: 5_000 })
            .then(
              () => {
                one.screenshot = path;
              },
              () => undefined,
            );
        }
        out.more.push(one);
      }
    }
    return { ...out, ms: Date.now() - t0 };
  } finally {
    await ctx.close().catch(() => undefined);
  }
}

// ---- short output ----------------------------------------------------------------------------------

/** The whole answer, as `--json` prints it and as the file holds it. */
export interface ProbeResult {
  answer: Answer;
  ok: boolean;
  exit: 0 | 1 | 2;
  page: string;
  scroll: { mode: string; note?: string };
  animations: string;
  sources: {
    cand?: { from: string; url: string };
    prod?: { from: string; url: string; recordedAt?: string; age?: string; stale?: boolean };
  };
  sequence?: string[];
  ordered?: boolean;
  compared: boolean;
  viewports: Record<string, ViewportReport>;
  summary: string;
  wallMs: number;
}

/** Entries listed per category in the short form; every total is printed whatever this is. */
export const BRIEF_LIST = 5;

const MODES = [
  "sections",
  "links",
  "images",
  "text",
  "console",
  "requests",
  "element",
  "click",
] as const;
type ModeKey = (typeof MODES)[number];

const signed = (n: number) => (n > 0 ? `+${n}` : String(n));
const hasN = (n: number | null | undefined) => (n === null || n === undefined ? "–" : String(n));
const byCount = (m: Record<string, number> | undefined) =>
  Object.entries(m ?? {})
    .sort((a, b) => b[1] - a[1])
    .map(([k, n]) => `${k} ${n}`)
    .join(", ");

/** What one mode said in one line, plus its listed entries; `null` = it matched (counted, not listed). */
function modeLines(
  key: ModeKey,
  r: NonNullable<ViewportReport[ModeKey]>,
  max: number,
  label: string = key,
): string[] {
  const head = (rest: string) => `  ${label} ${r.verdict}${rest ? `: ${rest}` : ""}`;
  const more = (n: number, what: string) => (n > 0 ? [`    … ${n} more ${what}`] : []);
  if (key === "links" || key === "images" || key === "text") {
    const s = r as SetReport;
    if (!s.compared) {
      const one = s.read.prod !== null ? "prod" : "cand";
      return [
        head(`${s.reason ? `${s.reason}; ` : ""}read ${one} ${hasN(s.read[one])}`),
        ...(s.items ?? []).slice(0, max).map((x) => `    · ${x}`),
        ...more((s.read[one] ?? 0) - Math.min(max, s.items?.length ?? 0), "items"),
      ];
    }
    const miss = s.totals?.missingOnCand ?? 0;
    const extra = s.totals?.extraOnCand ?? 0;
    const entry = (sign: string) => (e: { item: string; prod: number; cand: number }) =>
      `    ${sign} ${e.item}${e.prod + e.cand > 1 ? ` (prod ${e.prod}, cand ${e.cand})` : ""}`;
    return [
      head(
        `read prod ${s.read.prod} cand ${s.read.cand} · missing on cand ${miss}, extra on cand ${extra}${s.reason ? ` · ${s.reason}` : ""}`,
      ),
      ...(s.caveat ? [`    note: ${s.caveat}`] : []),
      ...(s.missingOnCand ?? []).slice(0, max).map(entry("-")),
      ...more(miss - Math.min(max, s.missingOnCand?.length ?? 0), "missing"),
      ...(s.extraOnCand ?? []).slice(0, max).map(entry("+")),
      ...more(extra - Math.min(max, s.extraOnCand?.length ?? 0), "extra"),
      ...(s.order
        ? [
            `    order differs from #${s.order.firstDivergence}: prod ${JSON.stringify(s.order.prod[0] ?? null)} cand ${JSON.stringify(s.order.cand[0] ?? null)}`,
          ]
        : []),
    ];
  }
  if (key === "sections") {
    const s = r as SectionsReport;
    const ph = s.pageHeight;
    const height =
      ph.prod !== null && ph.cand !== null
        ? `page height prod ${ph.prod} cand ${ph.cand} (${signed(ph.cand - ph.prod)})${ph.comparable ? "" : " not comparable: the page appends on scroll"}`
        : `page height prod ${hasN(ph.prod)} cand ${hasN(ph.cand)}`;
    const box = (b: SectionPair["prod"]) =>
      b ? `top ${b.top} h ${b.height}${b.placeholder ? " placeholder" : ""}` : "absent";
    const odd = s.sections.filter(
      (p) =>
        !p.prod ||
        !p.cand ||
        Math.abs(p.delta ?? 0) > DEFAULT_PROBE_OPTIONS.heightTolPx ||
        p.prod.placeholder !== p.cand.placeholder,
    );
    return [
      head(
        `${s.reason ? `${s.reason} · ` : ""}${height} · ${s.differing} of ${s.sections.length} sections differ`,
      ),
      ...(s.compared
        ? odd
            .slice(0, max)
            .map(
              (p) =>
                `    ${p.name}: prod ${box(p.prod)} → cand ${box(p.cand)}${p.delta !== null ? ` (${signed(p.delta)})` : ""}`,
            )
        : []),
      ...more(s.compared ? odd.length - Math.min(max, odd.length) : 0, "sections"),
    ];
  }
  if (key === "console") {
    const c = r as ConsoleReport;
    const side = (n: string, x: ConsoleReport["prod"]) =>
      x ? `${n} matched ${x.matched}` : `${n} –`;
    const newTotal = Object.values(c.newByClass ?? {}).reduce((a, b) => a + b, 0);
    if (!c.compared) {
      const one = c.cand ?? c.prod;
      return [
        head(
          `${c.reason ? `${c.reason} · ` : ""}${side("prod", c.prod)}, ${side("cand", c.cand)}${one ? ` (${byCount(one.byClass) || "none"})` : ""}`,
        ),
        ...(one?.first ?? []).slice(0, max).map((e) => `    · [${e.cls}] ${e.type}: ${e.text}`),
        ...more((one?.distinct ?? 0) - Math.min(max, one?.first.length ?? 0), "distinct messages"),
      ];
    }
    return [
      head(
        `NEW on cand ${newTotal}${newTotal ? ` (${byCount(c.newByClass)})` : ""} · ${side("prod", c.prod)}, ${side("cand", c.cand)}${c.resolvedOnCand ? ` · gone on cand ${c.resolvedOnCand}` : ""}`,
      ),
      ...c.newOnCand.slice(0, max).map((e) => `    + [${e.cls}] ${e.type}: ${e.text}`),
      ...more(newTotal - Math.min(max, c.newOnCand.length), "new messages"),
    ];
  }
  if (key === "requests") {
    const q = r as RequestsReport;
    const side = (n: string, x: RequestsReport["prod"]) =>
      x ? `${n} matched ${x.matched} (${byCount(x.byStatus) || "none"})` : `${n} –`;
    const list = (sign: string, xs: RequestsReport["missingOnCand"]) =>
      (xs ?? []).slice(0, max).map((e) => `    ${sign} ${e.item}`);
    const one = !q.compared ? (q.cand ?? q.prod) : null;
    return [
      head(`${q.reason ? `${q.reason} · ` : ""}${side("prod", q.prod)}, ${side("cand", q.cand)}`),
      ...list("-", q.missingOnCand),
      ...list("+", q.extraOnCand),
      ...(one ? one.first.slice(0, max).map((e) => `    · ${e.status} ${e.url}`) : []),
    ];
  }
  if (key === "element") {
    const e = r as ElementReport;
    const parts = [`found prod ${hasN(e.found.prod)} cand ${hasN(e.found.cand)}`];
    if (e.delta)
      parts.push(
        `box Δ x ${signed(e.delta.x)} y ${signed(e.delta.y)} w ${signed(e.delta.w)} h ${signed(e.delta.h)}`,
      );
    if (e.textSame === false) parts.push("text differs");
    if (e.prod && e.cand && e.prod.visible !== e.cand.visible)
      parts.push(`visible prod ${e.prod.visible} cand ${e.cand.visible}`);
    if (e.linksOrder) parts.push(`links order differs from #${e.linksOrder.firstDivergence}`);
    const styles = Object.entries(e.styleDiff ?? {});
    const one = !e.compared ? (e.cand ?? e.prod) : null;
    return [
      head(`${e.reason ? `${e.reason} · ` : ""}${parts.join(" · ")}`),
      ...(one
        ? [
            `    ${one.tag} at x ${one.rect.x} y ${one.rect.y} w ${one.rect.w} h ${one.rect.h}${one.visible ? "" : " (hidden)"}`,
          ]
        : []),
      ...styles.slice(0, max).map(([k, [p, c]]) => `    ${k}: prod ${p} → cand ${c}`),
      ...more(styles.length - Math.min(max, styles.length), "style properties"),
    ];
  }
  const k = r as ClickReport;
  const one = !k.compared ? (k.cand ?? k.prod) : null;
  return [
    head(k.reason ?? ""),
    ...(k.differences ?? []).map((d) => `    ${d}`),
    ...(one
      ? [
          `    hit ${one.hit ?? "nothing"} · navigated ${one.navigated} · dialog opened ${one.dialogsAfter > one.dialogsBefore}`,
        ]
      : []),
  ];
}

/** One-line count of what a matching mode read, for the "equal" line. */
function readCount(key: ModeKey, r: NonNullable<ViewportReport[ModeKey]>): string {
  if (key === "links" || key === "images" || key === "text") {
    const s = r as SetReport;
    return `${key} ${s.read.prod}/${s.read.cand}`;
  }
  if (key === "sections") return `sections ${(r as SectionsReport).sections.length}`;
  if (key === "console") {
    const c = r as ConsoleReport;
    return `console ${c.prod?.matched ?? 0}/${c.cand?.matched ?? 0}`;
  }
  if (key === "requests") {
    const q = r as RequestsReport;
    return `requests ${q.prod?.matched ?? 0}/${q.cand?.matched ?? 0}`;
  }
  return key;
}

/**
 * The default output: the answer and summary first, then per viewport what differs, and what is equal
 * as one count. What could not be judged comes right after the summary (an inconclusive read must never
 * sit below a wall of equal lines that reads as a pass), except when something differs: that comes
 * first, and the rest closes the answer, where the length limit cannot drop it. Every list says how
 * many entries it left out.
 */
export function probeBrief(
  r: ProbeResult,
  written: { path: string } | { error: string },
  max = BRIEF_LIST,
): string {
  const prod = r.sources.prod;
  const src = [
    r.sources.cand ? "cand live" : null,
    prod
      ? prod.from === "golden"
        ? `prod recording (${prod.age ?? prod.recordedAt}${prod.stale ? ", STALE" : ""})`
        : "prod live"
      : null,
  ]
    .filter(Boolean)
    .join(" vs ");
  const head = [
    headline(
      r.answer,
      `probe ${r.page}`,
      r.exit,
      `${r.compared ? "" : "one side read, nothing compared · "}${r.summary}`,
    ),
    `${src} · scroll ${r.scroll.mode}${r.sequence ? ` · after ${r.sequence.join(" ")}` : ""}`,
  ];
  const vps = Object.entries(r.viewports);
  const unjudged: string[] = [];
  for (const [vp, v] of vps) {
    for (const [s, x] of Object.entries(v.sides)) {
      const failed = x && sideFailure(x);
      if (failed) unjudged.push(`! ${vp} ${s} error: ${failed}`);
      else if (x?.unreadable) unjudged.push(`! ${vp} ${s} unreadable: ${x.unreadable}`);
    }
    for (const e of v.elements ?? [v.element])
      if (readNothing(e))
        unjudged.push(`! ${vp} element matched nothing on either side: nothing was compared`);
    for (const k of MODES) {
      const m = v[k];
      if (k === "element" && v.elements) {
        for (const e of v.elements)
          if (e.verdict === "inconclusive")
            unjudged.push(
              `! ${vp} element ${e.target} inconclusive: ${e.reason ?? "no reason given"}`,
            );
      } else if (m?.verdict === "inconclusive")
        unjudged.push(`! ${vp} ${k} inconclusive: ${m.reason ?? "no reason given"}`);
    }
  }
  const lines: string[] = [];
  for (const [vp, v] of vps) {
    const sides = (["prod", "cand"] as const)
      .map((s) => {
        const x = v.sides[s];
        return x
          ? `${s} ${x.status}${x.pageHeight !== null ? ` height ${x.pageHeight}` : ""}`
          : null;
      })
      .filter(Boolean);
    const ph = (["prod", "cand"] as const).map((s) => v.sides[s]?.pageHeight);
    const dh =
      typeof ph[0] === "number" && typeof ph[1] === "number" ? ` (${signed(ph[1] - ph[0])})` : "";
    lines.push(`${vp}: ${sides.join(" · ")}${dh}`);
    const equal: string[] = [];
    for (const k of MODES) {
      const m = v[k];
      if (!m) continue;
      // Several selectors: one entry each, named by its selector.
      const each: Array<[string, NonNullable<ViewportReport[ModeKey]>]> =
        k === "element" && v.elements
          ? v.elements.map((e) => [`element ${e.target}`, e])
          : [[k, m]];
      for (const [label, x] of each) {
        // An inconclusive read is up top already; listing it again here would only repeat the reason.
        if (x.verdict === "match") equal.push(label === k ? readCount(k, x) : label);
        else if (x.verdict !== "inconclusive") lines.push(...modeLines(k, x, max, label));
      }
    }
    if (equal.length) lines.push(`  equal: ${equal.join(", ")}`);
    for (const x of Object.values(v.sides)) if (x?.shot) lines.push(`  shot: ${x.shot}`);
    for (const s of v.screenshots ?? []) lines.push(`  screenshot: ${s}`);
  }
  const full = fullLine(written, "--json");
  if (r.answer !== "different") return bound([...head, ...unjudged, ...lines], [full]);
  const kept = unjudged.slice(0, max).map((l) => clip(l));
  if (unjudged.length > max) kept.push(`! … ${unjudged.length - max} more not judged`);
  return bound([...head, ...lines], [...kept, full]);
}

// ---- command ---------------------------------------------------------------------------------------

const failOut = (f: ProbeFlags, code: string, message: string, exit = 2): number => {
  const full = { answer: "error", ok: false, exit, error: { code, message } };
  console.log(
    f.json || f.pretty
      ? JSON.stringify(full, null, f.pretty ? 2 : 0)
      : headline("error", "probe", exit, `${message} (${code})`),
  );
  return exit;
};

export interface ProbeDeps {
  live: typeof liveSide;
  /** Injectable so tests drive the command without a browser. */
  launch: (capture?: CaptureOptionSet) => Promise<LiveArgs["browser"]>;
}

/** Several pages' exits as one: a difference wins over an inconclusive read, as inside one page. */
export function combinedExit(exits: readonly number[]): number {
  if (exits.length === 0) return 2;
  if (exits.includes(1)) return 1;
  if (exits.some((e) => e !== 0)) return 2;
  return 0;
}

export async function probeCommand(
  input: ProbeFlags,
  deps: ProbeDeps = {
    live: liveSide,
    launch: (capture) => launchBrowser({ headless: true, capture }),
  },
): Promise<number> {
  const pages = input.pages?.length ? input.pages : [input.page ?? "/"];
  // One browser for every page: launched by the first page that needs one, closed once at the end.
  let browser: Promise<LiveArgs["browser"]> | undefined;
  const launch: ProbeDeps["launch"] = (capture) => {
    browser ??= deps.launch(capture);
    return browser;
  };
  const shared: ProbeDeps = { ...deps, launch };
  const exits: number[] = [];
  try {
    for (const page of pages) {
      const state = { refused: false };
      exits.push(await probePage({ ...input, page, pages: undefined }, shared, state));
      // A refused flag set is refused for every page: said once, not once per page.
      if (state.refused) return 2;
    }
  } catch (err) {
    // The browser did not start: uncaught it was a stack and exit 1. The same code, as an answer.
    return failOut(input, "crashed", (err as Error).message, 1);
  } finally {
    if (browser) await (await browser.catch(() => undefined))?.close().catch(() => undefined);
  }
  return combinedExit(exits);
}

async function probePage(
  raw: ProbeFlags,
  deps: ProbeDeps,
  state: { refused: boolean },
): Promise<number> {
  const started = Date.now();
  const pretty = raw.pretty;
  const selects = raw.selects?.length ? raw.selects : raw.select ? [raw.select] : [];
  const input: ProbeFlags = { ...raw, select: selects[0], selects };
  const fail = (code: string, message: string): number => {
    state.refused = true;
    return failOut(input, code, message);
  };
  // `--click` alone is the click QUESTION (does it land, what blocks it); with anything else, or
  // repeated, it is a step of the sequence that precedes the read.
  const given: ProbeStep[] =
    input.steps ?? (input.click ? [{ kind: "click", arg: input.click }] : []);
  const otherModes = !!(
    input.sections ||
    input.links ||
    input.images ||
    input.text ||
    input.console ||
    input.requests ||
    input.select ||
    input.textAnchor
  );
  const legacyClick = given.length === 1 && given[0]?.kind === "click" && !otherModes;
  const steps = legacyClick ? [] : given;
  const flags: ProbeFlags = { ...input, click: legacyClick ? given[0]?.arg : undefined };
  const modes: Modes = {
    steps: steps.length > 0,
    sections: !!flags.sections,
    links: !!flags.links,
    images: !!flags.images,
    text: !!flags.text,
    console: !!flags.console,
    requests: !!flags.requests,
    element: !!(flags.select || flags.textAnchor),
    click: legacyClick,
  };
  if (!Object.entries(modes).some(([k, v]) => k !== "steps" && v)) {
    return fail(
      "nothing_asked",
      "ask for something: --sections, --links, --images, --text, --console, --requests, --select, --text-anchor or --click (steps such as --type / --select-option / --click-role only prepare the page: they need a read after them)",
    );
  }
  if (flags.select && flags.textAnchor)
    return fail(
      "bad_flags",
      "--select and --text-anchor are two ways to find ONE element: pass one",
    );
  const badStep = validateSteps(steps);
  if (badStep) return fail("bad_step", badStep);
  if (flags.ordered && !(flags.links || flags.text || flags.images || modes.element))
    return fail(
      "bad_flags",
      "--ordered compares a sequence: pass it with --links, --text, --images or --select",
    );
  if (modes.requests && !flags.match)
    return fail("no_match", "--requests needs --match <substring|regex>");
  if (!flags.cand && !flags.prod && !flags.golden)
    return fail("no_side", "pass --cand and/or --prod (or --golden for prod's side)");
  for (const [name, u] of [
    ["--cand", flags.cand],
    ["--prod", flags.prod],
  ] as const) {
    if (!u) continue;
    try {
      new URL(u);
    } catch {
      return fail("bad_url", `${name} "${u}" is not a URL`);
    }
  }
  const viewports: Viewport[] = [];
  for (const v of (flags.viewports ?? "mobile,desktop")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)) {
    const r = ViewportSchema.safeParse(v);
    if (!r.success)
      return fail("bad_viewport", `--viewports: "${v}" is not mobile, tablet or desktop`);
    if (!viewports.includes(r.data)) viewports.push(r.data);
  }
  if (viewports.length === 0) return fail("bad_viewport", "--viewports is empty");
  const scrollParsed = parseScroll(flags.scroll);
  if ("error" in scrollParsed) return fail("bad_scroll", scrollParsed.error);

  const page = flags.page ? (flags.page.startsWith("/") ? flags.page : `/${flags.page}`) : "/";
  const opts: ProbeOptions = {
    ...DEFAULT_PROBE_OPTIONS,
    ...(flags.limit && Number(flags.limit) > 0 ? { limit: Number(flags.limit) } : {}),
    allowMissing: !!flags.allowMissing,
  };
  const textMax = flags.textMax && Number(flags.textMax) > 0 ? Number(flags.textMax) : 120;
  const ancestors = flags.ancestors ? Math.max(0, Number(flags.ancestors) || 0) : 0;
  const target =
    flags.select ?? (flags.textAnchor ? `text-anchor "${flags.textAnchor}"` : (flags.click ?? ""));

  // Prod's side: the recording when it can answer every asked mode, else live, else not at all.
  let rec: ReturnType<typeof loadGolden> | undefined;
  if (flags.golden) {
    rec = loadGolden(flags.golden);
    if ("error" in rec) return fail("bad_golden", rec.error);
  }
  const loaded = rec && "rec" in rec ? rec.rec : undefined;
  const live = needsLive(modes);
  const recorded = new Map<Viewport, SideRead>();
  if (loaded && live.length === 0) {
    for (const v of viewports) {
      const g = goldenSide(loaded.ctx.prodPages, page, v, loaded.meta);
      if (g) recorded.set(v, g);
    }
  }
  const prodFromGolden = viewports.every((v) => recorded.has(v));
  // Half a recording would mix two sources (and two scroll depths) in one answer.
  if (!prodFromGolden) recorded.clear();
  const prodUrl = flags.prod ?? loaded?.meta.prodUrl;
  if (loaded && !prodFromGolden && !flags.prod) {
    const why = live.length
      ? `${live.map((m) => ({ sections: "--sections", element: "--select/--text-anchor", click: "--click", steps: "interaction steps" })[m]).join(", ")} read geometry, which a recording does not hold`
      : `the recording has no capture of ${page} at ${viewports.filter((v) => !recorded.has(v)).join(", ")}`;
    return fail("golden_cannot_answer", `${why}: pass --prod <url> for ONE live run`);
  }

  const defaultScroll: ScrollMode = prodFromGolden ? { kind: "full" } : scrollParsed;
  // A recording was walked to the end of the page; reading cand to a shallower depth would list
  // everything below it as "missing on cand". Say so rather than let the default pick silently.
  const scroll: ScrollMode = flags.scroll ? scrollParsed : defaultScroll;
  const scrollNote =
    !flags.scroll && prodFromGolden
      ? "full (default with --golden: the recording was scrolled to the end)"
      : undefined;

  const reads = new Map<string, SideRead>();
  const liveJobs: Array<{ side: Side; viewport: Viewport; url: string }> = [];
  for (const v of viewports) {
    if (flags.cand)
      liveJobs.push({ side: "cand", viewport: v, url: new URL(page, flags.cand).toString() });
    if (prodUrl && !recorded.has(v) && (flags.prod || !loaded)) {
      liveJobs.push({ side: "prod", viewport: v, url: new URL(page, prodUrl).toString() });
    }
  }
  if (liveJobs.length > 0) {
    // The candidate as the recording of production was made, or what the recording leaves out reads as the candidate's.
    const { capture } = captureRules(undefined, loaded?.meta.captureOptions, [prodUrl, flags.cand]);
    if (capture)
      console.error(`  as the recording was made: ${describeCaptureOptions(capture)}`);
    const browser = await deps.launch(capture);
    {
      const done = await Promise.all(
        liveJobs.map(async (j) => ({
          key: `${j.side}:${j.viewport}`,
          read: await deps.live({ browser, ...j, scroll, modes, flags, ancestors, steps }).catch(
            (err: Error): SideRead => ({
              from: "live",
              url: j.url,
              ms: 0,
              cap: {
                url: j.url,
                finalUrl: j.url,
                status: 0,
                viewport: j.viewport,
                side: j.side,
                durationMs: 0,
                html: "",
                console: [{ type: "error", text: `[probe] ${err.message}` }],
                network: [],
                screenshotPath: "",
              } as unknown as PageCapture,
            }),
          ),
        })),
      );
      for (const d of done) reads.set(d.key, d.read);
    }
  }

  const per: Record<string, ViewportReport> = {};
  const all: Array<ProbeVerdict | "finding"> = [];
  for (const v of viewports) {
    const r = buildViewportReport({
      modes,
      prod: recorded.get(v) ?? reads.get(`prod:${v}`),
      cand: reads.get(`cand:${v}`),
      within: flags.within,
      match: flags.match,
      target,
      ...(selects.length > 1 ? { targets: selects } : {}),
      textMax,
      opts,
      ordered: flags.ordered,
    });
    per[v] = r;
    all.push(...verdictsOf(r));
  }
  const exit = exitCodeFor(all);
  const g = loaded ? goldenAge(loaded.meta.recordedAt) : undefined;
  const counts = (["match", "differs", "inconclusive", "read", "finding"] as const)
    .map((k) => [k, all.filter((x) => x === k).length] as const)
    .filter(([, n]) => n > 0)
    .map(([k, n]) => `${n} ${k}`)
    .join(", ");
  const result: ProbeResult = {
    answer: probeAnswer(per),
    ok: exit === 0,
    exit,
    page,
    scroll: {
      mode:
        scroll.kind === "depth"
          ? scroll.n < 0
            ? "depth:gate-default"
            : `depth:${scroll.n}`
          : scroll.kind,
      ...(scrollNote ? { note: scrollNote } : {}),
    },
    animations:
      "disabled (CSS animations and transitions frozen in the browser context, as heatmap does)",
    sources: {
      ...(flags.cand ? { cand: { from: "live", url: flags.cand } } : {}),
      ...(prodUrl
        ? {
            prod: prodFromGolden
              ? {
                  from: "golden",
                  recordedAt: loaded?.meta.recordedAt,
                  age: g?.text,
                  ...(g?.warn ? { stale: true } : {}),
                  url: prodUrl,
                }
              : { from: "live", url: prodUrl },
          }
        : {}),
    },
    ...(steps.length ? { sequence: steps.map(describeStep) } : {}),
    ...(flags.ordered ? { ordered: true } : {}),
    compared: !!flags.cand && !!prodUrl,
    viewports: per,
    summary: counts || "nothing was judged",
    wallMs: Date.now() - started,
  };
  const written = writeFull("probe", result);
  // `--json` (and `--pretty`, which only ever meant JSON) is the full form, for code and for anyone who
  // wants every entry; the default is what agents were cutting the JSON down to by hand.
  if (flags.json || pretty) console.log(JSON.stringify(result, null, pretty ? 2 : 0));
  else console.log(probeBrief(result, written, Math.min(BRIEF_LIST, opts.limit)));
  return exit;
}
