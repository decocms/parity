import type { BrowserContext } from "playwright";
import { describe, expect, it } from "vitest";
import { cookieCepModalCls } from "../../src/checks/cookie-cep-modal-cls.ts";
import { webVitalsMobile } from "../../src/checks/web-vitals.ts";
import { VIEWPORT_PRESETS } from "../../src/engine/browser.ts";
import {
  VITALS_WARM_LOADS,
  type VitalsWarmConfig,
  newVitalsWarmStats,
  resolveVitalsWarm,
  setVitalsWarm,
  warmBeforeCapture,
} from "../../src/engine/vitals-warm.ts";
import { makeContext } from "../helpers/make-context.ts";
import { makePageCapture } from "../helpers/make-page-capture.ts";

const PROD = "https://www.example.com/p/shirt";
const CAND = "https://example.deco.site/p/shirt";

type Cookie = { name: string; value: string; domain: string; path: string };

/**
 * A fake measurement context whose browser records every throwaway context it
 * opens — enough to see what the warm-up loaded, with which device preset and
 * cookies, and that it never navigated the measurement context itself.
 */
function fakeSide(opts: { cookies?: Cookie[]; failGoto?: boolean } = {}) {
  const gotos: string[] = [];
  const warmContexts: Array<{
    options: Record<string, unknown>;
    cookies: Cookie[];
    closed: boolean;
  }> = [];
  const browser = {
    newContext: async (options: Record<string, unknown>) => {
      const rec = { options, cookies: [] as Cookie[], closed: false };
      warmContexts.push(rec);
      return {
        on: () => undefined,
        pages: () => [],
        addCookies: async (c: Cookie[]) => {
          rec.cookies.push(...c);
        },
        newPage: async () => ({
          goto: async (url: string) => {
            gotos.push(url);
            if (opts.failGoto) throw new Error("net::ERR_TIMED_OUT");
          },
          waitForLoadState: async () => undefined,
        }),
        close: async () => {
          rec.closed = true;
        },
      };
    },
  };
  let measuredPagesOpened = 0;
  const ctx = {
    browser: () => browser,
    cookies: async () => opts.cookies ?? [],
    newPage: async () => {
      measuredPagesOpened++;
      return {};
    },
  } as unknown as BrowserContext;
  return { ctx, gotos, warmContexts, measuredPagesOpened: () => measuredPagesOpened };
}

function warmCfg(loads = VITALS_WARM_LOADS): VitalsWarmConfig {
  return { loads, stats: newVitalsWarmStats() };
}

describe("resolveVitalsWarm", () => {
  it("warms by default", () => {
    expect(VITALS_WARM_LOADS).toBeGreaterThan(0);
    expect(resolveVitalsWarm({})).toEqual({ loads: VITALS_WARM_LOADS });
  });

  it("is skipped under --bypass-cache, which asks for the cold number", () => {
    expect(resolveVitalsWarm({ bypassCache: true })).toEqual({
      loads: 0,
      skippedReason: "bypass-cache",
    });
    // bypass-cache wins over an explicit warm
    expect(resolveVitalsWarm({ bypassCache: true, warm: true }).loads).toBe(0);
  });

  it("is skipped under --no-warm", () => {
    expect(resolveVitalsWarm({ warm: false })).toEqual({ loads: 0, skippedReason: "no-warm" });
  });
});

describe("warmBeforeCapture", () => {
  it("warms both sides the same number of times, with the measurement's device and cookies", async () => {
    const cookie: Cookie = { name: "_abtest", value: "control", domain: "x", path: "/" };
    const cfg = warmCfg(2);
    const prod = fakeSide({ cookies: [cookie] });
    const cand = fakeSide({ cookies: [cookie] });
    setVitalsWarm(prod.ctx, cfg);
    setVitalsWarm(cand.ctx, cfg);

    await Promise.all([
      warmBeforeCapture(prod.ctx, PROD, "mobile"),
      warmBeforeCapture(cand.ctx, CAND, "mobile"),
    ]);

    expect(prod.gotos).toEqual([PROD, PROD]);
    expect(cand.gotos).toEqual([CAND, CAND]);
    expect(cfg.stats).toMatchObject({ pages: 2, loads: 4, failed: 0 });
    const all = [...prod.warmContexts, ...cand.warmContexts];
    expect(all).toHaveLength(4);
    for (const w of all) {
      expect(w.options.userAgent).toBe(VIEWPORT_PRESETS.mobile.userAgent);
      expect(w.cookies).toEqual([cookie]);
      // A no-cache header would make the warm load skip the cache it exists to fill.
      expect(w.options.extraHTTPHeaders).toBeUndefined();
      expect(w.closed).toBe(true);
    }
    // The warm load lives in its own context: the measured one stays cold browser-side.
    expect(prod.measuredPagesOpened()).toBe(0);
    expect(cand.measuredPagesOpened()).toBe(0);
  });

  it("does nothing on a context created without warming (--no-warm / --bypass-cache)", async () => {
    const side = fakeSide();
    setVitalsWarm(side.ctx, undefined);
    await warmBeforeCapture(side.ctx, PROD, "mobile");
    setVitalsWarm(side.ctx, warmCfg(0));
    await warmBeforeCapture(side.ctx, PROD, "mobile");
    expect(side.warmContexts).toEqual([]);
  });

  it("counts a failed warm load, closes its context and returns, so the capture still runs", async () => {
    const side = fakeSide({ failGoto: true });
    const cfg = warmCfg(1);
    setVitalsWarm(side.ctx, cfg);
    await warmBeforeCapture(side.ctx, CAND, "mobile");
    expect(cfg.stats).toMatchObject({ pages: 1, loads: 1, failed: 1 });
    expect(side.warmContexts[0]?.closed).toBe(true);
  });
});

describe("false-positive guard: warming does not hide a genuine cand regression", () => {
  /** Warm both sides through the real path, as run.ts does before measuring. */
  async function warmBoth(): Promise<void> {
    const cfg = warmCfg();
    const prod = fakeSide();
    const cand = fakeSide();
    setVitalsWarm(prod.ctx, cfg);
    setVitalsWarm(cand.ctx, cfg);
    await warmBeforeCapture(prod.ctx, PROD, "mobile");
    await warmBeforeCapture(cand.ctx, CAND, "mobile");
    expect(cfg.stats.pages).toBe(2);
  }

  it("still flags a regression when cand is slower after both sides were warmed", async () => {
    await warmBoth();
    // Warm numbers on both sides, cand genuinely 2x slower and out of the
    // web.dev "good" band (an in-band 2x is within same-deployment jitter).
    const prod = makePageCapture({
      url: PROD,
      side: "prod",
      vitals: { lcp: 1500, cls: 0, fcp: 1000, ttfb: 450, inp: null },
    });
    const cand = makePageCapture({
      url: CAND,
      side: "cand",
      vitals: { lcp: 3000, cls: 0, fcp: 2000, ttfb: 900, inp: null },
    });
    const result = webVitalsMobile(makeContext({ prodPages: [prod], candPages: [cand] }));
    expect(result.status).toBe("fail");
    expect(result.issues).toHaveLength(1);
  });

  it("still flags a CLS regression from a late modal (cookie-cep-modal-cls) after warming", async () => {
    // CLS reads the same warmed captures, so a cold first load can no longer
    // fake a shift — but a cand that really shifts on every load must still fail.
    await warmBoth();
    const html = '<html><body><div id="cookie-consent">ok</div></body></html>';
    const prod = makePageCapture({
      url: PROD,
      side: "prod",
      html,
      vitals: { lcp: 1000, cls: 0, fcp: 800, ttfb: 200, inp: null },
    });
    const cand = makePageCapture({
      url: CAND,
      side: "cand",
      html,
      vitals: { lcp: 1000, cls: 0.25, fcp: 800, ttfb: 200, inp: null },
    });
    const result = cookieCepModalCls(makeContext({ prodPages: [prod], candPages: [cand] }));
    expect(result.status).toBe("fail");
    expect(result.issues).toHaveLength(1);
  });
});
