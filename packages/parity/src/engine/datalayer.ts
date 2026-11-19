import type { BrowserContext } from "playwright";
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
 * Installed by `runFlow` on the FLOW context only, never by `newContext`: `context.route()`
 * (the analytics sink below) disables Chromium's HTTP cache for the whole context, which would
 * skew every vitals / network / cache number measured in the contexts that share `newContext`.
 */
const RECORDER = `(() => {
  const send = (e) => { try { e.t = Date.now(); window.__parityDlPush(JSON.stringify(e)); } catch (_) {} };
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
  const seen = new WeakSet();
  const report = (it) => {
    if (!it || typeof it !== "object" || seen.has(it)) return;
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
      for (const a of arguments) { try { report(a); } catch (_) {} }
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
  await ctx.route(ANALYTICS_SINK_URL, (route) => route.fulfill({ status: 204, body: "" }));
}

/**
 * Pushes cross an async binding while step ends are signalled synchronously, so a slice cut at
 * step end would lose late pushes or hand them to the next step. Events carry the page's own
 * timestamp instead and are assigned to step windows once, after a flush.
 */
export function trackStepDataLayer(ctx: BrowserContext) {
  const windows = new Map<string, { from: number; to?: number }>();
  return {
    onStep(e: StepProgressEvent): void {
      const w = windows.get(e.name);
      if (e.phase === "start") windows.set(e.name, { from: Date.now() });
      else if (w && w.to === undefined) w.to = Date.now();
    },
    /** Force a scan on every open page and round-trip, so in-flight pushes have been delivered. */
    async flush(): Promise<void> {
      await Promise.all(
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
    },
    attach(steps: StepCapture[]): void {
      const buf = buffers.get(ctx) ?? [];
      for (const s of steps) {
        const w = windows.get(s.name);
        if (!w || w.to === undefined || s.dataLayer) continue;
        const to = w.to;
        const ev = buf
          .filter((e) => e.t >= w.from && e.t <= to)
          .map(({ t: _t, ...rest }) => rest as DataLayerEvent);
        if (ev.length > 0) s.dataLayer = ev;
      }
    },
  };
}
