/**
 * Browser memory of one page (#1069): what an optimize run inventories next to Lighthouse, and what its gate judges.
 *
 * What holds:
 *   - Each reading is a FRESH context, as `--runs` vitals samples are: a second load in one context would read a warm
 *     heap. The page loads, settles, and the CDP session forces a garbage collection before reading, so the number is
 *     what the page keeps, not what it has not freed yet: `Runtime.getHeapUsage` (the page's JS heap) and
 *     `Memory.getDOMCounters` (DOM nodes, event listeners).
 *   - Growth is read after leaving and coming back `cycles` times IN THE SAME DOCUMENT, counted after one warm-up
 *     cycle: a click on a real same-site link, then `history.back()`. A click, not a made-up `popstate`: Next's router
 *     ignores an entry it did not push, so the page would never leave and a leak would read as zero. A page whose
 *     links load a new document (no client-side router), or with no link to leave by, has no growth to read, and says
 *     so; it is never a zero.
 *   - At least two readings: one has no spread, so it can never tell a change from noise. A page that did not load is
 *     not a reading. Fewer than two leave `settled` and `growth` null with the reason.
 *   - A difference counts only when the two bands (median ± spread) do not overlap, i.e. beyond the two spreads
 *     ADDED, and beyond `MEMORY_FLOOR`. Beyond the larger spread alone is not enough: two loads of one noisy page,
 *     three readings each, land in disjoint ranges about one time in ten (measured here, a real false positive), and
 *     the overlap rule with five readings brings that under one in a thousand. The floor: nodes and listeners often
 *     read identically every time (spread 0), and two more nodes are not a gain.
 */
import type { BrowserContext, Page } from "playwright";
import type { MemoryReading, MemoryStat } from "../types/schema.ts";
import { median } from "./benchmark.ts";

export const MEMORY_CYCLES = 3;
/** The fewest readings `parity vitals --memory` takes, whatever `--runs` says: see the header for why five. */
export const MEMORY_MIN_READINGS = 5;
/**
 * PROVISIONAL (#1069): the smallest move that counts, even outside the spread. 256 KB of heap is about what two
 * collections of an idle storefront page differ by; nodes and listeners are counts, where a handful is a re-render.
 */
export const MEMORY_FLOOR = { heap: 256 * 1024, nodes: 50, listeners: 5 } as const;
export type MemoryMetric = keyof typeof MEMORY_FLOOR;
const METRICS = Object.keys(MEMORY_FLOOR) as MemoryMetric[];

type Sample = Record<MemoryMetric, number>;

async function sample(page: Page): Promise<Sample> {
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send("HeapProfiler.collectGarbage");
    const heap = await cdp.send("Runtime.getHeapUsage");
    const dom = await cdp.send("Memory.getDOMCounters");
    return { heap: heap.usedSize, nodes: dom.nodes, listeners: dom.jsEventListeners };
  } finally {
    await cdp.detach().catch(() => undefined);
  }
}

async function settle(page: Page, ms: number) {
  await page.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => undefined);
  await page.waitForTimeout(ms);
}

/** One fresh load: settled, then after the cycles. `growth: null` = it could not leave and come back in one document. */
async function reading(
  ctx: BrowserContext,
  url: string,
  o: { away: string; cycles: number; settleMs: number; timeoutMs: number },
): Promise<{ settled: Sample; growth: Sample | null } | { error: string }> {
  const page = await ctx.newPage();
  try {
    const res = await page.goto(url, { waitUntil: "load", timeout: o.timeoutMs });
    if (!res || res.status() >= 400) return { error: `HTTP ${res?.status() ?? "no answer"}` };
    await settle(page, o.settleMs);
    const settled = await sample(page);
    const home = await page.evaluate(() => {
      (window as unknown as { __parityMemory?: number }).__parityMemory = 1;
      return location.pathname + location.search;
    });
    /** Leaves by a link and comes back; false = no link, or the link loaded another document. */
    const cycle = async () => {
      const left = await page.evaluate((away) => {
        const links = [...document.querySelectorAll<HTMLAnchorElement>("a[href]")].filter(
          (l) =>
            l.origin === location.origin &&
            l.pathname !== location.pathname &&
            (!l.target || l.target === "_self") &&
            !l.hasAttribute("download"),
        );
        // Another link only when none goes to `away`, and never one that acts on the visitor's session.
        const link =
          links.find((l) => l.pathname === away) ??
          links.find(
            (l) => !/log-?out|sign-?out|sair|account|conta|login|cart|checkout|api\//i.test(l.pathname),
          );
        link?.click();
        return !!link;
      }, o.away);
      if (!left) return false;
      await page.waitForFunction((h) => location.pathname + location.search !== h, home, {
        timeout: o.timeoutMs,
      });
      await settle(page, o.settleMs);
      const same = () =>
        page.evaluate(
          () => (window as unknown as { __parityMemory?: number }).__parityMemory === 1,
        );
      if (!(await same())) return false;
      await page.evaluate(() => history.back());
      await page.waitForFunction((h) => location.pathname + location.search === h, home, {
        timeout: o.timeoutMs,
      });
      await settle(page, o.settleMs);
      return same();
    };
    try {
      // One cycle before growth's own baseline: the first visit to the other route loads its code and fills the
      // router's caches, and Playwright installs its helpers in the page (13 listeners on a page with none): neither
      // is a leak, and only the cycles after it repeat.
      if (!(await cycle())) return { settled, growth: null };
      const from = await sample(page);
      for (let i = 0; i < o.cycles; i++) if (!(await cycle())) return { settled, growth: null };
      const after = await sample(page);
      return {
        settled,
        growth: Object.fromEntries(METRICS.map((m) => [m, after[m] - from[m]])) as Sample,
      };
    } catch {
      // The document went away under the cycles, or the click changed no route.
      return { settled, growth: null };
    }
  } catch (e) {
    return { error: (e as Error).message.split("\n")[0] ?? "failed" };
  } finally {
    await page.close().catch(() => undefined);
  }
}

/** Median and spread per metric; null under two samples. Pure. */
export function memoryStats(samples: Sample[]): Record<MemoryMetric, MemoryStat> | null {
  if (samples.length < 2) return null;
  return Object.fromEntries(
    METRICS.map((m) => {
      const xs = samples.map((s) => s[m]);
      return [m, { median: median(xs), spread: Math.max(...xs) - Math.min(...xs) }];
    }),
  ) as Record<MemoryMetric, MemoryStat>;
}

/**
 * `readings` loads of `url`, each in a context from `newContext` (closed here). `away`: a path of the same site to
 * leave to; another measured page is the natural one.
 */
export async function measureMemory(
  newContext: () => Promise<BrowserContext>,
  url: string,
  o: { away: string; readings?: number; cycles?: number; settleMs?: number; timeoutMs?: number },
): Promise<MemoryReading> {
  const n = Math.max(o.readings ?? MEMORY_MIN_READINGS, 2);
  const cycles = o.cycles ?? MEMORY_CYCLES;
  const got: Array<{ settled: Sample; growth: Sample | null }> = [];
  const errors: string[] = [];
  for (let i = 0; i < n; i++) {
    const ctx = await newContext();
    try {
      const r = await reading(ctx, url, {
        ...{ away: o.away, cycles },
        ...{ settleMs: o.settleMs ?? 1_000, timeoutMs: o.timeoutMs ?? 20_000 },
      });
      if ("error" in r) errors.push(r.error);
      else got.push(r);
    } finally {
      await ctx.close().catch(() => undefined);
    }
  }
  const settled = memoryStats(got.map((r) => r.settled));
  const grown = got.flatMap((r) => (r.growth ? [r.growth] : []));
  const growth = memoryStats(grown);
  const why = [
    ...(settled ? [] : [`${got.length} of ${n} loads read: one reading has no spread`]),
    ...(errors.length ? [`failed: ${[...new Set(errors)].join("; ")}`] : []),
    ...(settled && !growth
      ? [
          `no link left the page and came back in the same document in ${got.length - grown.length} of ${got.length} loads: no growth to read`,
        ]
      : []),
  ];
  return {
    ...{ readings: got.length, cycles, settled, growth },
    ...(why.length ? { reason: why.join("; ") } : {}),
  };
}

export type MemoryVerdict = "better" | "worse" | "same" | "inconclusive";

/**
 * Before against after, metric by metric (settled and growth): `better` when one fell beyond the noise and none rose
 * beyond it, `worse` when any rose, `same` inside the noise, `inconclusive` when either side has no reading. Pure.
 */
export function compareMemory(
  before: MemoryReading | null | undefined,
  after: MemoryReading | null | undefined,
): { verdict: MemoryVerdict; fell: string[]; rose: string[] } {
  const fell: string[] = [];
  const rose: string[] = [];
  const parts = (["settled", "growth"] as const).filter((k) => before?.[k] && after?.[k]);
  // Growth read before and not after: the leak may still be there, unseen.
  if (!before?.settled || !after?.settled || (before.growth && !after.growth))
    return { verdict: "inconclusive", fell, rose };
  for (const k of parts)
    for (const m of METRICS) {
      const a = before[k]?.[m] as MemoryStat;
      const b = after[k]?.[m] as MemoryStat;
      const d = b.median - a.median;
      if (Math.abs(d) <= Math.max(a.spread + b.spread, MEMORY_FLOOR[m])) continue;
      (d < 0 ? fell : rose).push(`${k} ${m} ${d > 0 ? "+" : ""}${fmt(m, d)}`);
    }
  return { verdict: rose.length ? "worse" : fell.length ? "better" : "same", fell, rose };
}

/** The metrics that grew beyond the noise after the cycles: a likely leak. Empty = none, or no growth read. Pure. */
export function likelyLeak(r: MemoryReading | null | undefined): string[] {
  const g = r?.growth;
  if (!g) return [];
  return METRICS.filter((m) => g[m].median > Math.max(g[m].spread, MEMORY_FLOOR[m])).map(
    (m) => `${m} +${fmt(m, g[m].median)}`,
  );
}

const fmt = (m: MemoryMetric, v: number) =>
  m === "heap" ? `${(v / 1024 / 1024).toFixed(1)} MB` : String(Math.round(v));
