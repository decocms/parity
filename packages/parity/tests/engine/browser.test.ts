import type { Browser, BrowserContext, Page } from "playwright";
import { describe, expect, it, vi } from "vitest";
import { newContext } from "../../src/engine/browser.ts";

// We can't launch a real Chromium in unit tests, so we stub just the
// BrowserContext/Page surface `newContext()` touches: addInitScript,
// addCookies, tracing.start, newPage, and (for the noCache path)
// newCDPSession. This mirrors the plain-object mocking style used in
// tests/engine/carousel-stabilizer.test.ts rather than vi.mock'ing the
// `playwright` module wholesale.

function makeMockContext(): {
  ctx: BrowserContext;
  cdpSend: ReturnType<typeof vi.fn>;
  newCDPSession: ReturnType<typeof vi.fn>;
} {
  const cdpSend = vi.fn().mockResolvedValue(undefined);
  const newCDPSession = vi.fn().mockResolvedValue({ send: cdpSend });

  const ctx: Record<string, unknown> = {
    addInitScript: vi.fn().mockResolvedValue(undefined),
    exposeBinding: vi.fn().mockResolvedValue(undefined),
    route: vi.fn().mockResolvedValue(undefined),
    addCookies: vi.fn().mockResolvedValue(undefined),
    tracing: { start: vi.fn().mockResolvedValue(undefined) },
    newCDPSession,
    on: vi.fn(),
    pages: () => [],
  };
  ctx.newPage = vi
    .fn()
    .mockImplementation(async (): Promise<Page> => ({ context: () => ctx }) as unknown as Page);

  return { ctx: ctx as unknown as BrowserContext, cdpSend, newCDPSession };
}

function makeMockBrowser(ctx: BrowserContext): Browser {
  return { newContext: vi.fn().mockResolvedValue(ctx) } as unknown as Browser;
}

describe("newContext / noCache CDP wiring (issue #186)", () => {
  it("does not disable the HTTP cache when noCache is not set (the collector sink is installed by launchBrowser, not here)", async () => {
    const { ctx, cdpSend, newCDPSession } = makeMockContext();
    const browser = makeMockBrowser(ctx);

    const result = await newContext(browser, { viewport: "desktop" });
    await result.newPage();

    expect(newCDPSession).not.toHaveBeenCalled();
    expect(cdpSend).not.toHaveBeenCalledWith("Network.setCacheDisabled", expect.anything());
    expect(cdpSend).not.toHaveBeenCalledWith("Network.enable");
  });

  it("disables the HTTP cache via CDP on every page created when noCache is set", async () => {
    const { ctx, cdpSend, newCDPSession } = makeMockContext();
    const browser = makeMockBrowser(ctx);

    const result = await newContext(browser, { viewport: "desktop", noCache: true });
    await result.newPage();

    expect(newCDPSession).toHaveBeenCalledTimes(1);
    expect(cdpSend).toHaveBeenCalledWith("Network.enable");
    expect(cdpSend).toHaveBeenCalledWith("Network.setCacheDisabled", { cacheDisabled: true });

    // A second page in the same (noCache) context gets it too — the wrapper
    // is installed once on the context, not a one-shot.
    await result.newPage();
    expect(newCDPSession).toHaveBeenCalledTimes(2);
  });

  it("still sends the Cache-Control/Pragma no-cache request headers as a fallback", async () => {
    const { ctx } = makeMockContext();
    const browser = makeMockBrowser(ctx);

    await newContext(browser, { viewport: "desktop", noCache: true });

    expect(browser.newContext).toHaveBeenCalledWith(
      expect.objectContaining({
        extraHTTPHeaders: { "Cache-Control": "no-cache", Pragma: "no-cache" },
      }),
    );
  });

  it("swallows CDP failures so page creation still resolves (best-effort)", async () => {
    const { ctx, newCDPSession } = makeMockContext();
    newCDPSession.mockRejectedValue(new Error("no CDP session available"));
    const browser = makeMockBrowser(ctx);

    const result = await newContext(browser, { viewport: "desktop", noCache: true });

    await expect(result.newPage()).resolves.toBeDefined();
  });
});

describe("newContext / storageState", () => {
  it("forwards the file so a logged-in page is not measured as /login", async () => {
    const { ctx } = makeMockContext();
    const browser = makeMockBrowser(ctx);

    await newContext(browser, { viewport: "desktop", storageState: ".auth/prod.json" });
    expect(browser.newContext).toHaveBeenCalledWith(
      expect.objectContaining({ storageState: ".auth/prod.json" }),
    );
  });

  it("sends none when unset (anonymous stays the default)", async () => {
    const { ctx } = makeMockContext();
    const browser = makeMockBrowser(ctx);

    await newContext(browser, { viewport: "desktop" });
    expect(browser.newContext).toHaveBeenCalledWith(
      expect.not.objectContaining({ storageState: expect.anything() }),
    );
  });
});

describe("newContext / hideScrollbars", () => {
  it("injects the scrollbar-hiding style only when asked", async () => {
    const off = makeMockContext();
    await newContext(makeMockBrowser(off.ctx), { viewport: "desktop" });
    const on = makeMockContext();
    await newContext(makeMockBrowser(on.ctx), { viewport: "desktop", hideScrollbars: true });

    const scripts = (c: { ctx: BrowserContext }) =>
      (c.ctx.addInitScript as unknown as ReturnType<typeof vi.fn>).mock.calls
        .map(([a]) => (a as { content: string }).content)
        .filter((x) => x.includes("scrollbar-width"));
    expect(scripts(off)).toHaveLength(0);
    expect(scripts(on)).toHaveLength(1);
  });
});

describe("newContext / animation freeze (#467)", () => {
  const freezeScripts = (c: { ctx: BrowserContext }) =>
    (c.ctx.addInitScript as unknown as ReturnType<typeof vi.fn>).mock.calls
      .map(([a]) => (a as { content: string }).content)
      .filter((x) => x.includes("animation-duration"));

  it("waits for documentElement instead of appending at document_start", async () => {
    const m = makeMockContext();
    await newContext(makeMockBrowser(m.ctx), { viewport: "desktop" });
    const scripts = freezeScripts(m);
    expect(scripts).toHaveLength(1);
    // The old `(document.head || document.documentElement).appendChild` threw on
    // null at document_start and the catch swallowed it — the style never landed.
    expect(scripts[0]).toContain("MutationObserver");
    expect(scripts[0]).not.toContain("document.head ||");
  });

  it("is skipped when the caller measures motion (keepMotion)", async () => {
    const m = makeMockContext();
    await newContext(makeMockBrowser(m.ctx), { viewport: "desktop", keepMotion: true });
    expect(freezeScripts(m)).toHaveLength(0);
  });
});

describe("browser.close() has an end (the run that never returned)", () => {
  const fakeBrowser = (close: () => Promise<void>) =>
    ({ close, newContext: vi.fn(), newPage: vi.fn() }) as unknown as Browser;

  it("a close that never settles returns within the deadline, said out loud", async () => {
    const { boundClose } = await import("../../src/engine/browser.ts");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const b = boundClose(fakeBrowser(() => new Promise<void>(() => {})), 20);
    await expect(b.close()).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("did not return"));
    warn.mockRestore();
  });

  it("FALSE POSITIVE guard: a healthy close resolves, warns nothing and leaves no timer behind", async () => {
    const { boundClose } = await import("../../src/engine/browser.ts");
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const raw = vi.fn(async () => {});
      await boundClose(fakeBrowser(raw), 15_000).close();
      expect(raw).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      warn.mockRestore();
    }
  });

  it("a close that fails still rejects: the caller decides, nothing is swallowed here", async () => {
    const { boundClose } = await import("../../src/engine/browser.ts");
    const b = boundClose(fakeBrowser(() => Promise.reject(new Error("target closed"))), 1_000);
    await expect(b.close()).rejects.toThrow("target closed");
  });

  it("every browser launchBrowser hands out carries the bound close (finishBrowser is its only wrapping)", async () => {
    const { finishBrowser } = await import("../../src/engine/browser.ts");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const b = await finishBrowser(fakeBrowser(() => new Promise<void>(() => {})), 20);
    await expect(b.close()).resolves.toBeUndefined();
    warn.mockRestore();
  });
});
