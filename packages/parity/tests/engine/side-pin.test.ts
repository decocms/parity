import type { Browser, BrowserContext } from "playwright";
import { afterEach, describe, expect, it, vi } from "vitest";
import { newContext } from "../../src/engine/browser.ts";
import { fetchHomeHtml } from "../../src/engine/selector-discovery-pass.ts";
import {
  describePin,
  isEmptyPin,
  parseHeaderFlags,
  pinFetchHeaders,
  pinNames,
  resolveSidePin,
} from "../../src/engine/side-pin.ts";
import {
  newVitalsWarmStats,
  setVitalsWarm,
  warmBeforeCapture,
} from "../../src/engine/vitals-warm.ts";
import { Run } from "../../src/types/schema.ts";

const PROD = "https://www.oficina.com/";
const SECRET = "worker:50-secret-token";

const pin = () =>
  resolveSidePin(PROD, { cookies: ["_deco_bucket=from-rc"] }, [`_deco_bucket=${SECRET}`], [
    `X-Variant: ${SECRET}`,
  ]);

describe("resolveSidePin", () => {
  it("merges rc and flags — a flag overrides the rc cookie of the same name — on the side's host at path /", () => {
    const p = pin();
    expect(p.cookies).toEqual([
      { name: "_deco_bucket", value: SECRET, domain: "www.oficina.com", path: "/" },
    ]);
    expect(p.headers).toEqual({ "X-Variant": SECRET });
  });

  it("is empty with nothing given", () => {
    expect(isEmptyPin(resolveSidePin(PROD, undefined, [], []))).toBe(true);
  });

  it("rejects a header without a colon, without echoing the value", () => {
    expect(() => parseHeaderFlags([SECRET.replace(":", "")])).toThrow(/Name: value/);
    try {
      parseHeaderFlags(["tokenwithoutcolon"]);
    } catch (err) {
      expect((err as Error).message).not.toContain("tokenwithoutcolon");
    }
  });
});

describe("redaction", () => {
  it("log line and report.json carry names, never values", () => {
    const p = pin();
    const line = describePin(p);
    expect(line).toContain("_deco_bucket");
    expect(line).toContain("X-Variant");
    expect(line).not.toContain(SECRET);
    expect(line).not.toContain("from-rc");

    const pinned = { prod: pinNames(p), cand: pinNames(resolveSidePin(PROD, undefined, [], [])) };
    expect(pinned.prod).toEqual({ cookies: ["_deco_bucket"], headers: ["X-Variant"] });
    // The schema accepts it (additive field) and the serialized form has no value in it.
    const parsed = Run.shape.pinned.parse(pinned);
    expect(JSON.stringify(parsed)).not.toContain(SECRET);
  });
});

describe("a pin reaches the browser context and plain requests", () => {
  afterEach(() => vi.restoreAllMocks());

  it("newContext sets the cookies and sends the headers (merged with no-cache)", async () => {
    const ctx = {
      addInitScript: vi.fn().mockResolvedValue(undefined),
      exposeBinding: vi.fn().mockResolvedValue(undefined),
      route: vi.fn().mockResolvedValue(undefined),
      addCookies: vi.fn().mockResolvedValue(undefined),
      tracing: { start: vi.fn() },
      newPage: vi.fn(),
      on: vi.fn(),
      pages: () => [],
    } as unknown as BrowserContext;
    const browserNewContext = vi.fn().mockResolvedValue(ctx);
    const p = pin();
    await newContext({ newContext: browserNewContext } as unknown as Browser, {
      viewport: "mobile",
      noCache: true,
      ...p,
    });
    expect(browserNewContext.mock.calls[0]?.[0].extraHTTPHeaders).toEqual({
      "X-Variant": SECRET,
      "Cache-Control": "no-cache",
      Pragma: "no-cache",
    });
    expect(ctx.addCookies).toHaveBeenCalledWith(p.cookies);
  });

  it("the vitals warm-up loads with the same pin headers as the measured context", async () => {
    const warmOptions: Array<Record<string, unknown>> = [];
    const browser = {
      newContext: vi.fn(async (options: Record<string, unknown>): Promise<unknown> => {
        if (!("bypassCSP" in options)) {
          warmOptions.push(options);
          return {
            on: () => undefined,
            pages: () => [],
            addCookies: async () => undefined,
            newPage: async () => ({ goto: async () => null, waitForLoadState: async () => undefined }),
            close: async () => undefined,
          };
        }
        return {
          addInitScript: async () => undefined,
          exposeBinding: vi.fn().mockResolvedValue(undefined),
          route: vi.fn().mockResolvedValue(undefined),
          addCookies: async () => undefined,
          browser: () => browser,
          on: () => undefined,
          pages: () => [],
          newPage: async () => undefined,
          cookies: async () => [],
        };
      }),
    } as unknown as Browser;
    const measured = await newContext(browser, { viewport: "mobile", headers: { "X-Variant": "a" } });
    setVitalsWarm(measured, { loads: 1, stats: newVitalsWarmStats() });
    await warmBeforeCapture(measured, PROD, "mobile");
    expect(warmOptions).toHaveLength(1);
    expect(warmOptions[0]?.extraHTTPHeaders).toEqual({ "X-Variant": "a" });
  });

  it("a plain fetch of the side carries the pin headers and its cookies as a Cookie header", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response("<html></html>", { status: 200 }));
    await fetchHomeHtml(PROD, "mobile", pinFetchHeaders(pin()));
    const headers = fetchSpy.mock.calls[0]?.[1]?.headers as Record<string, string>;
    expect(headers["X-Variant"]).toBe(SECRET);
    expect(headers.Cookie).toBe(`_deco_bucket=${SECRET}`);
    expect(headers["User-Agent"]).toBeTruthy();
  });
});
