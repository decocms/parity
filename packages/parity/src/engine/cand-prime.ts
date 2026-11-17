import type { Browser } from "playwright";
import type { PageCapture, Side, Viewport } from "../types/schema.ts";
import { isLocalhost } from "../util/localhost.ts";
import { newContext } from "./browser.ts";
import type { CandProbe } from "./cand-health.ts";

/**
 * Priming a local dev candidate (a Vite-style server compiles each route and
 * its client modules on its FIRST request).
 *
 * The capture passes run 4 browser contexts at once, and the existing vitals
 * warm-up runs inside each of them, so a cold route is first requested by
 * several loads at the same time. A dev server serialises those compiles and
 * every one of them outlives its cap: in a pilot, 18 of 22 candidate captures
 * ended status 0 at ~30s while `curl` answered every route in ~10ms once it
 * had been requested once. The warm-up failed the same way for the same reason
 * — it IS a concurrent first load.
 *
 * So, before the passes, each distinct candidate URL is requested once, one at
 * a time, in a real page (client bundles compile on the browser's follow-up
 * requests, which a plain fetch never makes). Nothing is measured. Everything
 * here that is a decision is a pure function so it can be tested without a
 * browser; `primeCandUrls` is the only part that touches one.
 */

/** Per-URL cap: a cold compile of a big route is slow, and nothing else is waiting on it. */
export const PRIME_TIMEOUT_MS = 90_000;
/** After `domcontentloaded`, how long to let the page's own module requests land. */
const PRIME_LOAD_MS = 10_000;

/**
 * Candidate URLs a priming pass should request, in order. Empty for anything
 * but a local candidate: a remote candidate is a deployed build with nothing to
 * compile, and priming it would only add load and fill caches the run measures.
 */
export function planCandPrime(
  candBase: string,
  paths: readonly string[],
  alreadyPrimed: ReadonlySet<string>,
): string[] {
  if (!isLocalhost(candBase)) return [];
  const out: string[] = [];
  const seen = new Set(alreadyPrimed);
  for (const p of paths) {
    let url: string;
    try {
      url = new URL(p, candBase).toString();
    } catch {
      continue;
    }
    if (seen.has(url)) continue;
    seen.add(url);
    out.push(url);
  }
  return out;
}

export interface PrimeResult {
  attempted: number;
  /** URLs whose load errored or timed out; the run continues without them primed. */
  failed: string[];
  totalMs: number;
}

/**
 * Run `prime` over `urls` strictly one after another. Sequential is the point:
 * the failure being avoided is concurrent cold compiles. `primed` is updated
 * as it goes, so a URL that failed is not retried by a later pass's priming
 * (it already had its generous attempt).
 */
export async function primeSequentially(
  urls: readonly string[],
  primed: Set<string>,
  prime: (url: string) => Promise<boolean>,
): Promise<PrimeResult> {
  const start = Date.now();
  const failed: string[] = [];
  for (const url of urls) {
    primed.add(url);
    const ok = await prime(url).catch(() => false);
    if (!ok) failed.push(url);
  }
  return { attempted: urls.length, failed, totalMs: Date.now() - start };
}

/** Load each URL once in a real page of a throwaway context; true when the document answered. */
export async function primeCandUrls(
  browser: Browser,
  urls: readonly string[],
  primed: Set<string>,
  ctxOpts: {
    viewport: Viewport;
    cookies?: Parameters<typeof newContext>[1]["cookies"];
    headers?: Record<string, string>;
  },
  /** Filled with what each primed document answered: the baseline `engine/cand-health.ts` compares against. */
  baselines?: Map<string, CandProbe>,
): Promise<PrimeResult> {
  if (urls.length === 0) return { attempted: 0, failed: [], totalMs: 0 };
  const ctx = await newContext(browser, { cohortCookieValue: "control", ...ctxOpts });
  try {
    return await primeSequentially(urls, primed, async (url) => {
      const page = await ctx.newPage();
      try {
        // Any HTTP answer is a compiled route (a 404 page is compiled too);
        // only "never answered" counts as a failed prime.
        const t = Date.now();
        const res = await page.goto(url, { waitUntil: "domcontentloaded", timeout: PRIME_TIMEOUT_MS });
        if (baselines && res) {
          const bytes = await res.body().then((b) => b.byteLength, () => null);
          baselines.set(url, { url, status: res.status(), bytes, ms: Date.now() - t });
        }
        // Not networkidle: HMR keeps a dev server's network busy forever (issue #55).
        await page.waitForLoadState("load", { timeout: PRIME_LOAD_MS }).catch(() => undefined);
        return true;
      } finally {
        await page.close().catch(() => undefined);
      }
    });
  } finally {
    await ctx.close().catch(() => undefined);
  }
}

/**
 * Whether a capture is worth one more attempt: cand only, local dev server
 * only, and only when nothing answered (status 0 — a navigation timeout — or
 * no capture at all). A 404 or 500 is an answer, not a failure to load, and
 * retrying it would only hide a real defect. A capture already retried is never
 * selected again, so the retry happens at most once.
 */
export function needsRetry(
  side: Side,
  candUrl: string,
  cap: Pick<PageCapture, "status" | "retried"> | undefined,
): boolean {
  if (side !== "cand" || !isLocalhost(candUrl)) return false;
  if (!cap) return true;
  return cap.status === 0 && !cap.retried;
}

/** Share of failed warm-up/priming loads above which the candidate is called cold or unhealthy. */
const COLD_SHARE = 0.25;

/**
 * More than a quarter of the loads failing, and at least two of them: one
 * flaky load is noise, two failures out of two is a server that is not
 * answering.
 */
export function isColdCandidate(loads: { total: number; failed: number }): boolean {
  return loads.failed >= 2 && loads.failed / loads.total > COLD_SHARE;
}
