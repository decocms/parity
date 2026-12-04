import type { Browser, Page } from "playwright";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  NOISE_PROFILES,
  NoiseLimiter,
  type NoiseProfile,
  gateNavigations,
  retryAfterMs,
  setNoiseProfile,
} from "../../src/engine/noise.ts";

const profile = (over: Partial<NoiseProfile> = {}): NoiseProfile => ({
  ...NOISE_PROFILES.balanced,
  jitter: 0,
  ...over,
});

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  vi.useFakeTimers();
  fetchMock = vi.fn(async () => new Response("ok"));
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  setNoiseProfile("off");
});

describe("NoiseLimiter", () => {
  it("spaces requests to one host by the profile's rate once the burst is spent", async () => {
    const l = new NoiseLimiter(profile({ rps: 2, burst: 1 }), () => {});
    for (const p of ["a", "b", "c"]) void l.fetch(`https://shop.example/${p}`);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(499);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(500);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("keeps at most maxInFlight requests open per host, and other hosts are not held by it", async () => {
    let finish!: () => void;
    fetchMock.mockImplementationOnce(
      () => new Promise<Response>((r) => (finish = () => r(new Response("slow")))),
    );
    const l = new NoiseLimiter(profile({ maxInFlight: 1 }), () => {});
    void l.fetch("https://shop.example/a");
    void l.fetch("https://shop.example/b");
    void l.fetch("https://other.example/c");
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock.mock.calls.map((c) => String(c[0]))).toEqual([
      "https://shop.example/a",
      "https://other.example/c",
    ]);
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("backs off a 429 for its Retry-After, logs one line, then retries", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response("", { status: 429, headers: { "retry-after": "2" } }),
    );
    const log = vi.fn();
    const l = new NoiseLimiter(profile(), log);
    const res = l.fetch("https://shop.example/p");
    await vi.advanceTimersByTimeAsync(1_999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect((await res).status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]?.[0]).toMatch(
      /429 from shop\.example: backing off 2\.0s \(Retry-After\)/,
    );
  });

  it("does not wait out a Retry-After past maxDelay: the 429 is returned, the host paused for maxDelay", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response("", { status: 503, headers: { "retry-after": "3600" } }),
    );
    const l = new NoiseLimiter(profile({ maxDelayMs: 5_000 }), () => {});
    const res = await l.fetch("https://shop.example/p");
    expect(res.status).toBe(503);
    void l.fetch("https://shop.example/q");
    await vi.advanceTimersByTimeAsync(4_999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("a non-throttle status is not a backoff (a 500 or 404 is the site's answer, not overload)", async () => {
    fetchMock.mockResolvedValueOnce(new Response("", { status: 500 }));
    const log = vi.fn();
    const l = new NoiseLimiter(profile(), log);
    expect((await l.fetch("https://shop.example/p")).status).toBe(500);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(log).not.toHaveBeenCalled();
  });

  it("merges identical concurrent GETs into one request, each caller getting a readable body", async () => {
    fetchMock.mockImplementation(async () => new Response("<urlset/>", { status: 200 }));
    const l = new NoiseLimiter(profile(), () => {});
    const [a, b] = await Promise.all([
      l.fetch("https://shop.example/sitemap.xml"),
      l.fetch("https://shop.example/sitemap.xml"),
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(await a.text()).toBe("<urlset/>");
    expect(await b.text()).toBe("<urlset/>");
  });

  it("never merges what differs or what asked not to be merged", async () => {
    const l = new NoiseLimiter(profile(), () => {});
    const u = "https://shop.example/p";
    await Promise.all([
      l.fetch(u, { headers: { "user-agent": "mobile" } }),
      l.fetch(u, { headers: { "user-agent": "desktop" } }),
      l.fetch(u, { method: "HEAD" }),
      l.fetch(u, { method: "HEAD" }),
      // cache-gap's repeat GET is the measurement
      l.fetch(u, {}, { dedupe: false }),
      l.fetch(u, {}, { dedupe: false }),
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(6);
  });

  it("lets localhost through untouched: no pacing, no merging", async () => {
    const l = new NoiseLimiter(profile({ rps: 1, burst: 1, maxInFlight: 1 }), () => {});
    for (let i = 0; i < 5; i++) void l.fetch("http://localhost:3000/");
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  it("off is a passthrough", async () => {
    const l = new NoiseLimiter(NOISE_PROFILES.off, () => {});
    for (let i = 0; i < 5; i++) void l.fetch("https://shop.example/");
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });
});

describe("retryAfterMs", () => {
  it("reads delta-seconds and HTTP-dates", () => {
    expect(retryAfterMs("3")).toBe(3_000);
    expect(retryAfterMs("Thu, 01 Jan 1970 00:00:10 GMT", 4_000)).toBe(6_000);
    expect(retryAfterMs(null)).toBeNull();
    expect(retryAfterMs("soon")).toBeNull();
  });
});

describe("gateNavigations", () => {
  it("holds a page.goto to a live host until the previous one on that host finishes", async () => {
    setNoiseProfile("quiet"); // maxInFlight 1
    const resolvers: Array<() => void> = [];
    const goto = vi.fn(
      () => new Promise((r) => resolvers.push(() => r({ status: () => 200, headers: () => ({}) }))),
    );
    const fakePage = () => ({ goto }) as unknown as Page;
    const browser = gateNavigations({
      newPage: async () => fakePage(),
      newContext: async () => ({}),
    } as unknown as Browser);
    const [p1, p2] = [await browser.newPage(), await browser.newPage()];
    void p1.goto("https://shop.example/a");
    void p2.goto("https://shop.example/b");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(goto).toHaveBeenCalledTimes(1);
    resolvers[0]?.();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(goto).toHaveBeenCalledTimes(2);
    // localhost (the candidate) is never held
    void p1.goto("http://localhost:3000/");
    await vi.advanceTimersByTimeAsync(0);
    expect(goto).toHaveBeenCalledTimes(3);
  });
});
