import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Window } from "happy-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { menusInChrome, migrateCommand } from "../../src/commands/migrate.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

/** The hub asks `capture --pages` for one page per template of the inventory: none may be cut, and none may cost the rest. */
const opened: string[] = [];
const broken = new Set<string>();
/** The process dies while it reads this page. */
let cutAt = "";
/** Pages open now, and the most there were. */
const open = { now: 0, most: 0 };
/** How long a page takes to load, so a later one can be ready first. */
const slow = new Map<string, number>();
const fakePage = () => {
  let here = "";
  return new Proxy({} as Record<string, unknown>, {
    get: (_t, name) => {
      if (name === "then") return undefined;
      if (name === "goto")
        return async (url: string) => {
          const path = new URL(url).pathname;
          here = path;
          opened.push(path);
          open.most = Math.max(open.most, ++open.now);
          await new Promise((r) => setTimeout(r, slow.get(path) ?? 0));
          if (broken.has(path)) throw new Error("net::ERR_TIMED_OUT");
          return null;
        };
      if (name === "close")
        return async () => {
          if (here) open.now--;
          here = "";
        };
      if (name === "url") return () => here;
      if (name === "content") return async () => "<html></html>";
      return async () => undefined;
    },
  });
};

vi.mock("../../src/engine/browser.ts", async (orig) => ({
  ...(await orig<typeof import("../../src/engine/browser.ts")>()),
  launchBrowser: async () => ({ close: async () => undefined }),
  newContext: async () => ({ newPage: async () => fakePage(), close: async () => undefined }),
}));
vi.mock("../../src/extract/detect-components.ts", () => ({
  detectComponents: async (page: { url(): string }) => {
    if (page.url() === cutAt) throw new Error("cut");
    return [];
  },
}));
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
  cutAt = "";
  Object.assign(open, { now: 0, most: 0 });
  slow.clear();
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

it("a capture that was cut goes on from the page it was at, and only for the same request", async () => {
  cutAt = "/c";
  await expect(capture(["/a", "/b", "/c", "/d"])).rejects.toThrow("cut");
  cutAt = "";
  opened.length = 0;
  expect(await capture(["/a", "/b", "/c", "/d"])).toBe(0);
  expect(opened).toEqual(["/c", "/d"]);
  expect(captured()).toEqual(["/a", "/b", "/c", "/d"]);
  expect(existsSync(join(run(), "capture.partial.json"))).toBe(false);

  cutAt = "/y";
  await expect(capture(["/x", "/y"])).rejects.toThrow("cut");
  cutAt = "";
  opened.length = 0;
  await capture(["/x", "/z"]); // another list: nothing of the cut one may end in this plan
  // Resolving a list it has not seen opens the home first; the pages it cuts are the two asked for.
  expect(opened.filter((p) => p !== "/")).toEqual(["/x", "/z"]);
  expect(captured()).toEqual(["/x", "/z"]);
});

it("the next pages load while one is cut, and the plan keeps the order of the list", async () => {
  const list = ["/a", "/b", "/c", "/d", "/e", "/f", "/g"];
  slow.set("/a", 60); // the first is the last to be ready
  broken.add("/d");
  expect(await capture(list)).toBe(0);
  expect(captured()).toEqual(list.filter((p) => p !== "/d"));
  expect(open.most).toBe(3);
  expect(open.now).toBe(0); // the one that did not load is closed too
});

describe("menus of a header already captured", () => {
  const html =
    '<header id="h"><nav id="m1"></nav><section id="s1"></section></header><main><nav id="m2"></nav><section id="s2"></section></main>';
  const detected = [
    { role: "header", selector: "#h" },
    { role: "submenu-nav", selector: "#m1" },
    { role: "product-carousel", selector: "#s1" },
    { role: "category-menu", selector: "#m2" },
    { role: "hero", selector: "#s2" },
  ];
  const skipped = async (seen: string[]) => {
    const { document } = new Window();
    document.body.innerHTML = html;
    vi.stubGlobal("document", document);
    const page = { evaluate: async (f: (a: unknown) => unknown, a: unknown) => f(a) } as never;
    const out = [...(await menusInChrome(page, detected, new Set(seen)))];
    vi.unstubAllGlobals();
    return out;
  };
  it("are not cut again; a section inside a header detected too wide, and a menu of the page, are", async () => {
    expect(await skipped(["header"])).toEqual(["#m1"]);
  });
  it("are cut on the page where the header is first seen", async () => {
    expect(await skipped([])).toEqual([]);
  });
});
