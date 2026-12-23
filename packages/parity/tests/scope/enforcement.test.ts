import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { routesAddCommand, routesRemoveCommand, routesSetCommand, routesShowCommand, routesPreviewFor } from "../../src/commands/routes.ts";
import { resolveSitemapUrls } from "../../src/diff/sitemap.ts";
import { discoverPagesFromSitemap } from "../../src/engine/sitemap-discover.ts";
import { normalizeCrawlPath } from "../../src/engine/crawl.ts";
import { loadRoutesScope } from "../../src/scope/routes.ts";
import { mockFetch } from "../helpers/mock-fetch.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const scope = { allow: ["/lookbook", "/lookbook/**"], deny: [] as string[] };
// A blog under /lookbook on a domain whose sitemap is mostly another stack's storefront.
const sitemap = `<urlset>${[
  "/lookbook",
  "/lookbook/blog/dicas",
  "/brand-x",
  "/eletrodomesticos/fogao",
  "/cafeteira-x/p",
  "/account",
]
  .map((p) => `<url><loc>https://x.com${p}</loc></url>`)
  .join("")}</urlset>`;

let restore: (() => void) | undefined;
afterEach(() => restore?.());

describe("sitemap choke point", () => {
  it("keeps only allowed URLs, and unscoped keeps all (floor: the fixture has 6)", async () => {
    restore = mockFetch({ "https://x.com/sitemap.xml": { status: 200, body: sitemap } }).restore;
    const all = await resolveSitemapUrls("https://x.com", undefined, { decoFallback: false });
    expect(all).toHaveLength(6);
    const scoped = await resolveSitemapUrls("https://x.com", undefined, { decoFallback: false, scope });
    expect(scoped.map((u) => new URL(u).pathname)).toEqual(["/lookbook", "/lookbook/blog/dicas"]);
  });

  it("the visual sample never contains a storefront PLP/PDP, and no `/` home slot when / is out", async () => {
    restore = mockFetch({ "https://x.com/sitemap.xml": { status: 200, body: sitemap } }).restore;
    const sample = await discoverPagesFromSitemap("https://x.com", { sampleSize: 5, scope });
    const paths = sample.all.map((p) => p.path);
    expect(paths.length).toBeGreaterThan(0);
    expect(paths.every((p) => p.startsWith("/lookbook"))).toBe(true);
    expect(paths).not.toContain("/");
  });

  it("a scope that removes every URL leaves an EMPTY sample, which callers must treat as 'nothing compared'", async () => {
    restore = mockFetch({ "https://x.com/sitemap.xml": { status: 200, body: sitemap } }).restore;
    const sample = await discoverPagesFromSitemap("https://x.com", { sampleSize: 5, scope: { allow: ["/nothing-here"], deny: [] } });
    expect(sample.all).toEqual([]);
  });
});

describe("crawl normalization", () => {
  it("normalizeCrawlPath is unchanged (the allow-list is applied at enqueue, not here)", () => {
    expect(normalizeCrawlPath("/eletrodomesticos", "https://x.com")).toBe("/eletrodomesticos");
  });
});

describe("parity routes", () => {
  const quiet = () => {
    const o = console.log;
    const e = console.error;
    console.log = () => {};
    console.error = () => {};
    return () => {
      console.log = o;
      console.error = e;
    };
  };

  it("set/add/remove round trip, last allow cannot be removed, unknown pattern refused", () => {
    const t = makeTmpDir();
    const un = quiet();
    try {
      expect(routesSetCommand({ dir: t.path, allow: "/lookbook,/lookbook/**" })).toBe(0);
      expect(routesAddCommand({ dir: t.path, pattern: "/lookbook/draft/**", asDeny: true })).toBe(0);
      expect(loadRoutesScope(t.path)?.deny).toEqual(["/lookbook/draft/**"]);
      expect(routesRemoveCommand({ dir: t.path, pattern: "/nope" })).toBe(2);
      expect(routesRemoveCommand({ dir: t.path, pattern: "/lookbook" })).toBe(0);
      expect(routesRemoveCommand({ dir: t.path, pattern: "/lookbook/**" })).toBe(2); // would empty allow
      expect(loadRoutesScope(t.path)?.allow).toEqual(["/lookbook/**"]);
      expect(routesSetCommand({ dir: t.path, allow: "" })).toBe(2);
      const events = readFileSync(join(t.path, "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
      expect(events.filter((e) => e.type === "routes-changed").length).toBe(3);
    } finally {
      un();
      t.cleanup();
    }
  });

  it("show: absent is unscoped (0), invalid is exit 2", () => {
    const t = makeTmpDir();
    const un = quiet();
    try {
      expect(routesShowCommand({ dir: t.path })).toBe(0);
      require("node:fs").writeFileSync(join(t.path, "routes.json"), '{"allow":[]}');
      expect(routesShowCommand({ dir: t.path })).toBe(2);
    } finally {
      un();
      t.cleanup();
    }
  });

  it("preview reads plan pages and touched routes", () => {
    const t = makeTmpDir();
    try {
      require("node:fs").writeFileSync(
        join(t.path, "migration-plan.json"),
        JSON.stringify({ pages: [{ path: "/lookbook/a" }, { path: "/brand-x" }] }),
      );
      const p = routesPreviewFor(t.path, scope);
      expect(p.plan).toEqual({ in: ["/lookbook/a"], out: ["/brand-x"] });
    } finally {
      t.cleanup();
    }
  });
});

describe("--routes is declared on every URL-discovering command", () => {
  it("capture and cache-gap (built by name-taking factories) declare it too", () => {
    const src = readFileSync(join(__dirname, "../../src/cli.ts"), "utf8");
    expect(src.split('"--routes <path>"').length - 1).toBeGreaterThanOrEqual(10);
  });
  it("floor + every listed command exposes it", () => {
    const src = readFileSync(join(__dirname, "../../src/cli.ts"), "utf8");
    const cmds = ["run", "e2e", "sweep", "cache", "loadtest", "vitals", "benchmark", "extract"];
    expect(cmds.length).toBeGreaterThan(5);
    for (const c of cmds) {
      const i = src.search(new RegExp(`\\.command\\("${c}"\\)`));
      expect(i, c).toBeGreaterThan(-1);
      const next = src.indexOf(".command(", i + 20);
      expect(src.slice(i, next === -1 ? undefined : next), c).toContain('"--routes <path>"');
    }
  });
});
