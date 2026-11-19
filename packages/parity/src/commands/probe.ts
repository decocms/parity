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
  }
  if (modes.click) {
    const b = blocked();
    report.click = b
      ? inconclusive<ClickReport>(b, {})
      : judgeClick(prod?.click, cand?.click, hasBoth);
  }
  const shots = (["prod", "cand"] as const)
    .map((s) => i[s]?.screenshot)
    .filter((x): x is string => !!x);
  if (shots.length) report.screenshots = shots;
  return report;
}

/** Every verdict in a report, flat: the exit code and the summary read this and nothing else. */
export function verdictsOf(r: ViewportReport): Array<ProbeVerdict | "finding"> {
  return [r.sections, r.links, r.images, r.text, r.console, r.requests, r.element, r.click]
    .filter((x): x is NonNullable<typeof x> => !!x)
    .map((x) => x.verdict);
}

export function exitCodeFor(verdicts: Array<ProbeVerdict | "finding">): 0 | 1 | 2 {
  if (verdicts.length === 0) return 2; // nothing was asked or read: never a pass
  if (verdicts.some((v) => v === "differs" || v === "finding")) return 1;
  if (verdicts.some((v) => v === "inconclusive")) return 2;
  return 0;
}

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

function shotPath(base: string, side: Side, viewport: Viewport): string {
  const ext = extname(base);
  return `${ext ? base.slice(0, -ext.length) : base}-${side}-${viewport}${ext || ".png"}`;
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
    return { ...out, ms: Date.now() - t0 };
  } finally {
    await ctx.close().catch(() => undefined);
  }
}

// ---- command ---------------------------------------------------------------------------------------

const fail = (code: string, message: string, pretty?: boolean): number => {
  console.log(
    JSON.stringify({ ok: false, exit: 2, error: { code, message } }, null, pretty ? 2 : 0),
  );
  return 2;
};

export interface ProbeDeps {
  live: typeof liveSide;
  /** Injectable so tests drive the command without a browser. */
  launch: () => Promise<LiveArgs["browser"]>;
}

export async function probeCommand(
  input: ProbeFlags,
  deps: ProbeDeps = { live: liveSide, launch: () => launchBrowser({ headless: true }) },
): Promise<number> {
  const started = Date.now();
  const pretty = input.pretty;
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
      pretty,
    );
  }
  if (flags.select && flags.textAnchor)
    return fail(
      "bad_flags",
      "--select and --text-anchor are two ways to find ONE element: pass one",
      pretty,
    );
  const badStep = validateSteps(steps);
  if (badStep) return fail("bad_step", badStep, pretty);
  if (flags.ordered && !(flags.links || flags.text || flags.images || modes.element))
    return fail(
      "bad_flags",
      "--ordered compares a sequence: pass it with --links, --text, --images or --select",
      pretty,
    );
  if (modes.requests && !flags.match)
    return fail("no_match", "--requests needs --match <substring|regex>", pretty);
  if (!flags.cand && !flags.prod && !flags.golden)
    return fail("no_side", "pass --cand and/or --prod (or --golden for prod's side)", pretty);
  for (const [name, u] of [
    ["--cand", flags.cand],
    ["--prod", flags.prod],
  ] as const) {
    if (!u) continue;
    try {
      new URL(u);
    } catch {
      return fail("bad_url", `${name} "${u}" is not a URL`, pretty);
    }
  }
  const viewports: Viewport[] = [];
  for (const v of (flags.viewports ?? "mobile,desktop")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)) {
    const r = ViewportSchema.safeParse(v);
    if (!r.success)
      return fail("bad_viewport", `--viewports: "${v}" is not mobile, tablet or desktop`, pretty);
    if (!viewports.includes(r.data)) viewports.push(r.data);
  }
  if (viewports.length === 0) return fail("bad_viewport", "--viewports is empty", pretty);
  const scrollParsed = parseScroll(flags.scroll);
  if ("error" in scrollParsed) return fail("bad_scroll", scrollParsed.error, pretty);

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
    if ("error" in rec) return fail("bad_golden", rec.error, pretty);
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
    return fail("golden_cannot_answer", `${why}: pass --prod <url> for ONE live run`, pretty);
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
    const browser = await deps.launch();
    try {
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
    } finally {
      await browser.close().catch(() => undefined);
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
  console.log(
    JSON.stringify(
      {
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
      },
      null,
      pretty ? 2 : 0,
    ),
  );
  return exit;
}
