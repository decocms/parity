import type { Browser, BrowserContext, Page, Request, Response } from "playwright";
import type {
  ClickProbe,
  FixedElementsProbe,
  FontFacesProbe,
  ConsoleEntry,
  FirstViewportProbe,
  NetworkEntry,
  PageCapture,
  CaptureTimings,
  ScrollGrowth,
  Side,
  Viewport,
  WebVitalStat,
  WebVitals,
  WebVitalsStats,
} from "../types/schema.ts";
import { isTagContainer } from "../checks/lib/tag-manager.ts";
import { TOLERANCES } from "../checks/tolerances.ts";
import { packFields } from "../storage/packed-html.ts";
import { type ContextOptions, newContext } from "./browser.ts";
import { stabilizeCarousels } from "./carousel-stabilizer.ts";
import { INTERACTIVE_SELECTOR, readClickProbe } from "./click-probe.ts";
import { readFixedElements } from "./fixed-elements-probe.ts";
import { readFontFaces } from "./font-faces-probe.ts";
import { acceptCookieBanner } from "./cookie-banner.ts";
import { trackPageDataLayer } from "./datalayer.ts";
import { errorBodyOf } from "./error-body.ts";
import { sectionHeaderOf } from "./platforms/index.ts";
import { rawResponse, readFirstViewportProbe } from "./first-viewport-probe.ts";
import { summarizeScrollGrowth } from "./scroll-growth.ts";
import { fingerprintVariant } from "./variant.ts";
import { warmBeforeCapture } from "./vitals-warm.ts";

const DEBUG_PARITY = process.env.DEBUG_PARITY === "1" || process.env.DEBUG_PARITY === "true";
const DEBUG_START = Date.now();
function dlog(side: Side, viewport: Viewport, msg: string): void {
  if (!DEBUG_PARITY) return;
  const elapsed = ((Date.now() - DEBUG_START) / 1000).toFixed(1);
  process.stderr.write(`[+${elapsed}s ${viewport}/${side}] ${msg}\n`);
}

/**
 * CLS session-windowing reducer: max 5s window with <=1s gaps between
 * shifts, per spec (https://github.com/GoogleChrome/web-vitals/blob/main/src/onCLS.ts) —
 * not a lifetime cumulative sum. Exported for unit testing; its source is
 * inlined verbatim into VITALS_INIT_SCRIPT below via toString() so the
 * in-browser collector runs the exact same code this is tested against.
 */
export function clsWindowReducer(
  state: { sessionValue: number; sessionStart: number; sessionLast: number; clsValue: number },
  entry: { startTime: number; value: number; hadRecentInput: boolean },
): typeof state {
  if (entry.hadRecentInput) return state;
  let { sessionValue, sessionStart, sessionLast, clsValue } = state;
  if (
    sessionValue &&
    entry.startTime - sessionLast < 1000 &&
    entry.startTime - sessionStart < 5000
  ) {
    sessionValue += entry.value;
  } else {
    sessionValue = entry.value;
    sessionStart = entry.startTime;
  }
  sessionLast = entry.startTime;
  if (sessionValue > clsValue) clsValue = sessionValue;
  return { sessionValue, sessionStart, sessionLast, clsValue };
}

/**
 * TTFB off a Navigation Timing entry, the way web-vitals' onTTFB reads it:
 * relative to `activationStart`, so a prerendered page doesn't report the
 * prerender's fetch time. `cached` flags a document served from the browser's
 * HTTP cache (`deliveryType: "cache"`, or zero bytes transferred for a
 * non-empty body) — `responseStart` is then ~1ms and says nothing about the
 * server, so the value is kept but labelled rather than compared as-is
 * (issue #190). Exported for unit testing; inlined into VITALS_INIT_SCRIPT via
 * toString() like `clsWindowReducer`.
 */
export function navigationTtfb(nav: {
  responseStart: number;
  activationStart?: number;
  transferSize?: number;
  encodedBodySize?: number;
  deliveryType?: string;
}): { ttfb: number; cached: boolean } {
  const ttfb = Math.max(0, nav.responseStart - (nav.activationStart || 0));
  const cached =
    nav.deliveryType === "cache" || (nav.transferSize === 0 && (nav.encodedBodySize || 0) > 0);
  return { ttfb, cached };
}

/**
 * Inline collector that runs inside the page to capture Core Web Vitals
 * via PerformanceObserver. Uses a window-attached object that we read
 * via page.evaluate after navigation settles.
 */
const VITALS_INIT_SCRIPT = `
  (function() {
    if (window.__parity_vitals_installed) return;
    window.__parity_vitals_installed = true;
    window.__parity_vitals = { lcp: null, cls: 0, fcp: null, ttfb: null, inp: null };

    // TTFB
    try {
      const navigationTtfb = ${navigationTtfb.toString()};
      const nav = performance.getEntriesByType('navigation')[0];
      if (nav) {
        const t = navigationTtfb(nav);
        window.__parity_vitals.ttfb = t.ttfb;
        if (t.cached) window.__parity_vitals.ttfbCached = true;
      }
    } catch (e) {}

    // LCP
    try {
      new PerformanceObserver(function(list) {
        const entries = list.getEntries();
        const last = entries[entries.length - 1];
        if (last) window.__parity_vitals.lcp = last.startTime;
      }).observe({ type: 'largest-contentful-paint', buffered: true });
    } catch (e) {}

    // FCP
    try {
      new PerformanceObserver(function(list) {
        for (const e of list.getEntries()) {
          if (e.name === 'first-contentful-paint') {
            window.__parity_vitals.fcp = e.startTime;
          }
        }
      }).observe({ type: 'paint', buffered: true });
    } catch (e) {}

    // CLS
    try {
      const clsWindowReducer = ${clsWindowReducer.toString()};
      let clsState = { sessionValue: 0, sessionStart: 0, sessionLast: 0, clsValue: 0 };
      new PerformanceObserver(function(list) {
        for (const entry of list.getEntries()) {
          clsState = clsWindowReducer(clsState, entry);
          window.__parity_vitals.cls = clsState.clsValue;
        }
      }).observe({ type: 'layout-shift', buffered: true });
    } catch (e) {}

    // INP (event-timing approximation, takes max event duration)
    try {
      let worstInp = 0;
      new PerformanceObserver(function(list) {
        for (const entry of list.getEntries()) {
          const d = entry.duration || 0;
          if (d > worstInp) {
            worstInp = d;
            window.__parity_vitals.inp = worstInp;
          }
        }
      }).observe({ type: 'event', buffered: true, durationThreshold: 16 });
    } catch (e) {}
  })();
`;

export async function installVitalsCollector(ctx: BrowserContext): Promise<void> {
  await ctx.addInitScript({ content: VITALS_INIT_SCRIPT });
}

/**
 * `newContext` + `installVitalsCollector`, closing the context if the install
 * throws — a context leaked on that path keeps its Chromium renderer alive for
 * the rest of the crawl (the orphaned-browser OOMs, exit 137).
 */
export async function newVitalsContext(
  browser: Browser,
  opts: ContextOptions,
): Promise<BrowserContext> {
  const ctx = await newContext(browser, opts);
  try {
    await installVitalsCollector(ctx);
    return ctx;
  } catch (err) {
    await ctx.close().catch(() => undefined);
    throw err;
  }
}

/**
 * One extra vitals-only navigation for `CaptureOptions.runs` (issue #179).
 * Runs in a throwaway page so it doesn't pollute the primary page's
 * console/network collectors with a second navigation's worth of requests.
 * The page lives in a FRESH context when the caller can make one: a page on
 * the primary's context inherits its HTTP cache and open sockets, so the
 * document comes back from cache (TTFB ~1ms, FCP ~50ms) or over a warm
 * connection, and the median of N runs measured a repeat visit while run 1
 * measured a first one (issue #190).
 */
async function captureVitalsSample(
  newSampleContext: (() => Promise<BrowserContext>) | undefined,
  primary: BrowserContext,
  url: string,
  timeoutMs: number,
): Promise<WebVitals | null> {
  let context: BrowserContext | undefined;
  let page: Page | undefined;
  try {
    context = newSampleContext ? await newSampleContext() : primary;
    page = await context.newPage();
    await page
      .goto(url, { waitUntil: "domcontentloaded", timeout: timeoutMs })
      .catch(() => undefined);
    await page
      .waitForLoadState("networkidle", { timeout: Math.min(4_000, timeoutMs) })
      .catch(() => undefined);
    await page.waitForTimeout(300).catch(() => undefined);
    return (
      (await Promise.race([
        page
          .evaluate(() => (window as unknown as { __parity_vitals?: WebVitals }).__parity_vitals)
          .catch(() => null),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 3_000)),
      ])) ?? null
    );
  } catch {
    // A sample that could not even open a page is one data point fewer, not a
    // reason to throw away the primary capture already in hand.
    return null;
  } finally {
    await page?.close().catch(() => undefined);
    if (context && context !== primary) await context.close().catch(() => undefined);
  }
}

const VITALS_METRICS = ["lcp", "cls", "fcp", "ttfb", "inp"] as const;

/**
 * Aggregate raw per-run vitals samples into median/p75/min/max per metric.
 * `null` values are dropped before aggregating (a metric that never fired
 * on a given run, e.g. INP with no interaction) — a metric is `null` in the
 * result only if it never resolved on ANY run. Exported for unit testing.
 */
export function aggregateVitalsSamples(samples: WebVitals[]): WebVitalsStats {
  const out = {} as WebVitalsStats;
  for (const metric of VITALS_METRICS) {
    const values = samples.map((s) => s[metric]).filter((v): v is number => v != null);
    out[metric] = values.length > 0 ? statFor(values) : null;
  }
  return out;
}

function statFor(raw: number[]): WebVitalStat {
  const sorted = [...raw].sort((a, b) => a - b);
  return {
    median: percentile(sorted, 50),
    p75: percentile(sorted, 75),
    min: sorted[0]!,
    max: sorted[sorted.length - 1]!,
    samples: raw,
  };
}

export function percentile(sorted: number[], p: number): number {
  if (sorted.length === 1) return sorted[0]!;
  const idx = (p / 100) * (sorted.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo]!;
  const frac = idx - lo;
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * frac;
}

/**
 * Read `window.__parity_vitals` off `page` as-is — no navigation, no wait.
 * Safe to call mid-flow, right after a real interaction (click, keypress),
 * as long as the page hasn't navigated since the vitals collector was last
 * installed on it.
 *
 * `capturePage()` calls this immediately after its own `page.goto()`, which
 * historically was the ONLY place anything ever read this back out — so
 * `inp` (which only populates from real user interactions, never from
 * navigation) was structurally always `null` (issue #184). Flow steps that
 * click something mid-visit should call this afterward and merge the result
 * with {@link mergeInpSnapshot} instead of relying on the next `capturePage`
 * call, which navigates first and wipes the interaction history.
 */
export async function readVitalsSnapshot(page: Page): Promise<WebVitals | null> {
  return (
    (await page
      .evaluate(() => (window as unknown as { __parity_vitals?: WebVitals }).__parity_vitals)
      .catch(() => null)) ?? null
  );
}

/**
 * Merge a mid-flow vitals snapshot's `inp` into an already-captured
 * `WebVitals`, taking the larger value. Only `inp` is merged — LCP/CLS/FCP/
 * TTFB are paint-timing metrics tied to the specific document `capturePage`
 * already read at goto-time; re-reading them later (possibly after an SPA
 * nav swapped routes, or a reload reinstalled the collector on a new
 * document) risks misattributing them to the wrong page. INP is the one
 * metric that's genuinely dead without a post-interaction read (issue #184).
 */
export function mergeInpSnapshot(vitals: WebVitals, snapshot: WebVitals | null): WebVitals {
  if (snapshot?.inp == null) return vitals;
  if (vitals.inp != null && vitals.inp >= snapshot.inp) return vitals;
  return { ...vitals, inp: snapshot.inp };
}

/**
 * Chromium error codes that mean "the request was canceled, not a real
 * failure". `ERR_ABORTED` fires when the page navigates away before an
 * async request resolved — typical for tracking pixels in the
 * fast multi-page vitals crawler (issue #40). `ERR_NETWORK_CHANGED`
 * fires when the OS changes networks mid-request. Neither indicates a
 * problem with the site under test.
 *
 * Exported so audit/check checks can use the same allowlist if they
 * ever process raw error strings.
 */
export const CANCELLATION_ERROR_CODES: ReadonlyArray<string> = [
  "net::ERR_ABORTED",
  "net::ERR_NETWORK_CHANGED",
];

export function isCancellationError(errorText: string): boolean {
  return CANCELLATION_ERROR_CODES.some((code) => errorText.includes(code));
}

/**
 * URL substring patterns for third-party tracking endpoints that fire
 * async, beacon-style requests after page load. When these get canceled
 * by a navigation, they're not actionable for site quality — the user's
 * site is fine; the pixel just didn't finish reporting. Safety net for
 * cases where Playwright reports a different errorText (e.g. `ERR_FAILED`
 * instead of `ERR_ABORTED`) but the underlying cause is the same.
 *
 * Conservative list: only well-known fire-and-forget pixels where
 * failure is never useful to the developer auditing site quality. Real
 * tracking failures that DO matter (e.g. checkout SDK errors) won't
 * match any of these substrings.
 *
 * Exported so the audit's network check can also skip these when
 * counting third-party errors.
 */
export const KNOWN_ASYNC_TRACKING_URL_PATTERNS: ReadonlyArray<string> = [
  "google.com/ccm/collect",
  "google.com/rmkt/collect",
  "google-analytics.com/g/collect",
  "google-analytics.com/collect",
  "facebook.com/tr",
  "facebook.net/signals",
  "liadm.com/s/",
  "revcontent.com/cm/pixel",
  "criteo.com/delivery",
  "criteo.net/delivery",
  "doubleclick.net/pagead",
  "voxus.tv/pixel",
];

export function isKnownAsyncTrackingUrl(url: string): boolean {
  return KNOWN_ASYNC_TRACKING_URL_PATTERNS.some((pattern) => url.includes(pattern));
}

/** The container `--block-tags` aborted: our doing, never an error of the page. */
const tagBlocked = (text: string, url?: string): boolean =>
  text.includes("ERR_BLOCKED_BY_CLIENT") && !!url && isTagContainer(url);

export interface CollectorState {
  console: ConsoleEntry[];
  network: NetworkEntry[];
  /** Stop recording: the arrays above are final from here on. */
  detach(): void;
}

/** Attach console + network listeners to a page. Returns the accumulator. */
export function attachCollectors(page: Page): CollectorState {
  const off: Array<() => void> = [];
  const on = <E extends "console" | "pageerror" | "requestfailed" | "response">(
    event: E,
    // biome-ignore lint/suspicious/noExplicitAny: Playwright's per-event handler types differ
    handler: (arg: any) => void,
  ) => {
    page.on(event as never, handler as never);
    off.push(() => page.off(event as never, handler as never));
  };
  const state: CollectorState = {
    console: [],
    network: [],
    detach: () => {
      for (const f of off.splice(0)) f();
    },
  };

  on("console", (msg) => {
    const type = msg.type();
    if (
      type !== "error" &&
      type !== "warning" &&
      type !== "log" &&
      type !== "info" &&
      type !== "debug"
    ) {
      return;
    }
    if (tagBlocked(msg.text(), msg.location()?.url)) return;
    state.console.push({
      type,
      text: msg.text(),
      location: msg.location()?.url,
    });
  });

  on("pageerror", (err) => {
    state.console.push({
      type: "error",
      text: err.message,
      location: err.stack?.split("\n")[1]?.trim(),
    });
  });

  on("requestfailed", (req) => {
    const errorText = req.failure()?.errorText ?? "unknown";
    // Issue #40: async tracking pixels (Google Ads, Criteo, LiveIntent,
    // GTM-fired beacons) get canceled by the next navigation in the
    // fast multi-page vitals crawler — Playwright reports those as
    // `net::ERR_ABORTED` (or `net::ERR_NETWORK_CHANGED`). They are NOT
    // real failures: the same URLs complete with 200 in the main
    // purchase-journey flow where the page stays loaded long enough.
    // The HAR still records the abort for forensics; we just don't
    // promote it to a console error that becomes a high-severity
    // issue downstream.
    if (isCancellationError(errorText) || isKnownAsyncTrackingUrl(req.url())) {
      return;
    }
    if (tagBlocked(errorText, req.url())) return;
    state.console.push({
      type: "error",
      text: `[request-failed] ${req.url()} — ${errorText}`,
    });
  });

  const responseQueue: Promise<void>[] = [];
  on("response", (resp) => {
    responseQueue.push(
      (async () => {
        const entry = await responseToEntry(resp);
        const hit = await errorBodyOf(resp, pageOrigin(page));
        if (hit) {
          entry.bodyError = hit.message;
          entry.invokeKey = hit.key;
        }
        state.network.push(entry);
      })().catch(() => {
        /* ignore individual entry errors */
      }),
    );
  });

  // Expose flush for the caller
  (state as CollectorState & { __flush?: () => Promise<void> }).__flush = async () => {
    await Promise.allSettled(responseQueue);
  };

  return state;
}

/**
 * Wait for response promises to settle, but bail out after `timeoutMs` to
 * avoid hanging on streaming responses (SSE, long-poll, websockets) whose
 * `body()` never resolves until the page closes.
 */
export async function flushCollectors(state: CollectorState, timeoutMs = 5_000): Promise<void> {
  const flush = (state as CollectorState & { __flush?: () => Promise<void> }).__flush;
  if (!flush) return;
  await Promise.race([flush(), new Promise<void>((resolve) => setTimeout(resolve, timeoutMs))]);
}

function pageOrigin(page: Page): string {
  try {
    return new URL(page.url()).origin;
  } catch {
    return "";
  }
}

/** Hops before the final response, oldest first. A failed read is "unknown" (undefined), not "none". */
async function readRedirectChain(
  response: Response,
): Promise<{ url: string; status: number }[] | undefined> {
  try {
    const chain: { url: string; status: number }[] = [];
    for (let req = response.request().redirectedFrom(); req; req = req.redirectedFrom()) {
      const hop = await req.response();
      if (!hop) return undefined;
      chain.unshift({ url: req.url(), status: hop.status() });
    }
    return chain;
  } catch {
    return undefined;
  }
}

async function responseToEntry(resp: Response): Promise<NetworkEntry> {
  const req = resp.request();
  const headers = resp.headers();
  const timing = req.timing();
  // Prefer the `content-length` header over reading the body. Calling
  // `resp.body()` forces Chromium to materialize the ENTIRE response body
  // (images, fonts, video, …) and copy it into the Node heap — done for every
  // response of every page, across up to 4 concurrent contexts, it was one of
  // the largest drivers of RSS and pushed machines into the OOM killer. Only
  // fall back to `body()` for small text resources whose byte count actually
  // matters downstream (HTML/JS/XHR) and only when the header is absent; never
  // buffer binary assets just to count bytes.
  const contentLength = parseIntOrNull(headers["content-length"]);
  const bytes =
    contentLength ?? (isSmallTextResource(req.resourceType()) ? await safeBodySize(resp) : null);
  return {
    url: resp.url(),
    method: req.method(),
    status: resp.status(),
    resourceType: req.resourceType(),
    fromCache: resp.fromServiceWorker() || isFromHttpCache(resp),
    bytes,
    durationMs: timing.responseEnd > 0 ? timing.responseEnd - timing.requestStart : null,
    // Page-relative request timing. `startTime` is the absolute ms since
    // unix epoch; we use `requestStart` (relative to navigation) for a
    // proper waterfall scoped to the page. Issue #78.
    startMs: timing.requestStart >= 0 ? timing.requestStart : null,
    endMs: timing.responseEnd > 0 ? timing.responseEnd : null,
    cacheControl: headers["cache-control"] ?? null,
    serverTiming: headers["server-timing"] ?? null,
    decoSection: sectionHeaderOf(headers),
  };
}

/**
 * Resource types whose exact byte size is worth reading from the body when the
 * `content-length` header is missing (chunked/streamed text). Binary assets
 * (image/media/font/stylesheet) are excluded — buffering them just to count
 * bytes is the memory cost we're avoiding.
 */
function isSmallTextResource(resourceType: string): boolean {
  return (
    resourceType === "document" ||
    resourceType === "script" ||
    resourceType === "xhr" ||
    resourceType === "fetch"
  );
}

async function safeBodySize(resp: Response): Promise<number | null> {
  try {
    const buf = await Promise.race([
      resp.body(),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 4_000)),
    ]);
    if (!buf) return null;
    return buf.byteLength;
  } catch {
    return null;
  }
}

function parseIntOrNull(v: string | undefined): number | null {
  if (!v) return null;
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? n : null;
}

/**
 * Scroll the page from top to bottom in steps to trigger lazy-loaded images,
 * sections, and analytics. Returns to top at the end so screenshots start
 * from header (full-page screenshot stitches the whole height regardless).
 */
/**
 * Selectors that strongly indicate a skeleton/loader placeholder. Captures
 * a broad set of conventions: Tailwind `.animate-pulse`, classic `.skeleton`,
 * `react-loading-skeleton`, `[aria-busy]`, and the common Deco/VTEX shelf
 * placeholders that block real content from rendering during fetch.
 */
export const SKELETON_SELECTOR =
  "[aria-busy='true'],[data-skeleton],[data-loading='true'],.skeleton,[class*='skeleton' i],[class*='Skeleton'],[class*='shimmer' i],.animate-pulse,.placeholder-shimmer,.react-loading-skeleton";

/**
 * Bring a freshly navigated page to a state two captures of it can agree on.
 *
 * Every capture path in this repo runs some prefix of the same sequence —
 * `parity section`, `states`, `heatmap`, `capture`/`migrate` — and they had
 * drifted into five hand-copied variants. That is not just repetition: noise
 * reduction is the open problem for pixel comparison, so every improvement to
 * settling had to be applied five times or four of them stayed noisy.
 *
 * The steps are all opt-out rather than opt-in, because the safe default is to
 * wait longer, and a caller skipping one should have to say so. The existing
 * callers differ for real reasons and pass flags accordingly: `states` never
 * scrolls (it measures hover on one component, and scrolling is pure cost),
 * `migrate` skips the font reload and the layout-stable read (it predates
 * both), and `section` scrolls only when it is going to take a screenshot.
 *
 * Navigation stays with the caller: they use different timeouts and disagree
 * about what an HTTP error means, and folding that in here would make this a
 * second, worse `goto`.
 */
export interface SettlePageOptions {
  /** Extra ms to wait before measuring anything. */
  waitMs?: number;
  /** Reload when only optional fonts were still pending. */
  fonts?: boolean;
  /** Wait for the document to stop growing, and report whether it did. */
  layoutStable?: boolean;
  /** Pin carousels, freeze animations, pause media. */
  stabilize?: boolean;
  /** Accept a visible cookie-consent banner so it does not overlap the capture. */
  dismissCookies?: boolean;
  /** Scroll the whole document so lazy content loads. */
  scroll?: boolean;
  scrollBudgetMs?: number;
  /** Wait for skeletons to resolve. Defaults to whatever `scroll` is. */
  skeletons?: boolean;
  /** Stop the scroll one viewport past this element (see `scrollFullPage`'s `untilPast`). */
  scrollUntilPast?: string;
}

export interface SettlePageResult {
  /** Present when `layoutStable` ran — lets a caller say it gave up. */
  settle?: LayoutSettle;
}

export async function settlePage(
  page: Page,
  opts: SettlePageOptions = {},
): Promise<SettlePageResult> {
  const {
    waitMs = 0,
    fonts = true,
    layoutStable = true,
    stabilize = true,
    dismissCookies = false,
    scroll = true,
    scrollBudgetMs = 30_000,
    skeletons = scroll,
    scrollUntilPast,
  } = opts;

  const out: SettlePageResult = {};
  if (waitMs > 0) await page.waitForTimeout(waitMs);
  // `waitMs` is a guess about the other side's timing; this is the measurement.
  if (fonts) await reloadIfOptionalFonts(page, waitMs);
  if (layoutStable) out.settle = await waitForLayoutStable(page);
  if (dismissCookies) await acceptCookieBanner(page).catch(() => undefined);

  // Before the screenshot AND before any computed-style read: the motivating
  // bug for this step is a section that shifts between visible and invisible
  // mid-rotation, which moves both. Capped so a wedged page cannot hang here.
  if (stabilize) {
    await Promise.race([
      stabilizeCarousels(page).catch(() => undefined),
      new Promise<void>((r) => setTimeout(r, 3_000)),
    ]);
  }

  // Issue #51: lazy content and Tailwind JIT classes only resolve once the
  // page has scrolled and the skeletons have settled. Without it a capture can
  // catch a frame where the candidate still shows its SSR placeholder.
  if (scroll) {
    await Promise.race([
      scrollFullPage(page, scrollBudgetMs, false, undefined, scrollUntilPast).catch(
        () => undefined,
      ),
      new Promise<void>((r) => setTimeout(r, scrollBudgetMs + 2_000)),
    ]);
  }
  if (skeletons) {
    await Promise.race([
      waitForSkeletonsToResolve(page, 5_000).catch(() => undefined),
      new Promise<void>((r) => setTimeout(r, 5_000)),
    ]);
  }
  // Pinned once more AFTER the scroll and the skeleton wait, which together can
  // take ~35s: a 5s autoplay advances several times in that window, so the pin
  // above is long gone by the time the screenshot fires and prod and cand end up
  // photographed on different slides.
  if (stabilize && (scroll || skeletons)) {
    await Promise.race([
      stabilizeCarousels(page).catch(() => undefined),
      new Promise<void>((r) => setTimeout(r, 3_000)),
    ]);
  }
  return out;
}

/**
 * Poll the page until skeleton placeholders disappear (or `maxMs` elapses).
 *
 * Heavy storefronts (VTEX intelligent search shelves, Shopify collection
 * grids, Deco lazy sections) commonly render skeleton cards while the data
 * fetch is in flight. If we screenshot too early we capture a forest of
 * placeholders, and the visual-diff LLM downstream then reports phantom
 * "missing-component" diffs because one side raced ahead.
 *
 * We poll every 500ms — `setInterval` would be cheaper, but the polling
 * loop is bounded by `maxMs` and runs at most ~12 iterations so the
 * overhead is negligible compared to a 30s+ page capture.
 */
export async function waitForSkeletonsToResolve(
  page: Page,
  maxMs = 10_000,
  /**
   * How many requests are in flight right now. With it, the wait ends early once nothing is in
   * flight AND the page has not changed (same skeleton count, same element count) for
   * `QUIET_MS`: a placeholder that nothing is loading for and that does not move is a decoration
   * (an image overlay that never clears cost every capture the whole cap). A request in flight,
   * or any change, restarts the quiet period, so a slow API and progressive rendering are still
   * waited for in full. Omit it for the old unconditional wait. Not covered: a placeholder
   * resolved by a timer with nothing in flight and no DOM change for 1.5 s.
   */
  known?: { pending: () => number },
): Promise<void> {
  const start = Date.now();
  let last = "";
  let quietSince = start;
  while (Date.now() - start < maxMs) {
    const state = await page
      .evaluate(
        (sel) => ({
          live: document.querySelectorAll(sel).length,
          all: document.querySelectorAll("*").length,
        }),
        SKELETON_SELECTOR,
      )
      .catch(() => ({ live: 0, all: 0 }));
    // An evaluate that answers nothing usable is "no placeholders", as the count it replaced was.
    if (!state || !state.live) return;
    if (known) {
      const sig = `${state.live}|${state.all}`;
      if (sig !== last || known.pending() > 0) {
        last = sig;
        quietSince = Date.now();
      } else if (Date.now() - quietSince >= QUIET_MS) {
        return;
      }
    }
    await page.waitForTimeout(500).catch(() => undefined);
  }
}

/** How long a page with nothing in flight must stay unchanged before its placeholders are let go. */
const QUIET_MS = 1_500;

/** What `waitForLayoutStable` observed, so a caller can say it gave up. */
export interface LayoutSettle {
  /** True when the signature stopped changing before the budget ran out. */
  stable: boolean;
  /** `document.body.scrollHeight` at the last sample. */
  heightPx: number;
  waitedMs: number;
  samples: number;
}

/** Consecutive identical samples that count as settled. */
const SETTLE_SAMPLES = 3;
const SETTLE_INTERVAL_MS = 200;

/**
 * Wait until the page stops growing, then let the caller measure.
 *
 * A fixed `--wait` is a guess about how long the other side takes, and the
 * guess is systematically wrong for the comparison this tool exists to make. A
 * legacy storefront renders its product grid server-side; the port fetches
 * shopper-dependent data in the browser. A settle tuned to the first measures
 * the second before its cells exist, and the diff then reports
 * `body rect.height 57038px → 5892px` — a 51,000px "regression" that is
 * entirely "you looked too early". Moving rendering from the server to the
 * client is a normal thing for a migration to do, so this is the common case,
 * not an edge one.
 *
 * The signature is height plus element count, because a grid that fills a
 * fixed-height container changes the second and not the first. Never throws,
 * and never silently succeeds: when the budget runs out the caller gets
 * `stable: false` and is expected to say so next to the numbers.
 */
export async function waitForLayoutStable(page: Page, maxMs = 8_000): Promise<LayoutSettle> {
  const start = Date.now();
  const sample = () =>
    page
      .evaluate(() => ({
        height: document.body?.scrollHeight ?? 0,
        elements: document.querySelectorAll("*").length,
      }))
      .catch(() => null);

  let last: { height: number; elements: number } | null = null;
  let repeats = 0;
  let samples = 0;
  while (Date.now() - start < maxMs) {
    const now = await sample();
    samples++;
    if (!now) break;
    repeats =
      last && now.height === last.height && now.elements === last.elements ? repeats + 1 : 0;
    last = now;
    if (repeats + 1 >= SETTLE_SAMPLES) {
      return { stable: true, heightPx: now.height, waitedMs: Date.now() - start, samples };
    }
    await page.waitForTimeout(SETTLE_INTERVAL_MS).catch(() => undefined);
  }
  return {
    stable: false,
    heightPx: last?.height ?? 0,
    waitedMs: Date.now() - start,
    samples,
  };
}

/**
 * Re-navigate when the page declares `font-display: optional`.
 *
 * `optional` gives the browser a zero-length swap period: on a page's
 * first-ever view the font file is not in cache yet, so the fallback face
 * paints and never swaps. `document.fonts.ready` resolves and
 * `document.fonts.check()` answers true — the face did load, it just did not
 * get used — so nothing in the page contradicts you.
 *
 * A fresh browser therefore measures the fallback's metrics. One real heading
 * came back 2.7% wider than production at every size, which is a text-width
 * delta with no cause on the page. Note which tier that lands in: computed
 * `font-size` and `font-weight` do not depend on which face painted, so the
 * type rows are honest either way. What a fallback face corrupts is measured
 * width — the px tier — where a phantom delta is indistinguishable from a real
 * spacing regression.
 *
 * The fix is a second visit with the file cached. Only pages that actually
 * declare `optional` pay for it, and the caller is told so it can say so.
 */
export async function reloadIfOptionalFonts(page: Page, waitMs = 0): Promise<boolean> {
  const optional = await page
    .evaluate(() => {
      for (const face of document.fonts) {
        if (face.display === "optional") return true;
      }
      return false;
    })
    .catch(() => false);
  if (!optional) return false;
  await page.reload({ waitUntil: "domcontentloaded", timeout: 30_000 }).catch(() => undefined);
  await page.waitForLoadState("networkidle", { timeout: 8_000 }).catch(() => undefined);
  if (waitMs > 0) await page.waitForTimeout(waitMs).catch(() => undefined);
  return true;
}

/** One line for the reader when the page never settled. */
export function formatSettleCaveat(side: string, settle: LayoutSettle): string | null {
  return settle.stable
    ? null
    : `${side}: layout still changing after ${settle.waitedMs}ms (height ${settle.heightPx}px) — measured anyway, so a large rect delta may be a timing artifact`;
}

/**
 * Result returned by `scrollFullPage` so the caller can log diagnostics
 * (final scroll height, step count, whether budget was exhausted).
 */
export interface ScrollFullPageResult {
  steps: number;
  finalHeight: number;
  stableAtEnd: boolean;
  durationMs: number;
  /** Absent when the browser-side loop did not report heights (never a claim of "bounded"). */
  growth?: ScrollGrowth;
  /** Time the loop spent waiting for skeleton placeholders between steps (`parity run --timings`). */
  skeleton?: {
    waitMs: number;
    waitSteps: number;
    capHits: number;
    stepWaits: number[];
    /** Placeholder kinds (tag + class) that never cleared in the steps that waited on them. */
    permanent: string[];
  };
}

/**
 * Scroll the page top-to-bottom triggering IntersectionObserver-gated lazy
 * sections (VTEX intelligent search shelves, Shopify collection grids,
 * deferred hero banners), then return to top. Returns when the page stops
 * growing in height (stable for `STABLE_THRESHOLD` consecutive checks) or
 * the time budget is exhausted.
 *
 * **Why adaptive instead of fixed-step:** earlier versions of this function
 * scrolled N fixed steps and bailed on a timer. Two failure modes that
 * users hit on real storefronts:
 *
 *  - **Fixed-step too short on growing pages.** The old code read
 *    `scrollHeight` once at the start. As lazy sections hydrated, the page
 *    grew past that value, but the loop had already exited — screenshots
 *    captured `header + half the page + dead space`.
 *  - **Fixed budget too short for slow APIs.** A 10s wrapping race left
 *    only 25 ticks × 600px = 15000px reachable; real e-commerce homes
 *    routinely render 25000–40000px, so we never reached the bottom.
 *
 * The adaptive version:
 *  - Re-measures `scrollHeight` every tick (catches growth)
 *  - Waits inline for in-view skeleton placeholders to clear per step
 *    (lets each shelf land its fetch before scrolling past)
 *  - Exits cleanly once the page is stable AND we've reached the bottom
 *  - Bounded by `budgetMs` so a misbehaved infinite-feed page can't hang
 *
 * **Pages that append on scroll** (infinite scroll) never reach "stable": every arrival of the
 * bottom triggers the next batch. The loop counts growth events (height rising by whole rows
 * while at the bottom, `TOLERANCES.scrollGrowth`) and stops at the cap, without scrolling on or
 * waiting for more. The unit is events and not time on purpose: how many batches land in N
 * seconds is the server's speed and the machine's load, so a time stop gives two sides (or two
 * runs of one side) different pages, which is the non-determinism this exists to remove. Stopping
 * after the same number of batches does not.
 */
export async function scrollFullPage(
  page: Page,
  budgetMs = 45_000,
  /**
   * `parity gate`: the same walk with every wait cut to what a height read needs. The long waits
   * (400 ms per step, 3 x 500 ms of "stable", 1.5 s at the bottom, 0.7 s back at the top) exist so
   * lazy images land before a SCREENSHOT; the gate takes none, and paid ~4 s of them per page x
   * viewport before the first step. The cost is a lazy section that lands later than ~250 ms
   * after its scroll position can be missed: both the baseline and the check are measured the same
   * way, so it shows as height noise, which `heightRel` is sized for.
   */
  quick = false,
  /**
   * `parity probe`: viewport heights to scroll in the quick walk instead of the gate's fixed depth;
   * 0 walks to the end of the page (still stopping at the growth cap). Ignored unless `quick`.
   */
  depthViewports?: number,
  /**
   * `heatmap` / `section` on one component: stop once the scroll has gone one viewport past this element. What
   * loads below a component cannot move or repaint it, and walking the rest of a storefront's page was the whole
   * cost of a component check: the 30 s budget, on a page whose component sat near the top (profiled: 30 of 34 s).
   * Everything above it is still walked step by step, so a lazy section that pushes it down has landed. An element
   * that is not found, or has no box, never stops the walk: it goes to the end as before.
   */
  untilPast?: string,
): Promise<ScrollFullPageResult> {
  const start = Date.now();
  const W = quick
    ? {
        step: 250,
        stableN: 2,
        stable: 300,
        bottom: 0,
        top: 100,
        skeletonCap: 0,
        giveUp: 2,
        totalCap: 0,
      }
    : {
        step: 400,
        stableN: 3,
        stable: 500,
        bottom: 1500,
        top: 700,
        skeletonCap: 1500,
        giveUp: 2,
        totalCap: 20_000,
      };
  const G = {
    share: TOLERANCES.scrollGrowth.minGrowthViewportShare.value,
    cap: quick
      ? TOLERANCES.scrollGrowth.gateCapEvents.value
      : TOLERANCES.scrollGrowth.captureCapEvents.value,
    interactive: INTERACTIVE_SELECTOR,
    // 0 = no depth limit (the full capture walks to the end of the page).
    depth: quick ? (depthViewports ?? TOLERANCES.scrollGrowth.gateDepthViewports.value) : 0,
    untilPast: untilPast ?? null,
  };
  // ⚠️ Everything inside `page.evaluate` runs in the BROWSER's JS context —
  // Playwright sends the function as a string. tsx/esbuild inject a `__name`
  // helper when you declare named arrow functions (`const foo = () => ...`)
  // to preserve `.name` for stack traces. That helper doesn't exist in the
  // page, so the function fails with `ReferenceError: __name is not defined`
  // and `.catch` eats it silently. Bug history shows this exact failure
  // pattern took two debug rounds to isolate — avoid named arrow consts
  // here and inline the work directly.
  const result = await page.evaluate(
    async (a: { budget: number; w: typeof W; g: typeof G }) => {
      const budget = a.budget;
      const w = a.w;
      const g = a.g;
      // SKELETON_SELECTOR_INLINE — keep in sync with module-level SKELETON_SELECTOR
      const SK =
        "[aria-busy='true'],[data-skeleton],[data-loading='true'],.skeleton,[class*='skeleton' i],[class*='Skeleton'],[class*='shimmer' i],.animate-pulse,.placeholder-shimmer,.react-loading-skeleton";
      const innerStart = Date.now();

      let y = 0;
      let prevHeight = 0;
      let stableTicks = 0;
      let steps = 0;
      const STABLE_THRESHOLD = w.stableN;
      // One [height, was this tick's scroll position at the bottom of the previous tick's document]
      // per tick, and the first height read at all (see ScrollGrowth).
      const reads: Array<[number, boolean]> = [];
      let lastHeight = 0;
      let initialHeight = 0;
      let growth = 0;
      let stoppedBy: "end" | "cap" | "depth" | "budget" = "budget";
      // Where the skeleton wait went, so `parity run --timings` can say whether it earned its cost.
      const stepWaits: number[] = [];
      let skWaitMs = 0;
      let skWaitSteps = 0;
      let skCapHits = 0;
      // Placeholders being waited for -> their kind; and per kind how many steps used the whole
      // cap on it vs how many of its elements were seen to clear.
      const tracked = new Map<Element, string>();
      const sigStat: Record<string, { capped: number; cleared: number }> = {};

      while (budget - (Date.now() - innerStart) > 2000) {
        window.scrollTo(0, y);
        steps++;
        await new Promise<void>((r) => setTimeout(r, w.step));

        // Inter-step skeleton wait — give this section's lazy fetch a chance to land BEFORE we
        // scroll past, because a screenshot or box tree taken while real skeletons are still
        // resolving is a false visual finding. 0 = none (the gate takes no screenshot).
        //
        // What it waits for is narrower than "any placeholder in the document", which is what it
        // used to be and which made a page with a few placeholders that never clear (an image
        // overlay, a widget at the foot of the page) pay the whole per-step cap on EVERY step: 94%
        // of a gate cell, 25-40 s per page. Three narrowings, each keeping the protection:
        //  - only placeholders that are rendered and inside the viewport right now. One further
        //    down is waited for when the scroll gets there (its fetch is usually triggered by being
        //    seen), and the final wait before the screenshot still covers the whole document;
        //  - not a KIND of placeholder (tag + class) that has used the whole cap in `giveUp` steps
        //    and has used it more often than one of its elements was seen to clear: net evidence
        //    that it is a decoration, not a loading state. Each clear buys one more strike, so a
        //    shelf kind that mostly resolves is never given up, while an image overlay whose
        //    class is shared by one that does resolve still is (a veto on "has ever cleared"
        //    kept the decoration waited for on every step in a real run). Giving up here costs
        //    nothing the screenshot relies on: the wait before it holds for anything still loading;
        //  - at most `totalCap` ms per page, so a page full of genuinely slow shelves cannot spend
        //    the scroll budget here.
        const stepWaitStart = Date.now();
        let stepLive = 0;
        while (w.skeletonCap > 0) {
          // Placeholders we were waiting for that are gone (or stopped matching) have cleared.
          tracked.forEach((sig, el) => {
            if (!el.isConnected || !el.matches(SK)) {
              let gone = sigStat[sig];
              if (!gone) {
                gone = { capped: 0, cleared: 0 };
                sigStat[sig] = gone;
              }
              gone.cleared++;
              tracked.delete(el);
            }
          });
          const nodes = document.querySelectorAll(SK);
          const vh = window.innerHeight;
          const liveSigs: string[] = [];
          for (let i = 0; i < nodes.length; i++) {
            const el = nodes[i] as Element;
            const rc = el.getBoundingClientRect();
            if (rc.width <= 0 || rc.height <= 0 || rc.bottom <= 0 || rc.top >= vh) continue;
            const sig = `${el.tagName}.${String(el.className).slice(0, 120)}`;
            const st = sigStat[sig];
            if (st && st.capped >= w.giveUp && st.capped > st.cleared) continue;
            if (!tracked.has(el)) tracked.set(el, sig);
            liveSigs.push(sig);
          }
          stepLive = liveSigs.length;
          const spent = Date.now() - stepWaitStart;
          if (
            stepLive === 0 ||
            spent >= w.skeletonCap ||
            skWaitMs + spent >= w.totalCap ||
            budget - (Date.now() - innerStart) <= 1000
          ) {
            // Used the whole step on these: one more strike for each kind.
            if (stepLive > 0) {
              for (const sig of new Set(liveSigs)) {
                let strike = sigStat[sig];
                if (!strike) {
                  strike = { capped: 0, cleared: 0 };
                  sigStat[sig] = strike;
                }
                strike.capped++;
              }
            }
            break;
          }
          await new Promise<void>((r) => setTimeout(r, 200));
        }
        const stepWaited = Date.now() - stepWaitStart;
        stepWaits.push(stepWaited);
        if (stepWaited > 0) skWaitMs += stepWaited;
        if (stepWaited > 0) skWaitSteps++;
        // Still there after the whole cap: the placeholder did not clear in that step.
        if (stepLive > 0 && w.skeletonCap > 0 && stepWaited >= w.skeletonCap) skCapHits++;

        const height = document.documentElement.scrollHeight;
        const viewport = window.innerHeight;
        if (!initialHeight) initialHeight = height;
        // Growth only counts when this tick scrolled to the bottom of the document as last measured:
        // that is content the SCROLL asked for. A shelf landing mid-page as it comes into view also
        // raises the height, but it is not a feed; and the height is compared tick to tick, not only
        // when `at the bottom` below is true, because a feed that answers faster than one step has
        // already grown past the viewport by the time it is measured, so "at the bottom" is never
        // observed and the loop would chase it until the budget ends.
        const bottomBefore = lastHeight > 0 && y + viewport >= lastHeight - 50;
        reads.push([height, bottomBefore]);
        // Same rule as countGrowthEvents (engine/scroll-growth.ts), which cannot be imported here.
        if (bottomBefore && height - lastHeight >= viewport * g.share) {
          growth++;
          if (growth >= g.cap) {
            stoppedBy = "cap";
            break;
          }
        }
        lastHeight = height;
        // Fixed depth (the gate): stop once the viewport's bottom edge has reached N viewport
        // heights from the top, wherever the document ends. Content below is neither scrolled to
        // nor waited for, so nothing a scroll-triggered feed would append is requested.
        if (g.depth > 0 && y + viewport >= g.depth * viewport && y + viewport < height - 50) {
          stoppedBy = "depth";
          break;
        }
        // One viewport past the component: its bottom edge is above the top of the viewport.
        if (g.untilPast && y + viewport < height - 50) {
          let past = null;
          try {
            past = document.querySelector(g.untilPast);
          } catch {
            past = null;
          }
          const rc = past ? past.getBoundingClientRect() : null;
          if (rc && rc.height > 0 && rc.bottom < 0) {
            stoppedBy = "depth";
            break;
          }
        }
        if (y + viewport >= height - 50) {
          if (height === prevHeight) {
            stableTicks++;
            if (stableTicks >= STABLE_THRESHOLD) {
              stoppedBy = "end";
              break;
            }
          } else {
            stableTicks = 0;
            prevHeight = height;
          }
          await new Promise<void>((r) => setTimeout(r, w.stable));
        } else {
          y = Math.min(y + Math.max(viewport * 0.8, 600), height);
        }
      }

      const finalHeight = document.documentElement.scrollHeight;
      // Counted now, before the waits below let an in-flight batch land: the bounded snapshot.
      const interactiveAtStop = document.querySelectorAll(g.interactive).length;
      // At the cap the bottom is exactly where the next batch is triggered: do not go back to it.
      // Same for the depth stop and for the gate (`bottom` 0): it would request one more batch
      // that lands after the reads, which is how the same page came out 15 000 and 41 000 px tall.
      if (stoppedBy !== "cap" && stoppedBy !== "depth" && w.bottom > 0) {
        window.scrollTo(0, finalHeight);
        await new Promise<void>((r) => setTimeout(r, w.bottom));
      }
      window.scrollTo(0, 0);
      await new Promise<void>((r) => setTimeout(r, w.top));

      return {
        steps,
        finalHeight,
        stableAtEnd: stableTicks >= STABLE_THRESHOLD,
        reads: reads.slice(0, 500),
        viewportPx: window.innerHeight,
        initialHeight,
        interactiveAtStop,
        stoppedBy,
        skWaitMs,
        skWaitSteps,
        skCapHits,
        stepWaits: stepWaits.slice(0, 200),
        // Kinds given up on (see the step wait): reported, so `--timings` can say what was let go.
        permanent: Object.keys(sigStat).filter(
          (k) => sigStat[k]!.capped >= w.giveUp && sigStat[k]!.capped > sigStat[k]!.cleared,
        ),
      };
    },
    { budget: budgetMs, w: W, g: G },
  );

  return {
    steps: result.steps,
    finalHeight: result.finalHeight,
    stableAtEnd: result.stableAtEnd,
    durationMs: Date.now() - start,
    skeleton: {
      waitMs: result.skWaitMs,
      waitSteps: result.skWaitSteps,
      capHits: result.skCapHits,
      stepWaits: result.stepWaits,
      permanent: result.permanent,
    },
    ...(Array.isArray(result.reads)
      ? {
          growth: summarizeScrollGrowth({
            reads: result.reads,
            viewportPx: result.viewportPx,
            initialHeight: result.initialHeight,
            finalHeight: result.finalHeight,
            steps: result.steps,
            interactiveAtStop: result.interactiveAtStop,
            stoppedBy: result.stoppedBy,
            depthViewports: G.depth,
          }),
        }
      : {}),
  };
}

function isFromHttpCache(resp: Response): boolean {
  // Playwright doesn't expose fromCache directly; infer from CF header or x-cache.
  const h = resp.headers();
  const cfStatus = h["cf-cache-status"]?.toLowerCase();
  if (cfStatus === "hit" || cfStatus === "stale" || cfStatus === "revalidated") return true;
  const xCache = h["x-cache"]?.toLowerCase();
  if (xCache?.startsWith("hit")) return true;
  return false;
}

export interface CaptureOptions {
  url: string;
  side: Side;
  viewport: Viewport;
  screenshotPath: string;
  /**
   * Logical key this capture pairs on, when prod and cand sit at different
   * paths. Pass the SAME value for both sides. Omit when the paths match —
   * pairing then falls back to the URL pathname.
   */
  pairKey?: string;
  harPath?: string;
  tracePath?: string;
  /** Settle delay after networkidle, in ms. Default 2500 to let hydration finish. */
  settleMs?: number;
  /** Hard timeout for navigation. Default 30s. */
  timeoutMs?: number;
  /** Auto-scroll page through full height before screenshot to force lazy-loading. Default true. */
  scrollToLoad?: boolean;
  /** Skip the full-page screenshot (saves time when only metrics are needed). Default false. */
  skipScreenshot?: boolean;
  /** Skip the heavy waitForLoadState('load'). Default false. Set true for vitals-only / cache-only captures. */
  fast?: boolean;
  /**
   * Skip every `waitForLoadState("networkidle")` inside the capture pipeline.
   * Use this when targeting Vite/Webpack dev servers — their HMR / SSE
   * channels never let networkidle fire, hanging the capture indefinitely.
   * Issue #55. The Promise.race outer deadline still applies as a safety net.
   */
  noNetworkIdle?: boolean;
  /**
   * Repeat the vitals-collecting navigation this many times (in throwaway
   * pages on the same context) and aggregate median/p75/min/max per metric
   * into `vitalsStats`, with `vitals` itself becoming the per-metric median.
   * Screenshot/console/network/HTML capture stay single-run — only the
   * lightweight vitals read is repeated. Default 1 (no repeat). Issue #179.
   */
  runs?: number;
  /**
   * Builds a context configured like the primary one (vitals collector
   * installed) for each extra `runs` sample, so every sample is a cold first
   * visit like run 1. Without it samples reuse the primary context. #190.
   */
  newSampleContext?: () => Promise<BrowserContext>;
  /**
   * Gate capture (`parity gate`): keep status, console, network, HTML, the click and first-viewport
   * probes and the autoscroll, and SKIP what only the full run reads: every vitals read (the
   * LCP/CLS observers are still installed by the caller, nothing reads them), the repeated vitals
   * runs. Pair it with `skipScreenshot: true`, which also drops the carousel pin and the skeleton
   * wait. Adds `gateProbe` (page height after the scroll, interactive element count). Default false.
   */
  lean?: boolean;
  /**
   * Accept a cookie banner once the first-visit probes are read, so it is not in the screenshot (`PageCapture.consent`
   * says what came of it). Only the visual pass asks: `parity heatmap`, which judges the same pixels, always did.
   */
  dismissCookies?: boolean;
  /** With `lean`: scroll depth in viewport heights (0 = to the end). Default: the gate's fixed depth. */
  scrollDepthViewports?: number;
}

/** `page.content()` raced against `capMs`; "" when it throws (navigation, closed page) or loses. */
async function readHtml(page: Page, capMs: number): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const html = await Promise.race([
    page.content().catch(() => ""),
    new Promise<string>((resolve) => {
      timer = setTimeout(() => resolve(""), capMs);
    }),
  ]);
  clearTimeout(timer);
  return html;
}

/**
 * The page's HTML, read once within `firstCapMs` and retried once on a fixed cap when that
 * comes back empty. "" only when both reads fail.
 *
 * The snapshot is the last thing capturePage does, so on a slow page (heavy mobile PLP: scroll +
 * skeleton wait + a 15s full-page screenshot) the budget is already spent and `remaining()`
 * bottoms out at 500ms — too short to serialize a big DOM. The race resolved "" on a page whose
 * screenshot showed it fully rendered, and every HTML check read that as a page with no links,
 * no title, no canonical (store-d, /roupas/camisetas-off mobile). The retry's fixed cap is paid
 * for by the outer deadline's SAFETY_MARGIN_MS.
 */
export async function snapshotHtml(page: Page, firstCapMs: number): Promise<string> {
  const html = await readHtml(page, firstCapMs);
  if (html) return html;
  await page.waitForLoadState("load", { timeout: 2_000 }).catch(() => undefined);
  return readHtml(page, 5_000);
}

/** Captures between `capturePage` entry and exit right now, across every context of the process. */
let capturesInFlight = 0;

export async function capturePage(page: Page, opts: CaptureOptions): Promise<PageCapture> {
  const warmStart = Date.now();
  // Before `start`: warming is its own bounded cost and must not eat the
  // capture's budget, nor show up in `durationMs`. No-op unless the run
  // turned warming on for this context (see vitals-warm.ts).
  await warmBeforeCapture(page.context(), opts.url, opts.viewport);
  const start = Date.now();
  const tm: Record<string, number> = { warm: start - warmStart };
  const concurrentAtStart = ++capturesInFlight;
  let scrollTimings: CaptureTimings["scroll"];
  /** Run `fn`, add its wall-clock to stage `name`. A stage hit twice (the two vitals reads) sums. */
  const stage = async <R>(name: string, fn: () => Promise<R>): Promise<R> => {
    const t = Date.now();
    try {
      return await fn();
    } finally {
      tm[name] = (tm[name] ?? 0) + (Date.now() - t);
    }
  };
  const state = attachCollectors(page);
  const readDataLayer = trackPageDataLayer(page);
  // What the skeleton wait before the screenshot may let go of: a placeholder nothing is loading
  // for. Document, script, fetch and XHR only; an image or a beacon still in flight does not
  // resolve a placeholder, and analytics pings are open on most storefronts all the time.
  const inFlight = new Set<Request>();
  const trackable = (r: Request) =>
    ["document", "script", "fetch", "xhr"].includes(r.resourceType());
  const onRequest = (r: Request): void => {
    if (trackable(r)) inFlight.add(r);
  };
  const onRequestDone = (r: Request): void => {
    inFlight.delete(r);
  };
  page.on("request", onRequest);
  page.on("requestfinished", onRequestDone);
  page.on("requestfailed", onRequestDone);
  let permanentSkeletons: string[] = [];
  /** Hard total cap so a single bad page can never hang the whole crawl. */
  // Extra `runs` (issue #179) each cost a full lightweight navigation on top
  // of the base budget — 8s/run is generous headroom for the fast goto +
  // networkidle + vitals read in captureVitalsSample.
  const extraRunsBudgetMs = Math.max(0, (opts.runs ?? 1) - 1) * 8_000;
  const overallBudgetMs = (opts.fast ? 25_000 : 60_000) + extraRunsBudgetMs;
  const deadline = start + overallBudgetMs;
  const remaining = () => Math.max(500, deadline - Date.now());

  // Lock the budget at the outermost level. Every internal step already has
  // its own `Math.min(X, remaining())` timeout, but in practice some
  // Playwright operations can outlive their declared timeout — most commonly
  // `page.evaluate(...)` when the page JS engine is busy running a previously-
  // dispatched evaluate (e.g. scrollFullPage's queued setTimeout chain),
  // `page.waitForLoadState("networkidle")` against a page that never reaches
  // idle (many concurrent deferred fetches), and `page.content()` while the
  // DOM is being mutated by hydration. When any of those misbehave, the
  // function would silently exceed its budget — we've observed 490+ second
  // captures of CMS-heavy pages with 10+ deferred sections in flight.
  //
  // The outer `Promise.race` adds a final 10 second safety margin on top
  // of `overallBudgetMs`. If anything inside takes longer than that, the
  // race returns a partial PageCapture built from whatever the collectors
  // managed to gather, so the rest of the crawl can proceed.
  const buildPartial = (): PageCapture =>
    // A run keeps every capture to its end: the two documents are held compressed (`packed-html.ts`).
    packFields({
      url: opts.url,
      finalUrl,
      status: response?.status() ?? 0,
      viewport: opts.viewport,
      side: opts.side,
      durationMs: Date.now() - start,
      html,
      // page.content() never returns "" for a document that answered (an empty one serializes to
      // `<html><head></head><body></body></html>`), so "" with a status means the read failed, not
      // that the page is empty. Say so, so HTML checks go inconclusive instead of filing the gap.
      ...(!html && (response?.status() ?? 0) > 0 ? { htmlSnapshotFailed: true } : {}),
      vitals: vitals ?? { lcp: null, cls: null, fcp: null, ttfb: null, inp: null },
      vitalsStats,
      vitalsFullPage: vitalsFullPage ?? undefined,
      console: state.console,
      network: state.network,
      screenshotPath: opts.screenshotPath,
      harPath: opts.harPath,
      tracePath: opts.tracePath,
      xRobotsTag,
      ...(redirectChain ? { redirectChain } : {}),
      pairKey: opts.pairKey,
      ...(clickProbe ? { clickProbe } : {}),
      ...(fixedElements ? { fixedElements } : {}),
      ...(consent ? { consent } : {}),
      ...(fontFaces ? { fontFaces } : {}),
      ...(firstViewport ? { firstViewport } : {}),
      ...(serverHtml ? { serverHtml } : {}),
      ...(gateProbe ? { gateProbe } : {}),
      ...(scrollGrowth ? { scrollGrowth } : {}),
      ...(dataLayer ? { dataLayer } : {}),
      timings: {
        stages: { ...tm },
        ...(scrollTimings ? { scroll: scrollTimings } : {}),
        concurrentAtStart,
      },
      ...(response ? { variant: fingerprintVariant(html, response.headers(), cookieNames) } : {}),
    });

  /** A/B cookie candidates the variant fingerprint reads; names only (see variant.ts). */
  let cookieNames: string[] = [];
  let response: Response | null = null;
  let finalUrl = opts.url;
  let xRobotsTag: string | null = null;
  let redirectChain: { url: string; status: number }[] | undefined;
  let vitals: WebVitals | null = null;
  let vitalsStats: WebVitalsStats | undefined;
  let vitalsFullPage: WebVitals | null = null;
  let clickProbe: ClickProbe | undefined;
  let fixedElements: FixedElementsProbe | undefined;
  let consent: PageCapture["consent"];
  let fontFaces: FontFacesProbe | undefined;
  let firstViewport: FirstViewportProbe | undefined;
  let serverHtml: string | null = null;
  let gateProbe: PageCapture["gateProbe"];
  let scrollGrowth: ScrollGrowth | undefined;
  let dataLayer: PageCapture["dataLayer"];
  let html = "";

  /**
   * Read `window.__parity_vitals` off the page. Wrapped in its own race so
   * a wedged `page.evaluate` (previous evaluate still queued — see the
   * scrollFullPage `__name` comment above) can't block past its budget.
   */
  const readVitals = async (): Promise<WebVitals | null> => {
    if (opts.lean) return null;
    dlog(
      opts.side,
      opts.viewport,
      `    capturePage: vitals evaluate (cap=${Math.min(5_000, remaining())}ms)`,
    );
    return (
      (await Promise.race([
        page
          .evaluate(() => (window as unknown as { __parity_vitals?: WebVitals }).__parity_vitals)
          .catch(() => null),
        new Promise<null>((resolve) =>
          setTimeout(() => resolve(null), Math.min(5_000, remaining())),
        ),
      ])) ?? null
    );
  };

  /** One evaluate, raced like `readVitals` so a wedged page cannot eat the budget. */
  const readClickProbeCapped = async (): Promise<ClickProbe | undefined> =>
    response
      ? await Promise.race([
          readClickProbe(page),
          new Promise<undefined>((resolve) =>
            setTimeout(() => resolve(undefined), Math.min(3_000, remaining())),
          ),
        ])
      : undefined;

  /** One evaluate, raced like the click probe. */
  const readFixedElementsCapped = async (): Promise<FixedElementsProbe | undefined> =>
    response
      ? await Promise.race([
          readFixedElements(page),
          new Promise<undefined>((resolve) =>
            setTimeout(() => resolve(undefined), Math.min(3_000, remaining())),
          ),
        ])
      : undefined;

  /** See `CaptureOptions.dismissCookies`. What is fixed to the screen is read again: the frame no longer has the banner. */
  const acceptConsent = async (): Promise<void> => {
    if (!opts.dismissCookies || !response) return;
    const clicked = await acceptCookieBanner(page).catch(() => false);
    if (clicked) consent = { clicked, fixedElements: await readFixedElementsCapped() };
    else consent ??= { clicked };
  };

  /** One evaluate (waits up to 1.5s for fonts.ready inside), raced like the others. */
  const readFontFacesCapped = async (): Promise<FontFacesProbe | undefined> =>
    response
      ? await Promise.race([
          readFontFaces(page),
          new Promise<undefined>((resolve) =>
            setTimeout(() => resolve(undefined), Math.min(4_000, remaining())),
          ),
        ])
      : undefined;

  /** Same race as the click probe; reads the navigation body, so it also needs a live response. */
  const readFirstViewportCapped = async (): Promise<FirstViewportProbe | undefined> =>
    response
      ? await Promise.race([
          readFirstViewportProbe(page, response),
          new Promise<undefined>((resolve) =>
            setTimeout(() => resolve(undefined), Math.min(4_000, remaining())),
          ),
        ])
      : undefined;

  /** Same body as the first-viewport probe reads, kept as it came. */
  const readServerHtmlCapped = async (): Promise<string | null> =>
    response
      ? await Promise.race([
          rawResponse(page, response).catch(() => null),
          new Promise<null>((resolve) =>
            setTimeout(() => resolve(null), Math.min(4_000, remaining())),
          ),
        ])
      : null;

  // Resolve immediately when the browser process dies or the page crashes so
  // the outer race returns a partial capture instead of hanging until the
  // 10s-safety-margin timeout (or indefinitely when the event loop stalls).
  let _resolveDisconnect!: () => void;
  const disconnectPromise = new Promise<void>((r) => {
    _resolveDisconnect = r;
  });
  const browser = page.context().browser();
  const handleBrowserDisconnect = (): void => {
    dlog(opts.side, opts.viewport, "    capturePage: browser disconnected — aborting capture");
    _resolveDisconnect();
  };
  const handlePageCrash = (): void => {
    dlog(opts.side, opts.viewport, "    capturePage: page crashed — aborting capture");
    _resolveDisconnect();
  };
  browser?.on("disconnected", handleBrowserDisconnect);
  page.on("crash", handlePageCrash);

  const inner = async (): Promise<PageCapture> => {
    try {
      dlog(opts.side, opts.viewport, `    capturePage: goto(${opts.url}) start`);
      response = await stage("goto", () =>
        page.goto(opts.url, {
          waitUntil: "domcontentloaded",
          timeout: Math.min(opts.timeoutMs ?? 30_000, remaining()),
        }),
      );
      dlog(
        opts.side,
        opts.viewport,
        `    capturePage: goto done status=${response?.status() ?? "?"} (remaining=${remaining()}ms)`,
      );
      finalUrl = page.url();
      if (response) {
        const headers = response.headers();
        xRobotsTag = headers["x-robots-tag"] ?? null;
        redirectChain = await readRedirectChain(response);
      }
      if (opts.fast) {
        // Fast path: just settle a bit after DOM is ready, no full load wait, no scroll.
        // Issue #55: skip networkidle entirely for dev servers (HMR/SSE keep the
        // network busy forever).
        if (!opts.noNetworkIdle) {
          await stage("networkidle", () =>
            page
              .waitForLoadState("networkidle", { timeout: Math.min(4_000, remaining()) })
              .catch(() => undefined),
          );
        }
        await stage("settle", () =>
          page.waitForTimeout(Math.min(opts.settleMs ?? 1_200, remaining())),
        );
        // Fast path never scrolls, so this is the only read — same scope
        // as the non-fast path's pre-scroll read.
        await stage("probes", async () => {
          vitals = await readVitals();
          clickProbe = await readClickProbeCapped();
          fixedElements = await readFixedElementsCapped();
          fontFaces = await readFontFacesCapped();
          firstViewport = await readFirstViewportCapped();
          serverHtml = await readServerHtmlCapped();
        });
      } else {
        dlog(
          opts.side,
          opts.viewport,
          `    capturePage: waitForLoadState('load') (cap=${Math.min(12_000, remaining())}ms)`,
        );
        await stage("load", () =>
          page
            .waitForLoadState("load", { timeout: Math.min(12_000, remaining()) })
            .catch(() => undefined),
        );
        if (!opts.noNetworkIdle) {
          dlog(
            opts.side,
            opts.viewport,
            `    capturePage: waitForLoadState('networkidle') (cap=${Math.min(6_000, remaining())}ms)`,
          );
          await stage("networkidle", () =>
            page
              .waitForLoadState("networkidle", { timeout: Math.min(6_000, remaining()) })
              .catch(() => undefined),
          );
        }
        dlog(
          opts.side,
          opts.viewport,
          `    capturePage: settle (cap=${Math.min(opts.settleMs ?? 2_000, remaining())}ms)`,
        );
        await stage("settle", () =>
          page.waitForTimeout(Math.min(opts.settleMs ?? 2_000, remaining())),
        );

        // Read LCP/CLS BEFORE the forced full-page autoscroll. Reading
        // after scrollFullPage() (the old behavior) let below-the-fold
        // lazy content the crawler itself dragged into view outscore the
        // real above-the-fold LCP candidate and count its layout shifts
        // toward CLS — neither of which a real first-paint or Lighthouse's
        // fixed-viewport, non-scrolling trace would ever see. Issue #185.
        await stage("probes", async () => {
          vitals = await readVitals();
          // Same point of the capture on both sides: settled, scrolled to the top, and before the
          // autoscroll below, which would move the viewport and any scroll-triggered overlay.
          clickProbe = await readClickProbeCapped();
          fixedElements = await readFixedElementsCapped();
          fontFaces = await readFontFacesCapped();
          firstViewport = await readFirstViewportCapped();
          serverHtml = await readServerHtmlCapped();
        });
        await stage("consent", acceptConsent);

        // Auto-scroll to trigger lazy-loaded content (images, sections, analytics)
        if (opts.scrollToLoad !== false && remaining() > 3_000) {
          // Budget for the scroll itself: 45s OR remaining, whichever is
          // smaller. The new adaptive `scrollFullPage` stops as soon as the
          // page height stabilizes, so on fast pages it exits in 5-10s.
          // We pass the budget INTO the page.evaluate so the inner loop is
          // self-bounded, and ALSO race it externally as a hard safety cap.
          const scrollBudget = Math.min(45_000, remaining());
          dlog(
            opts.side,
            opts.viewport,
            `    capturePage: scrollFullPage start (budget=${scrollBudget}ms, remaining=${remaining()}ms)`,
          );
          const scrollResult = await stage("scroll", () =>
            Promise.race([
              scrollFullPage(page, scrollBudget, opts.lean, opts.scrollDepthViewports).catch(
                (err) => {
                  // Don't swallow — a syntax/reference error inside the browser-
                  // side evaluate would otherwise look indistinguishable from a
                  // legitimate timeout, and that exact bug bit us once already.
                  dlog(
                    opts.side,
                    opts.viewport,
                    `    capturePage: scrollFullPage threw: ${(err as Error).message}`,
                  );
                  return undefined;
                },
              ),
              new Promise<undefined>((resolve) =>
                setTimeout(() => resolve(undefined), scrollBudget + 2_000),
              ),
            ]),
          );
          if (scrollResult) {
            scrollGrowth = scrollResult.growth;
            permanentSkeletons = scrollResult.skeleton?.permanent ?? [];
            scrollTimings = {
              steps: scrollResult.steps,
              durationMs: scrollResult.durationMs,
              skeletonWaitMs: scrollResult.skeleton?.waitMs ?? 0,
              skeletonWaitSteps: scrollResult.skeleton?.waitSteps ?? 0,
              skeletonCapHits: scrollResult.skeleton?.capHits ?? 0,
              skeletonGaveUp: permanentSkeletons.length,
            };
            dlog(
              opts.side,
              opts.viewport,
              `    capturePage: scrollFullPage done steps=${scrollResult.steps} finalHeight=${scrollResult.finalHeight} stable=${scrollResult.stableAtEnd} duration=${scrollResult.durationMs}ms (remaining=${remaining()}ms)`,
            );
          } else {
            dlog(
              opts.side,
              opts.viewport,
              `    capturePage: scrollFullPage timed out at outer race (remaining=${remaining()}ms)`,
            );
          }
          // Post-scroll settle. With the new adaptive scroll already doing
          // inter-step skeleton waits, this is just a small grace period
          // for late analytics pings and trailing image decodes.
          if (!opts.noNetworkIdle && remaining() > 2_000) {
            dlog(
              opts.side,
              opts.viewport,
              `    capturePage: post-scroll networkidle (cap=${Math.min(3_000, remaining())}ms)`,
            );
            await stage("postScroll", () =>
              page
                .waitForLoadState("networkidle", { timeout: Math.min(3_000, remaining()) })
                .catch(() => undefined),
            );
          }
          await stage("postScroll", () =>
            page.waitForTimeout(Math.min(opts.lean ? 200 : 800, remaining())),
          );

          // Second, distinct read: full-page LCP/CLS including whatever
          // the forced scroll dragged into view. Useful as "field-like"
          // CLS (real users do scroll), but kept out of `vitals` so it's
          // never silently diffed 1:1 against Lighthouse. Issue #185.
          vitalsFullPage = await stage("probes", readVitals);
        }
      }
    } catch (err) {
      state.console.push({
        type: "error",
        text: `[navigation-error] ${(err as Error).message}`,
      });
    }

    // Fallback: if navigation threw before either branch above reached its
    // vitals read (e.g. goto() timed out but the page still rendered
    // something), try once more so a slow-but-alive page isn't reported as
    // all-null vitals.
    if (vitals === null) {
      vitals = await readVitals();
    }

    if (opts.lean && response) {
      // After the autoscroll: the height a visitor who scrolled sees, which is what a layout
      // regression changes. Raced like the other reads so a wedged page cannot eat the budget.
      gateProbe = await Promise.race([
        page
          .evaluate(
            // `viewportInteractive`: a header wrapped in a hidden element is still in the DOM, so the
            // page-wide count and the height barely move; what a visitor lost is in the first screen.
            `(() => { var els = document.querySelectorAll(${JSON.stringify(INTERACTIVE_SELECTOR)}); var vh = window.innerHeight; var n = 0; for (var i = 0; i < els.length; i++) { var e = els[i]; if (e.getClientRects().length === 0) continue; var r = e.getBoundingClientRect(); if (r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < vh && !(e.checkVisibility && !e.checkVisibility())) n++; } return { pageHeight: document.documentElement.scrollHeight, interactive: els.length, viewportInteractive: n }; })()`,
          )
          .then((r) => r as NonNullable<PageCapture["gateProbe"]>)
          .catch(() => undefined),
        new Promise<undefined>((resolve) =>
          setTimeout(() => resolve(undefined), Math.min(3_000, remaining())),
        ),
      ]);
    }

    if (!opts.skipScreenshot) {
      // Again: some banners only show after a scroll or a few seconds.
      await stage("consent", acceptConsent);
      // Pin every detected carousel to slide 0 BEFORE the screenshot so
      // prod and cand capture the same frame (issue #22). Race against a
      // 3s cap — if the page's JS queue is wedged, we'd rather take a
      // possibly-mis-framed shot than burn the capture budget here.
      // (cubic review feedback on #32: previous unbounded await could hang.)
      await stage("carousel", () =>
        Promise.race([
          stabilizeCarousels(page).catch(() => undefined),
          new Promise<void>((resolve) => setTimeout(resolve, Math.min(3_000, remaining()))),
        ]),
      );
      // Final safety net: wait for any lingering skeleton placeholders to
      // resolve before the screenshot fires. Budget reduced from 10s to 5s
      // since the adaptive scrollFullPage already does inter-step skeleton
      // waits — by the time we reach this point most pages have already
      // settled. We keep it as a last-resort for sites with skeletons that
      // never enter the viewport (off-screen lazy renders).
      const skeletonBudget = Math.min(5_000, remaining());
      if (skeletonBudget > 500) {
        dlog(
          opts.side,
          opts.viewport,
          `    capturePage: waitForSkeletons (cap=${skeletonBudget}ms, permanent kinds=${permanentSkeletons.length}, in flight=${inFlight.size}: ${[
            ...inFlight,
          ]
            .slice(0, 3)
            .map((r) => r.url().slice(0, 80))
            .join(" ")})`,
        );
        await stage("skeletonFinal", () =>
          Promise.race([
            waitForSkeletonsToResolve(page, skeletonBudget, {
              pending: () => inFlight.size,
            }).catch(() => undefined),
            new Promise<void>((resolve) => setTimeout(resolve, skeletonBudget)),
          ]),
        );
      }
      // Log the final skeleton count right before the screenshot so we can
      // diagnose "page wasn't ready" issues without having to re-run.
      try {
        const skeletonsAtCapture = await page
          .evaluate((sel) => document.querySelectorAll(sel).length, SKELETON_SELECTOR)
          .catch(() => -1);
        dlog(
          opts.side,
          opts.viewport,
          `    capturePage: pre-screenshot skeletons=${skeletonsAtCapture}`,
        );
      } catch {
        /* tolerated */
      }
      dlog(
        opts.side,
        opts.viewport,
        `    capturePage: screenshot start (cap=${Math.min(15_000, remaining())}ms)`,
      );
      await stage("screenshot", () =>
        Promise.race([
          page
            .screenshot({ path: opts.screenshotPath, fullPage: true, animations: "disabled" })
            .catch(() => undefined),
          new Promise<void>((resolve) => setTimeout(resolve, Math.min(15_000, remaining()))),
        ]),
      );
      dlog(opts.side, opts.viewport, "    capturePage: screenshot done");
    }

    dlog(
      opts.side,
      opts.viewport,
      `    capturePage: page.content() (cap=${Math.min(5_000, remaining())}ms)`,
    );
    html = await stage("html", () => snapshotHtml(page, Math.min(5_000, remaining())));
    // Last, so what a section pushes when it scrolls into view is in, and the read moves nothing measured above.
    if (response) dataLayer = await readDataLayer();
    // Fingerprinting is evidence, never a reason to lose the capture: any throw → no cookie signal.
    cookieNames = await Promise.resolve()
      .then(() => page.context().cookies(page.url()))
      .then((cs) => cs.map((c) => c.name))
      .catch(() => []);

    dlog(
      opts.side,
      opts.viewport,
      `    capturePage: flushCollectors (cap=${Math.min(3_000, remaining())}ms)`,
    );
    await stage("flush", () => flushCollectors(state, Math.min(3_000, remaining())));

    const extraRuns = Math.max(0, (opts.runs ?? 1) - 1);
    if (extraRuns > 0 && vitals) {
      dlog(opts.side, opts.viewport, `    capturePage: vitals repeat x${extraRuns} start`);
      const samples: WebVitals[] = [vitals];
      const ctx = page.context();
      for (let i = 0; i < extraRuns && remaining() > 4_000; i++) {
        const sample = await captureVitalsSample(
          opts.newSampleContext,
          ctx,
          opts.url,
          Math.min(10_000, remaining()),
        );
        if (sample) samples.push(sample);
      }
      vitalsStats = aggregateVitalsSamples(samples);
      vitals = {
        lcp: vitalsStats.lcp?.median ?? vitals.lcp,
        cls: vitalsStats.cls?.median ?? vitals.cls,
        fcp: vitalsStats.fcp?.median ?? vitals.fcp,
        ttfb: vitalsStats.ttfb?.median ?? vitals.ttfb,
        inp: vitalsStats.inp?.median ?? vitals.inp,
        // The median mixes samples, so one cache-served sample taints it.
        ...(samples.some((s) => s.ttfbCached) ? { ttfbCached: true } : {}),
      };
      dlog(
        opts.side,
        opts.viewport,
        `    capturePage: vitals repeat done samples=${samples.length}/${opts.runs}`,
      );
    }

    dlog(opts.side, opts.viewport, `    capturePage: inner done total=${Date.now() - start}ms`);
    return buildPartial();
  };

  // Outer hard deadline = budget + 10s safety. If anything still hangs past
  // its declared internal timeout, fall back to a partial capture rather
  // than blocking the whole crawl.
  //
  // disconnectPromise is an additional leg: if the browser process dies
  // mid-capture (crash / OOM kill), the race resolves immediately instead of
  // waiting for the safety-margin timeout or — worse — hanging indefinitely
  // when a wedged CDP socket prevents the event loop from advancing.
  const SAFETY_MARGIN_MS = 10_000;
  const outerDeadlineMs = overallBudgetMs + SAFETY_MARGIN_MS;
  // The timer is cleared once the race settles: left armed, it fired 70s later on every page
  // that finished in time and pushed a bogus `[capture-timeout]` into the capture it had
  // already returned (the console array is shared by reference).
  let outerTimer: ReturnType<typeof setTimeout> | undefined;
  const result = await Promise.race([
    inner(),
    new Promise<PageCapture>((resolve) => {
      outerTimer = setTimeout(() => {
        state.console.push({
          type: "error",
          text: `[capture-timeout] capturePage exceeded ${outerDeadlineMs}ms outer deadline — returning partial capture`,
        });
        resolve(buildPartial());
      }, outerDeadlineMs);
    }),
    disconnectPromise.then((): PageCapture => {
      state.console.push({
        type: "error",
        text: "[browser-disconnected] browser/page crashed — returning partial capture",
      });
      return buildPartial();
    }),
  ]);
  clearTimeout(outerTimer);
  // The capture holds these arrays by reference and the page outlives the capture: a flow that
  // keeps navigating it (the adversarial probes' deliberately malformed `/%00`) would otherwise
  // write ITS 400 and console error into the home's capture, and the audits would file them as
  // the home's own defects.
  state.detach();
  capturesInFlight--;
  page.off("request", onRequest);
  page.off("requestfinished", onRequestDone);
  page.off("requestfailed", onRequestDone);
  browser?.off("disconnected", handleBrowserDisconnect);
  page.off("crash", handlePageCrash);
  return result;
}
