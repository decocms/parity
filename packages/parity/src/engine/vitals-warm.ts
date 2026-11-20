import type { BrowserContext } from "playwright";
import type { Viewport } from "../types/schema.ts";
import { VIEWPORT_PRESETS, contextPinHeaders } from "./browser.ts";
import { sinkAnalyticsCollectors } from "./datalayer.ts";

/**
 * Pre-measurement warm-up for Web Vitals and CLS (the "cold first hit" problem).
 *
 * Every route's first visit is cold server-side: the worker renders from
 * scratch, upstream APIs are hit for the first time, and the deferred-section
 * fetches (`/deco/render?…`) and loader invokes the page makes after
 * hydration are cold too. Prod and cand are separate hosts — separate cache
 * keys — so whichever side happens to be the first visitor of a route pays
 * for it, and the comparison measures cache state, not code. Seen live on a
 * run where prod's domain pointed at the very same deployment as cand: same
 * code, same origin, and still TTFB 1818ms vs 3720ms and LCP +648ms on one
 * route; on a PDP, the cold load's deferred section landed at ~1.2s and
 * shifted the layout (CLS 0.82 on the first cand load, 0 on the next two).
 *
 * So before the measured navigation each side's URL is loaded the same number
 * of times in a throwaway page. A document-only fetch is not enough: it warms
 * the HTML but not the deferred-section and invoke requests the page fires
 * once it runs, which is exactly where the late layout shift comes from. The
 * throwaway page lives in its OWN context: sharing the measurement's context
 * would hand it a warm browser HTTP cache (and any cookie the warm load set),
 * turning a first visit into a repeat one. `--bypass-cache` asks for the cold
 * number on purpose and turns this off; `--no-warm` turns it off by hand.
 */
export const VITALS_WARM_LOADS = 1;
/**
 * Per-load cap. Stopping the page does not stop the server: a render still in
 * flight when the cap fires usually lands in the cache anyway.
 */
export const VITALS_WARM_TIMEOUT_MS = 15_000;
/** How long after DOMContentLoaded the warm page may wait for hydration's requests. */
const VITALS_WARM_IDLE_MS = 3_000;

export interface VitalsWarmStats {
  /** Captures that were warmed before their measured navigation. */
  pages: number;
  /** Throwaway loads done (pages × loads per page). */
  loads: number;
  /** Loads that errored or timed out — the capture still runs. */
  failed: number;
  /** Wall-clock spent warming, summed across captures (they overlap). */
  totalMs: number;
}

export interface VitalsWarmConfig {
  loads: number;
  stats: VitalsWarmStats;
}

/**
 * Whether a run warms, and if not why. Lives here, not inline in run.ts, so
 * the "skipped under --bypass-cache" rule is testable: a warm load under
 * bypass-cache would fill the cache the user asked to measure cold.
 */
export function resolveVitalsWarm(opts: {
  bypassCache?: boolean;
  warm?: boolean;
}): { loads: number; skippedReason?: "bypass-cache" | "no-warm" } {
  if (opts.bypassCache) return { loads: 0, skippedReason: "bypass-cache" };
  if (opts.warm === false) return { loads: 0, skippedReason: "no-warm" };
  return { loads: VITALS_WARM_LOADS };
}

export function newVitalsWarmStats(): VitalsWarmStats {
  return { pages: 0, loads: 0, failed: 0, totalMs: 0 };
}

// Context-level, like `noCache`: every flow builds its own capturePage call,
// so a per-capture option would have to be threaded through ~25 call sites,
// and one missed site is a side measured cold while the other is warm.
const warmByContext = new WeakMap<BrowserContext, VitalsWarmConfig>();

export function setVitalsWarm(ctx: BrowserContext, cfg: VitalsWarmConfig | undefined): void {
  if (cfg && cfg.loads > 0) warmByContext.set(ctx, cfg);
}

/**
 * Load `url` `cfg.loads` times in a throwaway context with the measurement's
 * device preset (the edge segments its cache by UA) and its cookies (a cookie
 * can select a different variant). Sequential: a second load must see what
 * the first one filled. A no-op unless `ctx` was created with warming on.
 */
export async function warmBeforeCapture(
  ctx: BrowserContext,
  url: string,
  viewport: Viewport,
): Promise<void> {
  const cfg = warmByContext.get(ctx);
  const browser = ctx.browser();
  if (!cfg || !browser) return;
  const start = Date.now();
  const cookies = await ctx.cookies(url).catch(() => []);
  // A pin header selects the variant just like a cookie does: warming without
  // it fills the cache of the variant the measurement will NOT be served.
  const headers = contextPinHeaders(ctx);
  for (let i = 0; i < cfg.loads; i++) {
    cfg.stats.loads++;
    const deadline = Date.now() + VITALS_WARM_TIMEOUT_MS;
    let warm: BrowserContext | undefined;
    try {
      warm = await browser.newContext({
        ...VIEWPORT_PRESETS[viewport],
        ignoreHTTPSErrors: true,
        extraHTTPHeaders: headers,
      });
      sinkAnalyticsCollectors(warm);
      if (cookies.length > 0) await warm.addCookies(cookies);
      const page = await warm.newPage();
      // Not `load`: third-party tags hold it back past 15s on real stores (a
      // first version waited for it and 34 of 38 warm loads timed out, at
      // ~14s each). The server-side caches only need the document plus the
      // requests hydration fires — deferred sections and loader invokes went
      // out ~0.4–0.7s after the document finished on the PDP that motivated this.
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: VITALS_WARM_TIMEOUT_MS });
      // Trackers keep some sites from ever reaching networkidle, hence the cap.
      await page
        .waitForLoadState("networkidle", {
          timeout: Math.max(500, Math.min(VITALS_WARM_IDLE_MS, deadline - Date.now())),
        })
        .catch(() => undefined);
    } catch {
      cfg.stats.failed++;
    } finally {
      await warm?.close().catch(() => undefined);
    }
  }
  cfg.stats.pages++;
  cfg.stats.totalMs += Date.now() - start;
}
