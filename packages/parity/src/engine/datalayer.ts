import type { Browser, BrowserContext, CDPSession, Page } from "playwright";
import { TAG_CONTAINER_GLOBS, isTagContainer } from "../checks/lib/tag-manager.ts";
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
 * Installed by `runFlow` on its context, per step, and by `parity run` on the contexts of its page captures, per page
 * (`trackPageDataLayer`). The analytics sink below is the opposite: it
 * guards EVERY context (`newContext`, the vitals warm-up, probes), because any page that loads
 * the site fires collectors, and none of them may reach the client's analytics.
 */
const RECORDER = `(() => {
  // An ad or widget iframe has its own dataLayer and is not the site's: don't even poll it.
  if (window !== window.top) return;
  // Wall-clock from the monotonic clock, anchored before any site script runs, so a clock step
  // mid-run cannot reorder a push. Node's own monotonic clock is NOT the same scale after a
  // sleep or an NTP step, so the page also sends \`hello\` beacons: Node pairs each with its own
  // clock and translates this page's stamps by the latest offset (see \`installDataLayerRecorder\`).
  const origin = performance.timeOrigin;
  const send = (e) => { try { e.t = origin + performance.now(); window.__parityDlPush(JSON.stringify(e)); } catch (_) {} };
  const hello = () => send({ hello: true });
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
  hello();
  scan();
  setInterval(scan, 50);
  setInterval(hello, 1000);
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
/**
 * ONE list, two views: `ANALYTICS_SINK_URL` (the regex that decides what is answered) and
 * `SINK_PATTERNS` (the coarse CDP globs that decide what is paused) are both generated from it,
 * so a host added or widened here cannot reach one and miss the other. A host that only the regex
 * knew was silently never paused, hence never answered. `[host, path regex, path glob]`.
 */
const SINKS: readonly [host: string, path: string, glob: string][] = [
  ["google-analytics.com", "(?:[a-z0-9-]+/)?(?:g/|j/|r/)?collect", "*collect*"],
  ["analytics.google.com", "(?:[a-z0-9-]+/)?(?:g/|j/|r/)?collect", "*collect*"],
  ["stats.g.doubleclick.net", "(?:[a-z0-9-]+/)?(?:g/|j/|r/)?collect", "*collect*"],
  ["googleadservices.com", "pagead/conversion", "pagead/conversion*"],
  ["google.com", "(?:pagead/1p-)?(?:ccm|rmkt)/collect", "*collect*"],
  ["facebook.com", "tr/?(?:\\?|$)", "tr*"],
  ["analytics.tiktok.com", "api/v\\d/(?:pixel|track)", "api/*"],
  ["ct.pinterest.com", "(?:v3|user)", "*"],
  ["px.ads.linkedin.com", "collect", "collect*"],
  ["bat.bing.com", "action", "action*"],
];

/**
 * Analytics endpoints that RECEIVE events. They are answered with an empty 204 instead of being
 * sent: a QA run must never add pageviews, carts or checkouts to the client's analytics. Loaders
 * (gtm.js, gtag/js, fbevents.js) are untouched, they are what makes the dataLayer work; and the
 * response still fires, so the network capture and `analytics-beacon-parity` still see the call.
 *
 * Answered through a raw CDP `Fetch` session per target, NOT `context.route()`: Playwright's
 * routing switches the HTTP cache off for the whole context, which would skew every vitals /
 * network / cache number. A raw Fetch session only pauses the requests its patterns match.
 */
export const ANALYTICS_SINK_URL = new RegExp(
  SINKS
    // Anchored to the host: a first-party URL carrying a collector URL in its query string
    // (a redirect, a share link) must not be answered 204.
    .map(([host, path]) => `^https?://(?:[^/?#]*\\.)?${host.replaceAll(".", "\\.")}/${path}`)
    .join("|"),
);

/**
 * Coarse CDP URL patterns (glob), a SUPERSET of `ANALYTICS_SINK_URL`: they only decide which
 * requests are paused. The regex decides which of those are answered, so a first-party URL that
 * merely carries a collector URL in its query is paused, then continued untouched. The leading
 * `*` on the host covers subdomains (`a.stats.g.doubleclick.net`) like the regex does.
 */
export const SINK_PATTERNS = SINKS.map(([host, , glob]) => `*://*${host}/${glob}`);

/**
 * The slice of a CDP session this module needs. A Playwright `CDPSession` is one; so is a CHILD
 * target reached through its parent (`childEndpoint`).
 */
type Endpoint = {
  send(method: string, params?: object): Promise<unknown>;
  on(event: string, fn: (params: any) => void): void;
};

const asEndpoint = (cdp: CDPSession): Endpoint => ({
  send: (m, p) => (cdp as any).send(m, p),
  on: (e, f) => (cdp as any).on(e, f),
});

/**
 * A child target over `Target.sendMessageToTarget`. The flat protocol (`flatten: true`) would be
 * simpler, but a Playwright `CDPSession` cannot address a session id it did not create, so the
 * only public way to talk to an iframe or worker target is the older tunnelled mode.
 */
function childEndpoint(
  parent: Endpoint,
  routes: Map<string, (m: any) => void>,
  sessionId: string,
): Endpoint {
  let seq = 0;
  const pending = new Map<number, { ok: (v: unknown) => void; fail: (e: Error) => void }>();
  const handlers = new Map<string, ((p: any) => void)[]>();
  routes.set(sessionId, (m) => {
    if (m.method === "$detached") {
      for (const p of pending.values()) p.fail(new Error("target detached"));
      pending.clear();
    } else if (m.id !== undefined) {
      const p = pending.get(m.id);
      pending.delete(m.id);
      if (m.error) p?.fail(new Error(m.error.message));
      else p?.ok(m.result);
    } else {
      for (const h of handlers.get(m.method) ?? []) h(m.params);
    }
  });
  return {
    send: (method, params) =>
      new Promise((ok, fail) => {
        const id = ++seq;
        pending.set(id, { ok, fail });
        parent
          .send("Target.sendMessageToTarget", {
            sessionId,
            message: JSON.stringify({ id, method, params }),
          })
          .catch(fail);
      }),
    on: (event, fn) => void handlers.set(event, [...(handlers.get(event) ?? []), fn]),
  };
}

/** What a collector is answered instead of being sent (also by `--block-writes`, `write-guard.ts`). */
export function collectorAnswer(headers: Record<string, string>) {
  return {
    responseCode: 204,
    // The collectors are cross-origin and often sent with CORS: a bare 204 would turn
    // into a console error the site never had.
    responseHeaders: [
      { name: "access-control-allow-origin", value: headers.Origin ?? "*" },
      { name: "access-control-allow-credentials", value: "true" },
    ],
  };
}

/** Pause nothing but the collectors (and, with `blockTags`, the tag manager's container, which is aborted), on `ep` and (recursively) on every iframe/worker below it. */
async function sinkEndpoint(ep: Endpoint, blockTags: boolean): Promise<void> {
  const routes = new Map<string, (m: any) => void>();
  ep.on("Fetch.requestPaused", (e) => {
    const done = ANALYTICS_SINK_URL.test(e.request.url)
      ? ep.send("Fetch.fulfillRequest", {
          requestId: e.requestId,
          ...collectorAnswer(e.request.headers),
        })
      : blockTags && isTagContainer(e.request.url)
        ? ep.send("Fetch.failRequest", { requestId: e.requestId, errorReason: "BlockedByClient" })
        : ep.send("Fetch.continueRequest", { requestId: e.requestId });
    done.catch(() => undefined);
  });
  ep.on("Target.receivedMessageFromTarget", (e) =>
    routes.get(e.sessionId)?.(JSON.parse(e.message)),
  );
  ep.on("Target.detachedFromTarget", (e) => {
    routes.get(e.sessionId)?.({ method: "$detached" });
    routes.delete(e.sessionId);
  });
  ep.on("Target.attachedToTarget", (e) => {
    void (async () => {
      const child = childEndpoint(ep, routes, e.sessionId);
      try {
        await sinkEndpoint(child, blockTags);
      } catch {
        // A target that went away mid-setup has nothing to sink.
      } finally {
        // Always resume: a target held on `waitForDebuggerOnStart` hangs its frame forever.
        if (e.waitingForDebugger)
          await child.send("Runtime.runIfWaitingForDebugger").catch(() => {});
      }
    })();
  });
  await ep.send("Fetch.enable", {
    patterns: [...SINK_PATTERNS, ...(blockTags ? TAG_CONTAINER_GLOBS : [])].map((urlPattern) => ({
      urlPattern,
      requestStage: "Request" as const,
    })),
  });
  // Cross-origin iframes (OOPIF) and workers (Partytown) are other targets: each is held until
  // its own Fetch is on, so even its first request is covered.
  await ep
    .send("Target.setAutoAttach", {
      autoAttach: true,
      waitForDebuggerOnStart: true,
      flatten: false,
    })
    .catch(() => {});
}

async function sinkPage(page: Page, blockTags: boolean): Promise<void> {
  try {
    await sinkEndpoint(asEndpoint(await page.context().newCDPSession(page)), blockTags);
  } catch {
    // Best-effort, like `disableHttpCache`: a page that closes mid-setup has nothing to sink.
  }
}

const sunk = new WeakMap<BrowserContext, Promise<void>>();

/**
 * Sink the collectors on every page of `ctx`, current and future. Pages made by `ctx.newPage()`
 * are guarded before the caller can navigate; a popup as soon as Playwright announces it (see the
 * ceiling on `sinkBrowser`). Idempotent; resolves once the pages that exist now are guarded.
 */
export function sinkAnalyticsCollectors(ctx: BrowserContext, blockTags = false): Promise<void> {
  const known = sunk.get(ctx);
  if (known) return known;
  const guarded = new WeakMap<Page, Promise<void>>();
  const guard = (p: Page): Promise<void> => {
    const g = guarded.get(p) ?? sinkPage(p, blockTags);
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
  const ready = Promise.all(ctx.pages().map(guard)).then(() => undefined);
  sunk.set(ctx, ready);
  return ready;
}

/**
 * THE choke point (`launchBrowser` calls it): every context and every `browser.newPage()` of the
 * returned browser is sunk, so no call site has to remember. An opt-in per call site had already
 * missed one (`report/brand.ts`, which loads the client's live site).
 *
 * Ceiling, measured: a popup (`window.open`) is announced to Playwright after Playwright has
 * already resumed it, so requests its first inline script fires in the first milliseconds can
 * leave before `context.on("page")` guards it. A collector loaded by a tag (gtm.js first) is
 * covered. Holding the popup is not possible through Playwright's API: browser-level
 * auto-attach is flat-only, and a second client holding `waitForDebuggerOnStart` is resumed over
 * by Playwright's own `runIfWaitingForDebugger`. Closing it needs our own CDP socket.
 */
export async function sinkBrowser(browser: Browser, blockTags = false): Promise<Browser> {
  const rawNewContext = browser.newContext.bind(browser);
  browser.newContext = (async (o?: Parameters<Browser["newContext"]>[0]) => {
    const ctx = await rawNewContext(o);
    await sinkAnalyticsCollectors(ctx, blockTags);
    return ctx;
  }) as Browser["newContext"];
  const rawNewPage = browser.newPage.bind(browser);
  browser.newPage = (async (o?: Parameters<Browser["newPage"]>[0]) => {
    const page = await rawNewPage(o);
    await sinkAnalyticsCollectors(page.context(), blockTags);
    return page;
  }) as Browser["newPage"];
  return browser;
}

/** Node-side counterpart of the page's stamp: same monotonic-anchored wall clock. */
export const stampNow = (): number => performance.timeOrigin + performance.now();

type Recorded = DataLayerEvent & { t: number };
const buffers = new WeakMap<BrowserContext, Recorded[]>();
/** The same pushes by page: two tabs of one context are two page views. */
const byPage = new WeakMap<Page, DataLayerEvent[]>();

/** Idempotent: a context has one recorder.
 *
 * Each page's stamps are translated onto Node's clock by an offset taken from its latest `hello`
 * beacon (Node's reading minus the page's, so only the beacon's IPC latency is left in it). The
 * two monotonic clocks agree at start and then part ways across a sleep or an NTP step, and a
 * step window cut on Node's clock would otherwise slide off the pushes it should contain.
 */
export async function installDataLayerRecorder(
  ctx: BrowserContext,
  now: () => number = stampNow,
): Promise<void> {
  if (buffers.has(ctx)) return;
  const buf: Recorded[] = [];
  buffers.set(ctx, buf);
  const offsets = new WeakMap<Page, number>();
  await ctx.exposeBinding("__parityDlPush", (source, json: string) => {
    // Main frame only: an ad or widget iframe pushing to its own dataLayer is not the site's.
    if (source.frame !== source.page.mainFrame()) return;
    try {
      const e = JSON.parse(json) as Recorded & { hello?: boolean };
      if (e.hello) {
        offsets.set(source.page, now() - e.t);
        return;
      }
      // No beacon yet (cannot happen: `hello` is the recorder's first message): fall back to arrival.
      buf.push({ ...e, t: e.t + (offsets.get(source.page) ?? now() - e.t) });
      const { t: _t, ...event } = e;
      const pushed = byPage.get(source.page) ?? [];
      pushed.push(event);
      byPage.set(source.page, pushed);
    } catch {}
  });
  await ctx.addInitScript({ content: RECORDER });
}

/** What `page` has pushed until now, with no round-trip: for a reader that has to know it at one moment. */
export const pushesOf = (page: Page): readonly DataLayerEvent[] => byPage.get(page) ?? [];

const FLUSH_TIMEOUT_MS = 3_000;

/**
 * What `page` pushes from now until the returned function is called. Undefined = not recorded: the context has no
 * recorder, or the page could not be asked whether all of it arrived. `[]` = recorded, and nothing was pushed (no
 * `dataLayer` included). The two must not be confused: an empty list is what makes "production pushes nothing" true.
 */
export function trackPageDataLayer(page: Page): () => Promise<DataLayerEvent[] | undefined> {
  if (!buffers.has(page.context())) return async () => undefined;
  const from = byPage.get(page)?.length ?? 0;
  return async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const scanned = await Promise.race([
      page
        .evaluate(() => {
          const scan = (window as unknown as { __parityDlScan?: () => void }).__parityDlScan;
          scan?.();
          return scan !== undefined;
        })
        .catch(() => false),
      new Promise<false>((r) => {
        timer = setTimeout(() => r(false), FLUSH_TIMEOUT_MS);
      }),
    ]);
    clearTimeout(timer);
    return scanned ? (byPage.get(page) ?? []).slice(from) : undefined;
  };
}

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
        // The step's own window (by index) first, closed or not; otherwise a CLOSED same-name one,
        // never an unclosed stranger (its end event never came, it belongs to some other step).
        // Whatever matches is marked used, so an unclosed window cannot be matched twice.
        const cands = windows.filter((x) => !x.used && x.name === s.name);
        const w = cands.find((x) => x.index === s.step) ?? cands.find((x) => x.to !== undefined);
        if (!w) continue;
        w.used = true;
        if (w.to === undefined) continue;
        const { from, to } = w;
        const ev = buf
          .filter((e) => e.t >= from && e.t < to)
          .map(({ t: _t, ...rest }) => rest as DataLayerEvent);
        if (ev.length > 0) s.dataLayer = ev;
      }
    },
  };
}
