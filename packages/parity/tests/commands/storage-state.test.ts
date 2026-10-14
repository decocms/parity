import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { heatmapCommand } from "../../src/commands/heatmap.ts";
import { captureViewportVariants, migrateCommand } from "../../src/commands/migrate.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

/**
 * Issue #458: a logged-in page needs its storageState to reach `newContext`, or both sides
 * measure the /login redirect. `newContext` throws after recording its options, so nothing
 * opens a page — the only thing under test is what each command asked the browser for.
 */
const newContext = vi.fn(async (_browser: unknown, _opts: Record<string, unknown>) => {
  throw new Error("no browser in this test");
});

vi.mock("../../src/engine/browser.ts", async (orig) => ({
  ...(await orig<typeof import("../../src/engine/browser.ts")>()),
  launchBrowser: vi.fn(async () => ({ close: vi.fn(async () => undefined) })),
  newContext: (browser: unknown, opts: Record<string, unknown>) => newContext(browser, opts),
}));

const heatmapBase = {
  prod: "https://prod.example.com/account",
  cand: "https://cand.example.com/account",
  viewports: "desktop",
  wait: "0",
  json: true,
};

describe("storageState threading", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  beforeEach(() => {
    newContext.mockClear();
    tmp = makeTmpDir();
  });
  afterEach(() => {
    tmp.cleanup();
    vi.restoreAllMocks();
  });

  it("heatmap sends each side its own file", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    await heatmapCommand({
      ...heatmapBase,
      outDir: tmp.path,
      prodStorageState: ".auth/prod.json",
      candStorageState: ".auth/cand.json",
    });
    const files = newContext.mock.calls.map(([, opts]) => opts.storageState);
    expect(files).toContain(".auth/prod.json");
    expect(files).toContain(".auth/cand.json");
  });

  it("heatmap stays anonymous by default", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    await heatmapCommand({ ...heatmapBase, outDir: tmp.path });
    expect(newContext).toHaveBeenCalled();
    for (const [, opts] of newContext.mock.calls) expect(opts).not.toHaveProperty("storageState");
  });

  it("capture forwards --storage-state, and sends none without it", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const base = {
      url: "https://prod.example.com",
      viewport: "desktop",
      format: "json",
      noSourceHunt: true,
      noLlm: true,
    };
    await expect(
      migrateCommand({ ...base, outDir: tmp.path, storageState: ".auth/prod.json" }),
    ).rejects.toThrow("no browser");
    expect(newContext.mock.calls[0]?.[1]).toMatchObject({ storageState: ".auth/prod.json" });

    newContext.mockClear();
    await expect(migrateCommand({ ...base, outDir: tmp.path })).rejects.toThrow("no browser");
    expect(newContext.mock.calls[0]?.[1]).not.toHaveProperty("storageState");
  });

  it("capture's --component-viewports pass logs in too", async () => {
    // A failed extra viewport is recorded, not thrown — only the options matter here.
    await captureViewportVariants({} as never, "https://x.test/", ["desktop"], [], tmp.path, {
      storageState: ".auth/prod.json",
    });
    expect(newContext.mock.calls[0]?.[1]).toMatchObject({ storageState: ".auth/prod.json" });
  });
});
