import type { BrowserContext, Page } from "playwright";
import type { DataLayerEvent, StepCapture } from "../types/schema.ts";
import type { StepProgressEvent } from "./flows/shared.ts";

/**
 * dataLayer recorder (#501). Pushes are observed in the page and reported to Node through a
 * context binding, because the page's own copy dies on every navigation and a flow step often
 * navigates. Only SHAPES leave the page (see `DataLayerEvent`): event names and key sets, never a
 * price, id or email.
 *
 * The recorder never creates or defines `window.dataLayer`: a site with no dataLayer must stay
 * without one, so "no dataLayer on either side" is observable (the check skips) and the recorder
 * never fakes an instrumented page. It hooks the array when the site assigns one. GTM replaces
 * `push` after it loads but keeps and calls the previous one, which is ours.
 *
 * Installed by `runFlow` on the FLOW context only. The analytics sink below is the opposite: it
 * guards EVERY context (`newContext`, the vitals warm-up, probes), because any page that loads
 * the site fires collectors, and none of them may reach the client's analytics.
 */
const RECORDER = `(() => {
  // An ad or widget iframe has its own dataLayer and is not the site's: don't even poll it.
  if (window !== window.top) return;
  // Wall-clock from the monotonic clock, anchored before any site script runs, so the page and
  // Node (\`stampNow\`) read the same scale and a clock step mid-run cannot reorder a push.
  const origin = performance.timeOrigin;
  const send = (e) => { try { e.t = origin + performance.now(); window.__parityDlPush(JSON.stringify(e)); } catch (_) {} };
  const keysOf = (o) => (o && typeof o === "object" ? Object.keys(o).sort() : []);
  const shape = (arg) => {
    let name, payload;
    if (arg && typeof arg === "object" && arg[0] === "event" && typeof arg[1] === "string") {
      name = arg[1]; payload = arg[2]; // gtag('event', name, params)
    } else if (arg && typeof arg === "object" && typeof arg.event === "string") {
      name = arg.event; payload = arg;
    } else return null;
    if (name.startsWith("gtm.")) return null; // GTM's own lifecycle, not the site's events
    const out = { event: name, keys: keysOf(payload).filter((k) => k !== "event") };
    const ec = payload && (payload.ecommerce || (payload.items ? payload : null));
    if (ec && typeof ec === "object") {
      const items = Array.isArray(ec.items) ? ec.items : [];
      const ik = new Set();
      for (const it of items) for (const k of keysOf(it)) ik.add(k);
      out.ecommerce = {
        keys: keysOf(ec), itemCount: items.length, itemKeys: [...ik].sort(),
        currency: typeof ec.currency === "string" && ec.currency !== "",
        value: ec.value !== undefined && ec.value !== null,
      };
    }
    return out;
  };
  // Entries already reported, by identity: a site doing \`dataLayer = dataLayer.slice()\` hands us a
  // new array holding the SAME entry objects, and those must not be replayed as new pushes.
  // Only the REPLAY of an array found on hook consults it: a live push is always an event, and a
  // site that pushes one object twice fired it twice.
  const seen = new WeakSet();
  const report = (it, live) => {
    if (!it || typeof it !== "object" || (!live && seen.has(it))) return;
    seen.add(it);
    const s = shape(it);
    if (s) send(s);
  };
  const hook = (arr) => {
    if (!Array.isArray(arr) || arr.__parityDl) return;
    Object.defineProperty(arr, "__parityDl", { value: true });
    for (const it of arr.slice()) { try { report(it); } catch (_) {} }
    const orig = arr.push;
    arr.push = function () {
      for (const a of arguments) { try { report(a, true); } catch (_) {} }
      return orig.apply(this, arguments);
    };
  };
  // Polled, not an accessor on window: ANY accessor makes \`'dataLayer' in window\` true on a site
  // that has none, and "no dataLayer on either side" must stay observable (the check skips).
  // Ceiling: a push made and replaced between two scans is replayed late, so its timestamp is
  // the scan's. \`__parityDlScan\` lets the flush force a scan before step windows are cut.
  let last;
  const scan = () => { try { const a = window.dataLayer; if (a !== last) { last = a; hook(a); } } catch (_) {} };
  window.__parityDlScan = scan;
  scan();
  setInterval(scan, 50);
})();`;

/**
 * Analytics endpoints that RECEIVE events. They are answered with an empty 204 instead of being
 * sent: a QA run must never add pageviews, carts or checkouts to the client's analytics. Loaders
 * (gtm.js, gtag/js, fbevents.js) are untouched, they are what makes the dataLayer work; and the
 * response still fires, so the network capture and `analytics-beacon-parity` still see the call.
 *
 * Answered through a raw CDP `Fetch` session per page, NOT `context.route()`: Playwright's routing
 * switches the HTTP cache off for the whole context, which would skew every vitals / network /
 * cache number. A raw Fetch session only pauses the requests its patterns match.
 */
export const ANALYTICS_SINK_URL = new RegExp(
  [
    "(?:google-analytics\\.com|analytics\\.google\\.com|stats\\.g\\.doubleclick\\.net)/(?:[a-z0-9-]+/)?(?:g/|j/|r/)?collect",
    "googleadservices\\.com/pagead/conversion",
    "google\\.com/(?:pagead/1p-)?(?:ccm|rmkt)/collect",
    "facebook\\.com/tr/?(?:\\?|$)",
    "analytics\\.tiktok\\.com/api/v\\d/(?:pixel|track)",
    "ct\\.pinterest\\.com/(?:v3|user)",
    "px\\.ads\\.linkedin\\.com/collect",
    "bat\\.bing\\.com/action",
  ]
    // Anchored to the host: a first-party URL carrying a collector URL in its query string
    // (a redirect, a share link) must not be answered 204.
    .map((p) => `^https?://(?:[^/?#]*\\.)?${p}`)
    .join("|"),
);

/**
 * Coarse CDP URL patterns (glob), a SUPERSET of `ANALYTICS_SINK_URL`: they only decide which
 * requests are paused. The regex decides which of those are answered, so a first-party URL that
 * merely carries a collector URL in its query is paused, then continued untouched.
 */
const SINK_PATTERNS = [
  "*://*google-analytics.com/*collect*",
  "*://analytics.google.com/*collect*",
  "*://stats.g.doubleclick.net/*collect*",
  "*://*googleadservices.com/pagead/conversion*",
  "*://*google.com/*collect*",
  "*://*facebook.com/tr*",
  "*://analytics.tiktok.com/api/*",
  "*://ct.pinterest.com/*",
  "*://px.ads.linkedin.com/collect*",
  "*://bat.bing.com/action*",
];

async function sinkPage(page: Page): Promise<void> {
  try {
    const cdp = await page.context().newCDPSession(page);
    cdp.on("Fetch.requestPaused", (e) => {
      const done = ANALYTICS_SINK_URL.test(e.request.url)
        ? cdp.send("Fetch.fulfillRequest", {
            requestId: e.requestId,
            responseCode: 204,
            // The collectors are cross-origin and often sent with CORS: a bare 204 would turn
            // into a console error the site never had.
            responseHeaders: [
              { name: "access-control-allow-origin", value: e.request.headers.Origin ?? "*" },
              { name: "access-control-allow-credentials", value: "true" },
            ],
          })
        : cdp.send("Fetch.continueRequest", { requestId: e.requestId });
      done.catch(() => undefined);
    });
    await cdp.send("Fetch.enable", {
      patterns: SINK_PATTERNS.map((urlPattern) => ({ urlPattern, requestStage: "Request" as const })),
    });
  } catch {
    // Best-effort, like `disableHttpCache`: a page that closes mid-setup has nothing to sink.
  }
}

/**
 * Sink the collectors on every page of `ctx`, current and future. Pages made by `ctx.newPage()`
 * are guarded before the caller can navigate; a popup (`window.open`) is guarded as soon as it is
 * announced, which can lose a race with its first request. Ceiling: requests from cross-origin
 * iframes and workers belong to other CDP targets and are not covered.
 */
export function sinkAnalyticsCollectors(ctx: BrowserContext): void {
  const guarded = new WeakMap<Page, Promise<void>>();
  const guard = (p: Page): Promise<void> => {
    const known = guarded.get(p);
    if (known) return known;
    const g = sinkPage(p);
    guarded.set(p, g);
    return g;
  };
  const rawNewPage = ctx.newPage.bind(ctx);
  ctx.newPage = (async () => {
    const page = await rawNewPage();
    await guard(page);
    return page;
  }) as BrowserContext["newPage"];
  ctx.on("page", (p) => void guard(p));
  for (const p of ctx.pages()) void guard(p);
}

/** Node-side counterpart of the page's stamp: same monotonic-anchored wall clock. */
export const stampNow = (): number => performance.timeOrigin + performance.now();

type Recorded = DataLayerEvent & { t: number };
const buffers = new WeakMap<BrowserContext, Recorded[]>();

/** Idempotent; called by `runFlow` for its own context. */
export async function installDataLayerRecorder(ctx: BrowserContext): Promise<void> {
  if (buffers.has(ctx)) return;
  const buf: Recorded[] = [];
  buffers.set(ctx, buf);
  await ctx.exposeBinding("__parityDlPush", (source, json: string) => {
    // Main frame only: an ad or widget iframe pushing to its own dataLayer is not the site's.
    if (source.frame !== source.page.mainFrame()) return;
    try {
      buf.push(JSON.parse(json) as Recorded);
    } catch {}
  });
  await ctx.addInitScript({ content: RECORDER });
}

const FLUSH_TIMEOUT_MS = 3_000;

/**
 * Pushes cross an async binding while step ends are signalled synchronously, so a slice cut at
 * step end would lose late pushes or hand them to the next step. Events carry the page's own
 * timestamp instead and are assigned to step windows once, after a flush.
 *
 * Windows are half-open `[from, to)` so a push on the boundary belongs to exactly one step, and
 * are kept per start event (not per name): a flow that repeats a step name gets one window each.
 */
export function trackStepDataLayer(ctx: BrowserContext, now: () => number = stampNow) {
  type Win = { index: number; name: string; from: number; to?: number; used?: boolean };
  const windows: Win[] = [];
  return {
    onStep(e: StepProgressEvent): void {
      if (e.phase === "start") {
        windows.push({ index: e.index, name: e.name, from: now() });
        return;
      }
      const open = [...windows].reverse().find((w) => w.name === e.name && w.to === undefined);
      if (open) open.to = now();
    },
    /** Whether the flow emitted any step event: one that did not cannot be attributed per step. */
    get covered(): boolean {
      return windows.length > 0;
    },
    /** Force a scan on every open page and round-trip, so in-flight pushes have been delivered. */
    async flush(): Promise<void> {
      const scans = Promise.all(
        ctx
          .pages()
          .map((p) =>
            p
              .evaluate(() =>
                (window as unknown as { __parityDlScan?: () => void }).__parityDlScan?.(),
              )
              .catch(() => undefined),
          ),
      );
      // A page wedged in a long task would otherwise hold the whole run past the flow deadline.
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        scans,
        new Promise<void>((r) => {
          timer = setTimeout(r, FLUSH_TIMEOUT_MS);
        }),
      ]);
      clearTimeout(timer);
    },
    attach(steps: StepCapture[]): void {
      const buf = buffers.get(ctx) ?? [];
      for (const s of steps) {
        if (s.dataLayer) continue;
        // Index first, name as the fallback for flows whose event index is not `StepCapture.step`.
        const w =
          windows.find((x) => !x.used && x.index === s.step && x.name === s.name) ??
          windows.find((x) => !x.used && x.name === s.name);
        if (!w || w.to === undefined) continue;
        w.used = true;
        const { from, to } = w;
        const ev = buf
          .filter((e) => e.t >= from && e.t < to)
          .map(({ t: _t, ...rest }) => rest as DataLayerEvent);
        if (ev.length > 0) s.dataLayer = ev;
      }
    },
  };
}
