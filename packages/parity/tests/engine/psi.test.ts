import { describe, expect, it } from "vitest";
import { fetchPsi, measurePsi } from "../../src/engine/psi.ts";

// Trimmed by hand to the shape of a runPagespeed v5 response.
const body = (lcp: number, withField = true) => ({
  lighthouseResult: {
    audits: {
      "largest-contentful-paint": { numericValue: lcp },
      "cumulative-layout-shift": { numericValue: 0.04 },
      "total-blocking-time": { numericValue: 310 },
      "first-contentful-paint": { numericValue: 1700 },
      "speed-index": { numericValue: 3100 },
      "server-response-time": { numericValue: 420 },
    },
    categories: { performance: { score: 0.81 } },
  },
  ...(withField
    ? {
        loadingExperience: {
          overall_category: "AVERAGE",
          metrics: {
            LARGEST_CONTENTFUL_PAINT_MS: { percentile: 2900 },
            CUMULATIVE_LAYOUT_SHIFT_SCORE: { percentile: 12 },
            INTERACTION_TO_NEXT_PAINT: { percentile: 190 },
          },
        },
      }
    : {}),
});

const json = (status: number, b: unknown) =>
  new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
const noSleep = async () => {};

describe("fetchPsi (#504)", () => {
  it("maps lab + field and sends strategy and key", async () => {
    const urls: string[] = [];
    const f = (async (u: string) => {
      urls.push(u);
      return json(200, body(3200));
    }) as unknown as typeof fetch;
    const r = await fetchPsi("https://shop.example/", "mobile", { fetch: f, key: "K3Y", sleep: noSleep });
    expect(r.vitals).toMatchObject({ lcp: 3200, cls: 0.04, tbt: 310, fcp: 1700, si: 3100, ttfb: 420, source: "psi" });
    expect(r.vitals.field).toMatchObject({ lcp: 2900, cls: 0.12, inp: 190, category: "AVERAGE" });
    expect(r.scores.performance).toBe(81);
    expect(urls[0]).toContain("strategy=mobile");
    expect(urls[0]).toContain("key=K3Y");
  });

  it("omits field when CrUX has none", async () => {
    const f = (async () => json(200, body(3200, false))) as unknown as typeof fetch;
    const r = await fetchPsi("https://shop.example/", "desktop", { fetch: f, sleep: noSleep });
    expect(r.vitals.field).toBeUndefined();
  });

  it("retries 429/5xx with backoff then succeeds", async () => {
    const answers = [429, 503];
    const waits: number[] = [];
    const f = (async () => {
      const s = answers.shift();
      return s ? json(s, {}) : json(200, body(3200));
    }) as unknown as typeof fetch;
    const r = await fetchPsi("https://shop.example/", "mobile", { fetch: f, sleep: async (ms) => void waits.push(ms) });
    expect(r.vitals.lcp).toBe(3200);
    expect(waits).toEqual([2000, 4000]);
  });

  it("gives up after the retries and never leaks the key", async () => {
    const f = (async () => json(503, {})) as unknown as typeof fetch;
    const err = await fetchPsi("https://shop.example/", "mobile", { fetch: f, key: "SECRET", sleep: noSleep, maxRetries: 2 }).catch((e) => e as Error);
    expect(err).toBeInstanceOf(Error);
    expect(String((err as Error).message)).not.toContain("SECRET");
  });

  it("a 400 is not retried", async () => {
    let n = 0;
    const f = (async () => {
      n++;
      return json(400, { error: { message: "bad url" } });
    }) as unknown as typeof fetch;
    await expect(fetchPsi("x", "mobile", { fetch: f, sleep: noSleep })).rejects.toThrow(/bad url/);
    expect(n).toBe(1);
  });

  it("a result with no LCP is an error, not a fast page", async () => {
    const f = (async () => json(200, { lighthouseResult: { audits: {}, runtimeError: { code: "NO_FCP" } } })) as unknown as typeof fetch;
    await expect(fetchPsi("x", "mobile", { fetch: f, sleep: noSleep })).rejects.toThrow(/NO_FCP/);
  });
});

describe("measurePsi", () => {
  it("takes the median of N runs and fails when any run fails", async () => {
    const lcps = [4000, 2000, 3000];
    const f = (async () => json(200, body(lcps.shift()!))) as unknown as typeof fetch;
    const r = await measurePsi("https://shop.example/", "mobile", 3, { fetch: f, sleep: noSleep });
    expect(r.vitals.lcp).toBe(3000);
    const bad = (async () => json(400, { error: { message: "x" } })) as unknown as typeof fetch;
    await expect(measurePsi("x", "mobile", 2, { fetch: bad, sleep: noSleep })).rejects.toThrow();
  });
});
