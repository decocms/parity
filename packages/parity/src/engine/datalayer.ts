import type { BrowserContext } from "playwright";
import type { DataLayerEvent } from "../types/schema.ts";
import type { StepProgressEvent } from "./flows/shared.ts";

/**
 * dataLayer recorder (#501). Pushes are observed in the page and reported to Node through a
 * context binding, because the page's own copy dies on every navigation and a flow step often
 * navigates. Only SHAPES leave the page (see `DataLayerEvent`): event names and key sets, never a
 * price, id or email.
 *
 * The array is hooked through a `window.dataLayer` accessor, not by creating it: a site with no
 * dataLayer must stay without one, so "no dataLayer on either side" is observable (the check
 * skips) and the recorder never fakes an instrumented page. GTM replaces `push` after it loads
 * but keeps and calls the previous one, which is ours.
 */
const RECORDER = `(() => {
  const send = (e) => { try { window.__parityDlPush(JSON.stringify(e)); } catch (_) {} };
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
  const hook = (arr) => {
    if (!Array.isArray(arr) || arr.__parityDl) return arr;
    Object.defineProperty(arr, "__parityDl", { value: true });
    for (const it of arr.slice()) { const s = shape(it); if (s) send(s); }
    const orig = arr.push;
    arr.push = function () {
      for (const a of arguments) { try { const s = shape(a); if (s) send(s); } catch (_) {} }
      return orig.apply(this, arguments);
    };
    return arr;
  };
  let cur = window.dataLayer;
  hook(cur);
  Object.defineProperty(window, "dataLayer", {
    configurable: true,
    get: () => cur,
    set: (v) => { cur = hook(v); },
  });
})();`;

/**
 * Analytics endpoints that RECEIVE events. They are answered with an empty 204 instead of being
 * sent: a QA run must never add pageviews, carts or checkouts to the client's analytics. Loaders
 * (gtm.js, gtag/js, fbevents.js) are untouched, they are what makes the dataLayer work; and the
 * response still fires, so the network capture and `analytics-beacon-parity` still see the call.
 */
export const ANALYTICS_SINK_URL =
  /(?:google-analytics\.com|analytics\.google\.com|stats\.g\.doubleclick\.net)\/(?:[a-z0-9-]+\/)?(?:g\/|j\/|r\/)?collect|googleadservices\.com\/pagead\/conversion|google\.com\/(?:pagead\/1p-)?(?:ccm|rmkt)\/collect|(?:www\.)?facebook\.com\/tr\/?(?:\?|$)|analytics\.tiktok\.com\/api\/v\d\/(?:pixel|track)|ct\.pinterest\.com\/(?:v3|user)|px\.ads\.linkedin\.com\/collect|bat\.bing\.com\/action/;

const buffers = new WeakMap<BrowserContext, DataLayerEvent[]>();

export async function installDataLayerRecorder(ctx: BrowserContext): Promise<void> {
  const buf: DataLayerEvent[] = [];
  buffers.set(ctx, buf);
  await ctx.exposeBinding("__parityDlPush", (_src, json: string) => {
    try {
      buf.push(JSON.parse(json) as DataLayerEvent);
    } catch {}
  });
  await ctx.addInitScript({ content: RECORDER });
  await ctx.route(ANALYTICS_SINK_URL, (route) => route.fulfill({ status: 204, body: "" }));
}

/** Step name -> pushes seen between that step's start and end events. */
export const stepEvents = new WeakMap<object, Map<string, DataLayerEvent[]>>();

export function trackStepDataLayer(ctx: BrowserContext) {
  const byStep = new Map<string, DataLayerEvent[]>();
  const starts = new Map<string, number>();
  return {
    byStep,
    onStep(e: StepProgressEvent): void {
      const buf = buffers.get(ctx);
      if (!buf) return;
      if (e.phase === "start") starts.set(e.name, buf.length);
      else if (starts.has(e.name) && !byStep.has(e.name)) byStep.set(e.name, buf.slice(starts.get(e.name)));
    },
  };
}
