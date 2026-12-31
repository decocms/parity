import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { migrateCommand } from "../../src/commands/migrate.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

/** The hub asks `capture --pages` for one page per template of the inventory: none may be cut, and none may cost the rest. */
const opened: string[] = [];
const broken = new Set<string>();
const fakePage = () =>
  new Proxy({} as Record<string, unknown>, {
    get: (_t, name) => {
      if (name === "then") return undefined;
      if (name === "goto")
        return async (url: string) => {
          const path = new URL(url).pathname;
          opened.push(path);
          if (broken.has(path)) throw new Error("net::ERR_TIMED_OUT");
          return null;
        };
      if (name === "content") return async () => "<html></html>";
      return async () => undefined;
    },
  });

vi.mock("../../src/engine/browser.ts", async (orig) => ({
  ...(await orig<typeof import("../../src/engine/browser.ts")>()),
  launchBrowser: async () => ({ close: async () => undefined }),
  newContext: async () => ({ newPage: async () => fakePage(), close: async () => undefined }),
}));
vi.mock("../../src/extract/detect-components.ts", () => ({ detectComponents: async () => [] }));
vi.mock("../../src/engine/collect.ts", () => ({ settlePage: async () => undefined }));
vi.mock("../../src/engine/section-rendering.ts", () => ({ readSectionRendering: async () => [] }));
vi.mock("../../src/migrate/deferred.ts", () => ({
  trackDeferredFromStart: async () => undefined,
  resolveDeferredContent: async () => ({ found: 0, unresolved: [] }),
}));

let tmp: ReturnType<typeof makeTmpDir>;
const run = () => join(tmp.path, "acme.example.com");
beforeEach(() => {
  opened.length = 0;
  broken.clear();
  tmp = makeTmpDir();
  // Phase 1 (theme, assets) from its cache: this is about the pages.
  mkdirSync(run(), { recursive: true });
  const theme = {
    colors: {},
    fonts: {},
    tokens: { colors: [], fonts: [], spacing: [], radii: [], shadows: [] },
  };
  writeFileSync(join(run(), "theme.json"), JSON.stringify(theme));
  const assets = { platform: "custom", stack: null, assets: { icons: [], fontFiles: [] } };
  writeFileSync(join(run(), "assets.json"), JSON.stringify(assets));
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  tmp.cleanup();
  vi.restoreAllMocks();
});
const capture = (pages: string[]) =>
  migrateCommand({
    ...{ url: "https://acme.example.com", outDir: tmp.path, viewport: "desktop", format: "json" },
    ...{ noSourceHunt: true, noLlm: true, pages: pages.join(",") },
  });
const captured = () =>
  JSON.parse(readFileSync(join(run(), "capture.json"), "utf8")).pages.map(
    (p: { path: string }) => p.path,
  );

it("captures every page of the list past the sampling cap, and one that does not load costs only itself", async () => {
  const list = ["/", ...Array.from({ length: 19 }, (_, i) => `/t-${i}`)];
  broken.add("/t-3");
  expect(await capture(list)).toBe(0);
  expect(captured()).toEqual(list.filter((p) => p !== "/t-3"));
  // Again: the one that did not load is what the cache lacks, so the cut is made again.
  broken.clear();
  await capture(list);
  expect(captured()).toEqual(list);
  opened.length = 0;
  await capture(list);
  expect(opened).toEqual([]);
  // A page the first list did not have is captured, not answered from the cache.
  await capture([...list, "/new"]);
  expect(captured()).toContain("/new");
});

it("fails when no page loads: nothing captured is no plan", async () => {
  for (const p of ["/a", "/b"]) broken.add(p);
  await expect(capture(["/a", "/b"])).rejects.toThrow(
    "no page could be loaded: net::ERR_TIMED_OUT",
  );
});
