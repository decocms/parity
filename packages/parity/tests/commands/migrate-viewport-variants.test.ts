import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MigratedComponent } from "../../src/types/migrate.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

/**
 * `--component-viewports` re-reads every component at the extra viewports.
 * The browser is faked: what is under test is how a failure at one viewport
 * is recorded — a page that will not load or a read that errors must come out
 * as `failed`, never as `absent` (which claims the component is not rendered
 * there), and never abort the capture.
 */

const goto = vi.fn<(viewport: string) => Promise<void>>();
const artifacts = vi.fn();

vi.mock("../../src/engine/browser.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/engine/browser.ts")>()),
  newContext: vi.fn(async (_browser: unknown, opts: { viewport: string }) => ({
    newPage: async () => ({
      goto: () => goto(opts.viewport),
      waitForLoadState: async () => undefined,
      screenshot: async () => Buffer.from("full"),
      // Deferred-content resolution reads the page; this page has none.
      url: () => "https://x.test/",
      evaluate: async () => [],
      addInitScript: async () => undefined,
      waitForTimeout: async () => undefined,
      close: async () => undefined,
    }),
    close: async () => undefined,
  })),
}));
vi.mock("../../src/engine/collect.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/engine/collect.ts")>()),
  settlePage: vi.fn(async () => undefined),
}));
vi.mock("../../src/engine/section-capture.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/engine/section-capture.ts")>()),
  captureSectionArtifacts: (...args: unknown[]) => artifacts(...args),
  // Screenshot "fails" so only the HTML path is exercised.
  captureSectionScreenshot: vi.fn(async () => "no screenshot in test"),
}));

const { captureViewportVariants } = await import("../../src/commands/migrate.ts");

function component(role: string, runDir: string) {
  const migrated = {
    role,
    selector: `[data-role="${role}"]`,
    html: `<div data-role="${role}">x</div>`,
    screenshotPath: join(runDir, role, "screenshot.png"),
  } as unknown as MigratedComponent;
  return { migrated, componentDir: join(runDir, role) };
}

let tmp: ReturnType<typeof makeTmpDir>;
beforeEach(() => {
  tmp = makeTmpDir();
  goto.mockReset().mockResolvedValue(undefined);
  artifacts.mockReset();
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  tmp.cleanup();
  vi.restoreAllMocks();
});

describe("captureViewportVariants", () => {
  it("a viewport that will not load is recorded as failed, the rest still runs, nothing is absent", async () => {
    goto.mockImplementation(async (vp) => {
      if (vp === "tablet") throw new Error("page.goto: Timeout 30000ms exceeded.\nCall log: …");
    });
    // desktop reads fine but differs, so it shows up as a real variant
    artifacts.mockImplementation(async (_page: unknown, opts: { selector: string }) => ({
      html: `<div ${opts.selector.slice(1, -1)}>desktop</div>`,
      styles: null,
    }));
    const captured = [component("header", tmp.path), component("footer", tmp.path)];

    await expect(
      captureViewportVariants(
        {} as never,
        "https://x.test/",
        ["tablet", "desktop"],
        captured,
        tmp.path,
      ),
    ).resolves.toBeUndefined();

    expect(captured).toHaveLength(2);
    for (const { migrated } of captured) {
      const variants = migrated.viewportVariants ?? [];
      expect(variants.map((v) => v.viewport)).toEqual(["tablet", "desktop"]);
      expect(variants[0]?.failed).toMatch(/^tablet load failed: page\.goto: Timeout/);
      expect(variants[0]).not.toHaveProperty("absent");
      expect(variants[1]?.html).toContain("desktop");
      expect(variants.some((v) => v.absent)).toBe(false);
    }
  });

  it("a read error is failed, not absent", async () => {
    artifacts.mockResolvedValue({
      html: null,
      htmlError: "falha lendo HTML: target closed",
      styles: null,
    });
    const captured = [component("header", tmp.path)];
    await captureViewportVariants({} as never, "https://x.test/", ["desktop"], captured, tmp.path);
    expect(captured[0]!.migrated.viewportVariants).toEqual([
      { viewport: "desktop", failed: "falha lendo HTML: target closed" },
    ]);
  });

  it("a selector that truly matched nothing is absent", async () => {
    artifacts.mockResolvedValue({
      html: null,
      htmlError: "seletor não casou nenhum elemento",
      htmlNoMatch: true,
      styles: null,
    });
    const captured = [component("header", tmp.path)];
    await captureViewportVariants({} as never, "https://x.test/", ["desktop"], captured, tmp.path);
    expect(captured[0]!.migrated.viewportVariants).toEqual([{ viewport: "desktop", absent: true }]);
  });
});
