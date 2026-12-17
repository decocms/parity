import { describe, expect, it } from "vitest";
import { webVitalsMobile } from "../../src/checks/web-vitals.ts";
import type { WebVitals } from "../../src/types/schema.ts";
import { makeContext } from "../helpers/make-context.ts";
import { makePageCapture } from "../helpers/make-page-capture.ts";

const goodVitals: WebVitals = { lcp: 1500, fcp: 800, ttfb: 200, inp: 100, cls: 0.05 };
const badVitals: WebVitals = { lcp: 5000, fcp: 3500, ttfb: 1500, inp: 600, cls: 0.4 };

describe("webVitalsMobile", () => {
  it("passes when both sides have good vitals", () => {
    const r = webVitalsMobile(
      makeContext({
        prodPages: [
          makePageCapture({
            url: "https://x.com/",
            viewport: "mobile",
            side: "prod",
            vitals: goodVitals,
          }),
        ],
        candPages: [
          makePageCapture({
            url: "https://x.com/",
            viewport: "mobile",
            side: "cand",
            vitals: goodVitals,
          }),
        ],
      }),
    );
    expect(r.status).toBe("pass");
  });

  it("flags LCP regression in cand", () => {
    const r = webVitalsMobile(
      makeContext({
        prodPages: [
          makePageCapture({
            url: "https://x.com/",
            viewport: "mobile",
            side: "prod",
            vitals: goodVitals,
          }),
        ],
        candPages: [
          makePageCapture({
            url: "https://x.com/",
            viewport: "mobile",
            side: "cand",
            vitals: badVitals,
          }),
        ],
      }),
    );
    expect(r.status).toBe("fail");
    expect(r.issues[0]?.summary).toMatch(/LCP/);
    expect(r.issues[0]?.severity).toBe("high");
  });

  it("ignores desktop pairs (mobile only)", () => {
    const r = webVitalsMobile(
      makeContext({
        prodPages: [
          makePageCapture({
            url: "https://x.com/",
            viewport: "desktop",
            side: "prod",
            vitals: goodVitals,
          }),
        ],
        candPages: [
          makePageCapture({
            url: "https://x.com/",
            viewport: "desktop",
            side: "cand",
            vitals: badVitals,
          }),
        ],
      }),
    );
    expect(r.status).toBe("pass");
  });

  it("includes evidence screenshots for failed pages", () => {
    const r = webVitalsMobile(
      makeContext({
        prodPages: [
          makePageCapture({
            url: "https://x.com/",
            viewport: "mobile",
            side: "prod",
            vitals: goodVitals,
            screenshotPath: "/p.png",
          }),
        ],
        candPages: [
          makePageCapture({
            url: "https://x.com/",
            viewport: "mobile",
            side: "cand",
            vitals: badVitals,
            screenshotPath: "/c.png",
          }),
        ],
      }),
    );
    expect(r.issues[0]?.evidence?.map((e) => e.path)).toEqual(["/p.png", "/c.png"]);
  });

  it("returns pass with zero issues when no mobile pairs exist", () => {
    const r = webVitalsMobile(makeContext({}));
    expect(r.status).toBe("pass");
    expect(r.issues).toEqual([]);
  });
});

describe("webVitalsMobile with a cache-served TTFB (#190)", () => {
  const pair = (path: string, prodVitals: WebVitals, candVitals: WebVitals) => ({
    prod: makePageCapture({ url: `https://x.com${path}`, viewport: "mobile", side: "prod", vitals: prodVitals }),
    cand: makePageCapture({ url: `https://x.com${path}`, viewport: "mobile", side: "cand", vitals: candVitals }),
  });
  const run = (pairs: ReturnType<typeof pair>[]) =>
    webVitalsMobile(
      makeContext({ prodPages: pairs.map((p) => p.prod), candPages: pairs.map((p) => p.cand) }),
    );

  it("one of two pairs cached: counted in the summary, noted as inconclusive, no fail", () => {
    const pairs = [
      pair("/", { ...goodVitals, ttfb: 1, ttfbCached: true }, { ...goodVitals, ttfb: 900 }),
      pair("/a", goodVitals, goodVitals),
    ];
    expect(pairs.length).toBe(2); // floor: both pairs were built
    const r = run(pairs);
    expect(r.status).toBe("pass"); // the judged metrics are fine
    expect(r.summary).toMatch(/TTFB não comparado em 1 página/);
    const note = r.issues.filter((i) => i.id.startsWith("vitals-ttfb:"));
    expect(note).toHaveLength(1);
    expect(note[0]).toMatchObject({ severity: "low", inconclusive: true, page: "https://x.com/" });
    expect(r.issues.some((i) => !i.inconclusive)).toBe(false);
    expect(r.compared).toBe(2); // the pair's other metrics were judged
  });

  it("every pair cached: the summary says TTFB was never compared", () => {
    const r = run([pair("/", { ...goodVitals, ttfbCached: true }, goodVitals)]);
    expect(r.summary).toMatch(/TTFB nunca comparado/);
    expect(r.status).toBe("pass");
  });

  it("a cached TTFB does not hide a regression in another metric", () => {
    const r = run([pair("/", { ...goodVitals, ttfbCached: true }, { ...goodVitals, lcp: 5000 })]);
    expect(r.status).toBe("fail");
    expect(r.issues.some((i) => !i.inconclusive && /LCP/.test(i.summary))).toBe(true);
  });

  it("FALSE POSITIVE guard: no cached TTFB, no note and no TTFB wording", () => {
    const r = run([pair("/", goodVitals, goodVitals)]);
    expect(r.issues).toEqual([]);
    expect(r.summary).not.toMatch(/TTFB/);
  });
});

