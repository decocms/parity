import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { capturePage, navigationTtfb } from "../../src/engine/collect.ts";
import type { WebVitals } from "../../src/types/schema.ts";

/** Issue #190: TTFB off a navigation entry, and the `--runs` samples' context. */
describe("navigationTtfb", () => {
  it("accepts a normal network navigation as-is (not labelled cached)", () => {
    expect(
      navigationTtfb({
        responseStart: 207,
        activationStart: 0,
        transferSize: 79194,
        encodedBodySize: 78894,
        deliveryType: "",
      }),
    ).toEqual({ ttfb: 207, cached: false });
  });

  it("labels a document served from the HTTP cache, keeping the value", () => {
    expect(
      navigationTtfb({
        responseStart: 0.8,
        transferSize: 0,
        encodedBodySize: 156803,
        deliveryType: "cache",
      }),
    ).toEqual({ ttfb: 0.8, cached: true });
    // Engines without `deliveryType`: zero bytes over the wire for a real body.
    expect(navigationTtfb({ responseStart: 1, transferSize: 0, encodedBodySize: 500 }).cached).toBe(
      true,
    );
  });

  it("does not call an empty body a cache hit", () => {
    expect(navigationTtfb({ responseStart: 90, transferSize: 0, encodedBodySize: 0 }).cached).toBe(
      false,
    );
  });

  it("measures a prerendered page from activation, never below zero", () => {
    expect(navigationTtfb({ responseStart: 300, activationStart: 1000 }).ttfb).toBe(0);
    expect(navigationTtfb({ responseStart: 1300, activationStart: 1000 }).ttfb).toBe(300);
  });
});

function fakePage(browser: EventEmitter, vitals: WebVitals, ctx: unknown) {
  const page = new EventEmitter() as EventEmitter & Record<string, unknown>;
  page.goto = async () => ({ status: () => 200, headers: () => ({}) });
  page.url = () => "https://example.com/";
  page.waitForLoadState = async () => undefined;
  page.waitForTimeout = async () => undefined;
  page.content = async () => "<html></html>";
  page.evaluate = async () => ({ ...vitals });
  page.close = async () => undefined;
  page.context = () => ctx;
  return page;
}

describe("capturePage — extra --runs samples (issue #190)", () => {
  const opts = {
    url: "https://example.com/",
    side: "prod" as const,
    viewport: "mobile" as const,
    screenshotPath: "/tmp/fake.png",
    skipScreenshot: true,
    settleMs: 0,
    fast: true,
    runs: 3,
  };

  it("takes every extra sample in its own fresh context and closes it", async () => {
    const browser = new EventEmitter();
    const primary = { browser: () => browser, newPage: async () => primaryPage };
    const primaryPage = fakePage(
      browser,
      { lcp: 1000, cls: 0, fcp: 800, ttfb: 200, inp: null },
      primary,
    );
    let made = 0;
    let closed = 0;
    const newSampleContext = async () => {
      made++;
      const ctx: Record<string, unknown> = {
        browser: () => browser,
        close: async () => {
          closed++;
        },
      };
      ctx.newPage = async () =>
        fakePage(browser, { lcp: 1100, cls: 0, fcp: 900, ttfb: 210, inp: null }, ctx);
      return ctx;
    };

    // biome-ignore lint/suspicious/noExplicitAny: minimal Playwright stand-ins
    const cap = await capturePage(primaryPage as any, { ...opts, newSampleContext } as any);
    expect(made).toBe(2);
    expect(closed).toBe(2);
    expect(cap.vitalsStats?.ttfb?.samples).toEqual([200, 210, 210]);
    expect(cap.vitals.ttfbCached).toBeUndefined();
  });

  it("without a factory reuses the primary context and carries a cache-hit label to the median", async () => {
    const browser = new EventEmitter();
    let closedPrimary = false;
    const primary: Record<string, unknown> = {
      browser: () => browser,
      close: async () => {
        closedPrimary = true;
      },
    };
    primary.newPage = async () =>
      fakePage(
        browser,
        { lcp: 40, cls: 0, fcp: 40, ttfb: 1, ttfbCached: true, inp: null },
        primary,
      );
    const primaryPage = fakePage(
      browser,
      { lcp: 1000, cls: 0, fcp: 800, ttfb: 200, inp: null },
      primary,
    );

    // biome-ignore lint/suspicious/noExplicitAny: minimal Playwright stand-ins
    const cap = await capturePage(primaryPage as any, opts);
    expect(closedPrimary).toBe(false);
    expect(cap.vitalsStats?.ttfb?.samples).toEqual([200, 1, 1]);
    expect(cap.vitals.ttfbCached).toBe(true);
  });
});
