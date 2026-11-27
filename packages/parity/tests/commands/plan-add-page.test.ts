import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { planAddComponentCommand, planAddPageCommand } from "../../src/commands/plan.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const base = {
  url: "https://clinic.example",
  timestamp: "2026-10-01T00:00:00Z",
  source: { kind: "custom", label: "Custom", dir: null, notes: [] },
  target: { name: "tanstack-deco" },
  pages: [
    { path: "/", kind: "home", status: "done", components: ["header", "hero"] },
    { path: "/blog", kind: "other", status: "code", components: ["post-list"] },
  ],
  components: [],
};

describe("plan add-page", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  afterEach(() => {
    tmp.cleanup();
    vi.restoreAllMocks();
  });
  const seed = (extra: object = {}) => {
    tmp = makeTmpDir();
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    writeFileSync(join(tmp.path, "migration-plan.json"), JSON.stringify({ ...base, ...extra }));
    return tmp.path;
  };
  const pages = (dir: string) =>
    JSON.parse(readFileSync(join(dir, "migration-plan.json"), "utf8")).pages as {
      path: string;
      kind: string;
      status: string;
      components?: string[];
      kindEvidence?: string;
    }[];

  it("adds a missing page as pending, leaves every existing row byte-for-byte alone", () => {
    const dir = seed();
    expect(planAddPageCommand(dir, "/faq", { kind: "institutional" })).toBe(0);
    const p = pages(dir);
    expect(p).toHaveLength(3); // floor: 2 existing + 1 added
    expect(p.slice(0, 2)).toEqual(base.pages);
    expect(p[2]).toMatchObject({ path: "/faq", kind: "institutional", status: "pending" });
    expect(p[2]!.components).toBeUndefined(); // unknown, not "none"
    expect(p[2]!.kindEvidence).toMatch(/--kind institutional/);
  });

  it("MERGE: a page already in the plan keeps its status, kind and components", () => {
    const dir = seed();
    for (const again of ["/blog", "blog", "/blog/", "https://clinic.example/blog"]) {
      expect(planAddPageCommand(dir, again, { kind: "plp" })).toBe(0);
    }
    expect(pages(dir)).toEqual(base.pages);
  });

  it("without --kind a content site never gets a storefront kind from the URL shape", () => {
    const dir = seed({
      discovery: { pages: "explicit", siteProfile: "content", profileEvidence: "none" },
    });
    planAddPageCommand(dir, "/cirurgia-robotica", {});
    expect(pages(dir).at(-1)).toMatchObject({ path: "/cirurgia-robotica", kind: "other" });
  });

  it("FALSE POSITIVE: on a commerce plan the same shape keeps its storefront kind", () => {
    const dir = seed({
      discovery: { pages: "sitemap", siteProfile: "commerce", profileEvidence: "vtex" },
    });
    planAddPageCommand(dir, "/vestido-azul/p", {});
    expect(pages(dir).at(-1)).toMatchObject({ kind: "pdp" });
  });

  it("rejects another origin and an empty --kind without touching the plan", () => {
    const dir = seed();
    expect(planAddPageCommand(dir, "https://elsewhere.example/x", {})).toBe(1);
    expect(planAddPageCommand(dir, "/x", { kind: "  " })).toBe(2);
    expect(pages(dir)).toEqual(base.pages);
  });

  it("fails when there is no plan", () => {
    tmp = makeTmpDir();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(planAddPageCommand(tmp.path, "/x", {})).toBe(1);
  });

  it("a plan built from a design has no site URL: a bare path is still a page", () => {
    // `parity design plan` writes url "". `new URL("/x", "")` throws, and every path was "invalid".
    const dir = seed({ url: "", pages: [] });
    expect(planAddPageCommand(dir, "/guide", { kind: "other" })).toBe(0);
    expect(pages(dir)).toEqual([expect.objectContaining({ path: "/guide", status: "pending" })]);
    // A full URL has no origin to be checked against: refused, not silently reduced to its path.
    expect(planAddPageCommand(dir, "https://shop.example/other", {})).toBe(1);
    expect(pages(dir)).toHaveLength(1);
  });

  describe("plan add-component", () => {
    const comps = (dir: string) => JSON.parse(readFileSync(join(dir, "migration-plan.json"), "utf8")).components;
    it("adds a manual row on a page that exists, once", () => {
      const dir = seed();
      expect(planAddComponentCommand(dir, "GuideHero", { page: "/blog" })).toBe(0);
      expect(planAddComponentCommand(dir, "guide-hero", { page: "/blog" })).toBe(0);
      expect(comps(dir)).toEqual([expect.objectContaining({ name: "GuideHero", origin: "manual", status: "pending" })]);
      expect(pages(dir)[1]!.components).toEqual(["post-list", "GuideHero"]);
    });
    it("an unknown page is refused and nothing is written", () => {
      const dir = seed();
      expect(planAddComponentCommand(dir, "GuideHero", { page: "/nowhere" })).toBe(1);
      expect(comps(dir)).toEqual([]);
      expect(pages(dir)).toEqual(base.pages);
    });
    it("--design-node without --selector fails like set-reference does", () => {
      const dir = seed();
      expect(planAddComponentCommand(dir, "GuideHero", { page: "/blog", designNode: "design/source.fig#1:2" })).toBe(1);
    });
  });
});
