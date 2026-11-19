import { afterEach, describe, expect, it } from "vitest";
import { assertSameSite, fetchPsi, measurePsi } from "../../src/engine/psi.ts";
import { type MockResponse, mockFetch } from "../helpers/mock-fetch.ts";

// Trimmed by hand to the shape of a runPagespeed v5 response.
const body = (
  lcp: number,
  withField = true,
  extra: Record<string, unknown> = {},
  score = 0.81,
) => ({
  lighthouseResult: {
    audits: {
      "largest-contentful-paint": { numericValue: lcp },
      "cumulative-layout-shift": { numericValue: 0.04 },
      "total-blocking-time": { numericValue: 310 },
      "first-contentful-paint": { numericValue: 1700 },
      "speed-index": { numericValue: 3100 },
      "server-response-time": { numericValue: 420 },
    },
    categories: { performance: { score } },
    ...extra,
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

const ok = (b: unknown): MockResponse => ({ status: 200, body: JSON.stringify(b) });
const fail = (
  status: number,
  message?: string,
  headers?: Record<string, string>,
): MockResponse => ({
  status,
  body: JSON.stringify(message ? { error: { message } } : {}),
  headers,
});
/** Answers in order; the last answer repeats. */
const seq = (...answers: MockResponse[]) => {
  let i = 0;
  return () => answers[Math.min(i++, answers.length - 1)];
};
const noSleep = async () => {};
const URL_ = "https://shop.example/";

let mock: ReturnType<typeof mockFetch>;
afterEach(() => mock?.restore());

describe("fetchPsi (#504)", () => {
  it("maps lab + field and sends strategy and key", async () => {
    mock = mockFetch(() => ok(body(3200)));
    const r = await fetchPsi(URL_, "mobile", { key: "K3Y", sleep: noSleep });
    expect(r.vitals).toMatchObject({
      lcp: 3200,
      cls: 0.04,
      tbt: 310,
      fcp: 1700,
      si: 3100,
      ttfb: 420,
      source: "psi",
    });
    expect(r.vitals.field).toMatchObject({ lcp: 2900, cls: 0.12, inp: 190, category: "AVERAGE" });
    expect(r.scores.performance).toBe(81);
    expect(mock.calls[0]).toContain("strategy=mobile");
    expect(mock.calls[0]).toContain("key=K3Y");
  });

  it("omits field when CrUX has none", async () => {
    mock = mockFetch(() => ok(body(3200, false)));
    const r = await fetchPsi(URL_, "desktop", { sleep: noSleep });
    expect(r.vitals.field).toBeUndefined();
  });

  it("retries 429/5xx with backoff then succeeds (keyed: 2s, 4s)", async () => {
    mock = mockFetch(seq(fail(429), fail(503), ok(body(3200))));
    const waits: number[] = [];
    const r = await fetchPsi(URL_, "mobile", {
      key: "K",
      sleep: async (ms) => void waits.push(ms),
    });
    expect(r.vitals.lcp).toBe(3200);
    expect(waits).toEqual([2000, 4000]);
  });

  it("backs off longer without a key", async () => {
    mock = mockFetch(seq(fail(429), ok(body(3200))));
    const waits: number[] = [];
    const prev = process.env.PARITY_PSI_KEY;
    delete process.env.PARITY_PSI_KEY;
    try {
      await fetchPsi(URL_, "mobile", { sleep: async (ms) => void waits.push(ms) });
    } finally {
      if (prev !== undefined) process.env.PARITY_PSI_KEY = prev;
    }
    expect(waits).toEqual([5000]);
  });

  it("honours Retry-After, capped at 120 s", async () => {
    mock = mockFetch(
      seq(
        fail(429, undefined, { "retry-after": "7" }),
        fail(429, undefined, { "retry-after": "9999" }),
        ok(body(3200)),
      ),
    );
    const waits: number[] = [];
    await fetchPsi(URL_, "mobile", { key: "K", sleep: async (ms) => void waits.push(ms) });
    expect(waits).toEqual([7000, 120_000]);
  });

  it("gives up after the retries, keeps PSI's message, and never leaks the key", async () => {
    mock = mockFetch(() => fail(503, "backend busy for SECRET"));
    const err = (await fetchPsi(URL_, "mobile", {
      key: "SECRET",
      sleep: noSleep,
      maxRetries: 2,
    }).catch((e) => e as Error)) as Error;
    expect(mock.calls).toHaveLength(3);
    expect(err.message).toContain("backend busy");
    expect(err.message).not.toContain("SECRET");
  });

  it("a 400 is not retried", async () => {
    mock = mockFetch(() => fail(400, "bad url"));
    await expect(fetchPsi("x", "mobile", { sleep: noSleep })).rejects.toThrow(/bad url/);
    expect(mock.calls).toHaveLength(1);
  });

  it("a deterministic Lighthouse error wrapped in a 500 is surfaced, not retried", async () => {
    mock = mockFetch(() =>
      fail(
        500,
        "Lighthouse returned error: FAILED_DOCUMENT_REQUEST. Lighthouse was unable to reliably load the page",
      ),
    );
    await expect(fetchPsi(URL_, "mobile", { sleep: noSleep })).rejects.toThrow(
      /FAILED_DOCUMENT_REQUEST/,
    );
    expect(mock.calls).toHaveLength(1);
  });

  it("a timeout is retried once, then the side is an error", async () => {
    mock = mockFetch(() => ({ delayMs: 5000 }));
    const err = (await fetchPsi(URL_, "mobile", { sleep: noSleep, timeoutMs: 20 }).catch(
      (e) => e as Error,
    )) as Error;
    expect(mock.calls).toHaveLength(2);
    expect(err.message).toMatch(/did not answer within/);
  });

  it("a result with no LCP is an error, not a fast page", async () => {
    mock = mockFetch(() =>
      ok({
        lighthouseResult: { audits: {}, runtimeError: { code: "NO_FCP", message: "no paint" } },
      }),
    );
    await expect(fetchPsi(URL_, "mobile", { sleep: noSleep })).rejects.toThrow(
      /NO_FCP \(no paint\)/,
    );
  });

  it("reports where Lighthouse ended up", async () => {
    mock = mockFetch(() =>
      ok(body(3200, false, { finalDisplayedUrl: "https://www.shop.example/home" })),
    );
    const r = await fetchPsi(URL_, "mobile", { sleep: noSleep });
    expect(r.finalUrl).toBe("https://www.shop.example/home");
  });

  it("a redirect to another site is an error, not a measurement of that site", async () => {
    mock = mockFetch(() =>
      ok(body(3200, false, { finalDisplayedUrl: "https://prod.example/login" })),
    );
    await expect(fetchPsi(URL_, "mobile", { sleep: noSleep })).rejects.toThrow(
      /redirected to another site \(prod\.example\)/,
    );
  });
});

describe("assertSameSite", () => {
  it("folds www, ignores unknown final", () => {
    expect(() =>
      assertSameSite("https://shop.example/", "https://www.shop.example/x"),
    ).not.toThrow();
    expect(() => assertSameSite("https://shop.example/", undefined)).not.toThrow();
    expect(() => assertSameSite("https://shop.example/", "https://other.example/")).toThrow();
  });
});

describe("measurePsi", () => {
  it("takes the median of N runs and fails when any run fails", async () => {
    const lcps = [4000, 2000, 3000];
    mock = mockFetch(() => ok(body(lcps.shift()!)));
    const r = await measurePsi(URL_, "mobile", 3, { sleep: noSleep });
    expect(r.vitals.lcp).toBe(3000);
    mock.restore();
    mock = mockFetch(() => fail(400, "x"));
    await expect(measurePsi("x", "mobile", 2, { sleep: noSleep })).rejects.toThrow();
  });

  it("an even N takes the lower median, never a fractional score", async () => {
    const scores = [0.8, 0.81];
    mock = mockFetch(() => ok(body(3000, false, {}, scores.shift()!)));
    const r = await measurePsi(URL_, "mobile", 2, { sleep: noSleep });
    expect(r.scores.performance).toBe(80);
    expect(Number.isInteger(r.scores.performance)).toBe(true);
  });
});
