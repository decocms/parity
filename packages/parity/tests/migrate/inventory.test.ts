import { describe, expect, it } from "vitest";
import {
  type Inventory,
  blockedPage,
  inventoryProgress,
  readStructure,
  unrecognised,
} from "../../src/migrate/inventory.ts";

const inventory = (over: Partial<Inventory> = {}): Inventory => ({
  version: 1,
  prod: "https://acme.example.com",
  startedAt: "2026-12-01T00:00:00.000Z",
  finishedAt: "2026-12-01T00:05:00.000Z",
  platform: null,
  status: "complete",
  bounds: { maxMs: 1, concurrency: 1, delayMs: 0, sample: 5, maxOther: 40, maxPages: 200 },
  sitemaps: { found: 1, read: 1, failed: [], urls: 10 },
  kinds: { home: { routes: 1, requested: 1, read: 1 }, pdp: { routes: 60, requested: 3, read: 3 } },
  outOfScope: 0,
  routesTotal: 61,
  routes: [],
  templates: [
    {
      id: "home-aaaa",
      kind: "home",
      sections: ["header", "hero", "footer"],
      viewportOnly: [],
      count: 1,
      examples: ["/"],
      members: ["/"],
      of: { routes: 1, read: 1 },
    },
    {
      id: "pdp-bbbb",
      kind: "pdp",
      sections: ["header", "buy-box", "footer"],
      viewportOnly: ["app-banner"],
      count: 3,
      examples: ["/a/p", "/b/p"],
      members: ["/a/p", "/b/p", "/c/p"],
      of: { routes: 60, read: 3 },
    },
  ],
  sections: ["header", "hero", "footer", "buy-box", "app-banner"].map((id) => ({
    id,
    templates: [],
    repeats: 1,
  })),
  attention: [],
  apps: [],
  ...over,
});

type Plan = Parameters<typeof inventoryProgress>[1];
const row = (name: string, status: string, extra: Record<string, unknown> = {}) => ({
  name,
  role: "section",
  scope: null,
  origin: "live",
  status,
  file: null,
  ...extra,
});
const plan = (components: ReturnType<typeof row>[], pages = [{ path: "/", kind: "home" }]): Plan =>
  ({ pages, components }) as unknown as Plan;

describe("inventory progress", () => {
  it("no inventory, or no plan: not measured, never 0 or 100", () => {
    const none = inventoryProgress(null, plan([row("header", "done")]));
    expect(none).toMatchObject({ measured: false, store: { pct: null } });
    expect(none.why).toContain("no inventory");

    const noPlan = inventoryProgress(inventory(), null);
    expect(noPlan.measured).toBe(false);
    expect(noPlan.store.pct).toBeNull();
    expect(noPlan.templates).toHaveLength(2);
    expect(noPlan.templates.map((t) => t.pct)).toEqual([null, null]);

    expect(inventoryProgress(inventory({ templates: [] }), plan([])).measured).toBe(false);
  });

  it("half of each template migrated, each template once in the store figure", () => {
    const p = inventoryProgress(
      inventory(),
      plan([
        row("Header", "done", { liveType: "header" }),
        row("hero", "pending"),
        row("footer", "partial"),
        row("buy-box", "pending"),
        row("app-banner", "as-is"),
      ]),
    );
    expect(p.measured).toBe(true);
    const [home, pdp] = p.templates;
    expect(home).toMatchObject({ sections: 3, migrated: 2, pending: 1, pct: 67 });
    // The phone-only row counts: it is part of the template, only not of its signature.
    expect(pdp).toMatchObject({ sections: 4, migrated: 3, pending: 1, pct: 75 });
    expect(p.store).toMatchObject({
      pct: 71,
      weighting: "each template once",
      templates: 2,
      measuredTemplates: 2,
    });
  });

  it("all migrated is 100", () => {
    const p = inventoryProgress(
      inventory(),
      plan(["header", "hero", "footer", "buy-box", "app-banner"].map((n) => row(n, "done"))),
    );
    expect(p.store.pct).toBe(100);
    expect(p.templates.every((t) => t.pct === 100)).toBe(true);
  });

  it("a left-out section is shown beside with its reason and does not raise the number", () => {
    const p = inventoryProgress(
      inventory(),
      plan([
        row("header", "done"),
        row("footer", "done"),
        row("buy-box", "skipped", {
          reference: { url: "", selector: null, note: "the checkout app serves it" },
        }),
        row("app-banner", "vanished"),
      ]),
    );
    const pdp = p.templates.find((t) => t.id === "pdp-bbbb");
    expect(pdp).toMatchObject({ sections: 4, migrated: 2, pending: 0, pct: 50 });
    expect(pdp?.leftOut).toEqual([
      { section: "buy-box", status: "skipped", reason: "the checkout app serves it" },
      { section: "app-banner", status: "vanished", reason: "marked vanished, no reason written" },
    ]);
  });

  it("a section with no plan row is pending and listed; a row for a section the inventory never saw is stale", () => {
    const p = inventoryProgress(
      inventory(),
      plan([row("header", "done"), row("OldBanner", "done", { liveType: "old-banner" })]),
    );
    const home = p.templates.find((t) => t.id === "home-aaaa");
    expect(home).toMatchObject({ migrated: 1, pending: 2, unplanned: ["hero", "footer"], pct: 33 });
    expect(p.stale).toEqual(["OldBanner"]);
  });

  it("a template no plan page stands for is an open item; a measured page brings its score", () => {
    const p = inventoryProgress(
      inventory(),
      plan([row("header", "done")]),
      new Map([["/", { score: 92, runId: "r1" }]]),
    );
    expect(p.uncovered).toEqual(["pdp-bbbb"]);
    expect(p.templates[0]?.score).toEqual({ value: 92, page: "/", runId: "r1" });
    expect(p.templates[1]?.score).toBeNull();
    // One pdp template: any plan pdp stands for it, whichever product it is.
    const covered = inventoryProgress(
      inventory(),
      plan(
        [row("header", "done")],
        [
          { path: "/", kind: "home" },
          { path: "/z/p", kind: "pdp" },
        ],
      ),
    );
    expect(covered.uncovered).toEqual([]);
  });
});

/** An IO page whose tree sits in a template of its own, with a body the server left empty. */
function splitPage(inlineAccount = false) {
  const theme = (id: string, component: string) => ({
    blockId: `acme.store@2.x:${id}`,
    component,
  });
  const extensions = {
    "store.home": theme("store.home", "vtex.render-runtime@8.1.0/LayoutContainer"),
    "store.home/$before_acme-header": theme("acme-header", "acme.store@2.5.1/Header"),
    "store.home/$around_storeWrapper": {
      blockId: "vtex.store@2.x:storeWrapper",
      component: "vtex.store@2.1.0/StoreWrapper",
    },
    "store.home/$around_storeWrapper/overlay": theme("overlay", "vtex.admin-pages@4.5.3/Overlay"),
    "store.home/$after_footer": theme("footer", "acme.store-footer@3.2.0/Footer"),
    "store.home/$after_pixels": {
      blockId: "vtex.pixel-interfaces@1.x:pixels",
      component: "vtex.render-runtime@8.1.0/ExtensionContainer",
    },
    "store.home/flex-layout.row#hero": theme("flex-layout.row#hero", "vtex.flex-layout@0.2.6/Flex"),
    "store.home/visibility-layout#faq": {
      ...theme("visibility-layout#faq", "vtex.visibility-layout@0.2.1/VisibilityLayout"),
      props: { visible: false },
    },
    "store.home/$before_acme-header/search-bar": theme("search-bar", "vtex.search@2.1.0/Bar"),
    "store.home/$after_pixels/pixel.tags": theme("pixel.tags", "thirdco.tags@1.4.0/index"),
    "store.home/flex-layout.row#hero/reviews": theme("reviews", "thirdco.reviews@2.0.1/Stars"),
  };
  const runtime = JSON.stringify({ account: "acme", page: "store.home" });
  const template = (field: string, json: string) =>
    `<template data-type="json" data-varname="__RUNTIME__"${field}>\n <script>${json}</script>\n</template>`;
  return `<html><body><div class="render-container"></div>
${inlineAccount ? `<script>__RUNTIME__ = ${runtime}</script>` : template("", runtime)}
${template(' data-field="extensions"', JSON.stringify(extensions))}
${template(' data-field="queryData"', "[]")}</body></html>`;
}

describe("reading a page", () => {
  it.each([false, true])(
    "a VTEX IO tree in its own template: header first, footer last, the app from the component (account inline: %s)",
    (inline) => {
      const s = readStructure(splitPage(inline));
      expect(s.platform).toBe("vtex");
      expect(s.sections.map((x) => [x.id, x.app?.name, x.app?.origin, x.viewport])).toEqual([
        ["acme-header", "store", "own", undefined],
        ["flex-layout.row#hero", "flex-layout", "native", undefined],
        // Switched off in the content, on every device: not a viewport.
        ["visibility-layout#faq", "visibility-layout", "native", undefined],
        ["footer", "store-footer", "own", undefined],
      ]);
      const used = (name: string) => s.apps?.filter((a) => a.app.name === name).map((a) => a.in);
      expect(used("reviews")).toEqual(["flex-layout.row#hero"]);
      expect(used("search")).toEqual(["acme-header"]);
      expect(used("tags")).toEqual(["$after_pixels"]);
      expect(used("render-runtime")).toEqual([]);
    },
  );

  it("one anonymous wrapper is not a structure; one named row, or a platform's one section, is", () => {
    const shell = readStructure(
      `<html><body><div class="shell"><p>Text</p><a href="/a">A</a></div></body></html>`,
    );
    expect(unrecognised(shell)).toBeNull(); // two rows inside: walked through
    const read = (body: string) => unrecognised(readStructure(`<html><body>${body}</body></html>`));
    expect(read(`<div class="shell"><a href="/a">A</a></div><script></script>`)).toBeNull();
    expect(read(`<div class="styles"></div><div class="shell"><p>Text</p></div>`)).toContain(
      "one anonymous block (div.shell)",
    );
    expect(read(`<main><section class="hero">Text</section></main>`)).toBeNull();
    expect(read(`<div></div><div data-section="hero">Text</div>`)).toBeNull();
    expect(unrecognised({ platform: "deco", sections: [{ id: "div.x" }] })).toBeNull();
  });

  it("content never changes the sections; hashed class names lose their hash", () => {
    const page = (name: string, cls: string) =>
      `<html><body><header class="Header_root__a1b2c">h</header><main><section class="${cls}"><h1>${name}</h1></section></main><footer>f</footer></body></html>`;
    const a = readStructure(page("Blue shirt", "pdp-main css-1x2y3z"));
    const b = readStructure(page("Red trousers $40", "pdp-main css-9q8w7e"));
    expect(a.sections.length).toBe(3);
    expect(a).toEqual(b);
    expect(a.sections.map((s) => s.id)).toEqual([
      "header.header_root",
      "section.pdp-main",
      "footer",
    ]);
  });

  it("a challenge or a refusal is blocked; a real page that mentions it is not", () => {
    expect(blockedPage(403, "<html><body>hi</body></html>")).toContain("refused");
    expect(
      blockedPage(200, "<html><title>Just a moment...</title><body>x</body></html>"),
    ).toContain("challenge");
    const article = `<html><body><h1>Access Denied: a review</h1><p>${"words ".repeat(400)}</p></body></html>`;
    expect(blockedPage(200, article)).toBeNull();
    expect(blockedPage(404, "<html><body>Access Denied</body></html>")).toBeNull();
  });
});
