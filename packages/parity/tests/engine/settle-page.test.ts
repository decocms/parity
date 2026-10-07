import { describe, expect, it, vi } from "vitest";
import { settlePage } from "../../src/engine/collect.ts";

/**
 * Which steps run, and which a caller can decline.
 *
 * This exists because the sequence had drifted into five hand-copied variants,
 * and noise reduction is the open problem for pixel comparison — so every
 * improvement to settling had to be applied five times or four of them stayed
 * noisy. The value of the extraction is entirely in the flags being honest
 * about what each caller actually does.
 */

function makePage() {
  const calls: string[] = [];
  const page = {
    waitForTimeout: vi.fn(async () => {
      calls.push("wait");
    }),
    evaluate: vi.fn(async (fn: unknown) => {
      const src = String(fn);
      // `reloadIfOptionalFonts` and `waitForLayoutStable` both probe the page.
      if (src.includes("fonts")) calls.push("fonts-probe");
      return src.includes("fonts") ? { pending: 0, optional: 0 } : 0;
    }),
    reload: vi.fn(async () => {
      calls.push("reload");
    }),
    waitForLoadState: vi.fn(async () => undefined),
    waitForFunction: vi.fn(async () => undefined),
    locator: vi.fn(() => ({ count: vi.fn().mockResolvedValue(0) })),
    $$eval: vi.fn(async () => 0),
    viewportSize: () => ({ width: 100, height: 100 }),
  };
  return { page, calls };
}

describe("settlePage", () => {
  it("runs without throwing on a page that answers nothing useful", async () => {
    // Every step swallows its own failure — the point of settling is to be
    // best-effort, and a wedged probe must not take the capture with it.
    const { page } = makePage();
    await expect(settlePage(page as never, { waitMs: 0 })).resolves.toBeDefined();
  });

  it("waits the extra time when asked, and not when it is zero", async () => {
    const a = makePage();
    await settlePage(a.page as never, {
      waitMs: 1,
      scroll: false,
      fonts: false,
      layoutStable: false,
      stabilize: false,
    });
    expect(a.page.waitForTimeout).toHaveBeenCalled();

    const b = makePage();
    b.page.waitForTimeout.mockClear();
    await settlePage(b.page as never, {
      waitMs: 0,
      scroll: false,
      fonts: false,
      layoutStable: false,
      stabilize: false,
    });
    expect(b.page.waitForTimeout).not.toHaveBeenCalled();
  });

  it("reports the layout-settle reading when that step runs", async () => {
    const { page } = makePage();
    const r = await settlePage(page as never, { scroll: false, fonts: false, stabilize: false });
    expect(r.settle).toBeDefined();
  });

  it("omits the reading when the caller declines that step", async () => {
    // `undefined` and "the layout was stable" must not look alike — a caller
    // that skipped the measurement cannot later claim it passed.
    const { page } = makePage();
    const r = await settlePage(page as never, {
      layoutStable: false,
      scroll: false,
      fonts: false,
      stabilize: false,
    });
    expect(r.settle).toBeUndefined();
  });

  it("skipping the scroll also skips the skeleton wait by default", async () => {
    // They are one step in two parts: skeletons only appear where lazy content
    // was triggered, and nothing was triggered without the scroll.
    const { page } = makePage();
    page.waitForTimeout.mockClear();
    await settlePage(page as never, {
      scroll: false,
      fonts: false,
      layoutStable: false,
      stabilize: false,
    });
    expect(page.waitForTimeout).not.toHaveBeenCalled();
  });

  it("but a caller can still ask for the skeleton wait alone", async () => {
    const { page } = makePage();
    await expect(
      settlePage(page as never, {
        scroll: false,
        skeletons: true,
        fonts: false,
        layoutStable: false,
        stabilize: false,
      }),
    ).resolves.toBeDefined();
  });

  it("defaults to doing everything — declining is the thing you have to say", async () => {
    // The safe default is to wait longer. A caller that skips a step should
    // have written that down, which is also what makes the differences
    // between the five call sites readable.
    const { page } = makePage();
    const r = await settlePage(page as never);
    expect(r.settle).toBeDefined();
  });
});
