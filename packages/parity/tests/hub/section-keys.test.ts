/**
 * The section keys a live VTEX IO store's content names, joined to the plan's rows before porting (#1078, gap 9).
 * The decofile set is built by hand here, so every key the assertions read is in this file.
 */
import { describe, expect, it } from "vitest";
import { targetFile } from "../../src/hub/porting-input.ts";
import { folded, portedBy } from "../../src/hub/section-keys.ts";
import type { PlanComponent } from "../../src/migrate/plan.ts";
import { type DecofileSet, sectionKeys } from "../../src/migrate/vtex/decofile.ts";

const set: DecofileSet = {
  files: {
    ".deco/blocks/pages-home.json": {
      __resolveType: "page",
      sections: [
        { __resolveType: "site/sections/BannerCarousel.tsx", slides: [], interval: 5 },
        { __resolveType: "site/sections/ProductShelf.tsx", title: "New", collection: "137" },
      ],
    },
    ".deco/blocks/pages-pdp.json": {
      __resolveType: "page",
      sections: [{ __resolveType: "site/sections/ProductDetails.tsx" }],
    },
    ".deco/blocks/Header.json": { __resolveType: "site/sections/Header.tsx", links: [] },
    ".deco/blocks/Footer.json": { __resolveType: "site/sections/Footer.tsx", columns: [] },
  },
  assets: [],
  pages: [
    {
      path: "/",
      file: ".deco/blocks/pages-home.json",
      sections: ["site/sections/BannerCarousel.tsx", "site/sections/ProductShelf.tsx"],
    },
    {
      path: "/shirt/p",
      file: ".deco/blocks/pages-pdp.json",
      sections: ["site/sections/ProductDetails.tsx"],
    },
  ],
  unsourced: [],
  open: [],
};

const row = (name: string, o: Partial<PlanComponent> = {}) =>
  ({ name, status: "pending", scope: "page", file: null, selector: null, ...o }) as PlanComponent;

describe("sectionKeys", () => {
  const rows = [
    row("header", { role: "header", scope: "global" }),
    row("hero", { role: "hero" }),
    row("banner"),
    row("shelf", { role: "shelf" }),
    row("newsletter", { role: "newsletter" }),
  ];
  const pages = [
    { path: "/", components: ["hero", "banner", "shelf", "newsletter"] },
    { path: "/shirt/p", components: [] },
  ];
  const sk = sectionKeys(set, rows, pages);

  it("names each detected row by the key the content writes", () => {
    expect(Object.keys(sk.rows)).toHaveLength(rows.length);
    expect(sk.rows).toEqual({
      header: ["site/sections/Header.tsx"],
      hero: ["site/sections/BannerCarousel.tsx"],
      banner: ["site/sections/BannerCarousel.tsx"],
      shelf: ["site/sections/ProductShelf.tsx"],
      // Maps to nothing the content names: it keeps its own name, never a guessed key.
      newsletter: [],
    });
  });

  it("carries the props each key's decofiles hold, and each page's keys with its layout", () => {
    expect(sk.props["site/sections/ProductShelf.tsx"]).toEqual(["collection", "title"]);
    expect(sk.pages["/"]).toEqual([
      "site/sections/BannerCarousel.tsx",
      "site/sections/ProductShelf.tsx",
      "site/sections/Header.tsx",
      "site/sections/Footer.tsx",
    ]);
  });

  it("is not fooled by a row named like a key on no page that names it", () => {
    // A `ProductDetails` row the home shows: the home's content has no such key, so it maps to nothing.
    const only = sectionKeys(
      set,
      [row("ProductDetails")],
      [{ path: "/", components: ["ProductDetails"] }],
    );
    expect(only.rows).toEqual({ ProductDetails: [] });
  });
});

describe("folded and portedBy", () => {
  const plan = {
    components: [
      row("hero", { sectionKeys: ["site/sections/BannerCarousel.tsx"] }),
      row("banner", { sectionKeys: ["site/sections/BannerCarousel.tsx"] }),
      row("header", { scope: "global", sectionKeys: ["site/sections/Header.tsx"] }),
      row("newsletter", { sectionKeys: [] }),
    ],
  };

  it("ports one key once, by the first row in porting order", () => {
    expect([...folded(plan)]).toEqual([["banner", ["hero"]]]);
  });

  it("closes a folded row only once every row that ports its keys is done", () => {
    expect(portedBy(plan)).toEqual([]);
    const after = {
      components: plan.components.map((c) =>
        c.name === "hero" ? { ...c, status: "done" as const } : c,
      ),
    };
    expect(portedBy(after)).toEqual(["banner"]);
  });

  it("a row left out never holds a key for the others", () => {
    const skipped = {
      components: plan.components.map((c) =>
        c.name === "hero" ? { ...c, status: "skipped" as const } : c,
      ),
    };
    expect(folded(skipped).size).toBe(0);
  });
});

describe("targetFile", () => {
  it("puts a decided row in its key's file, and leaves an undecided one as it was", () => {
    const decided = row("hero", { sectionKeys: ["site/sections/BannerCarousel.tsx"] });
    expect(targetFile("/x", "faststore-deco-file", decided)).toBe(
      "src/components/sections/BannerCarousel.tsx",
    );
    expect(targetFile("/x", "faststore-deco-file", row("hero"))).toBe(
      "src/components/sections/Hero.tsx",
    );
    expect(targetFile("/x", "faststore-deco-file", row("newsletter", { sectionKeys: [] }))).toBe(
      "src/components/sections/Newsletter.tsx",
    );
  });
});
