import { describe, expect, it } from "vitest";
import {
  type MigrationPlan,
  buildMigrationPlan,
  mergePlanDecisions,
  pagePlan,
  planProgress,
  setComponentStatus,
} from "../../src/migrate/plan.ts";
import type { MigratedComponent, MigrationBundle } from "../../src/types/migrate.ts";

function live(role: string, over: Partial<MigratedComponent> = {}): MigratedComponent {
  return {
    role,
    selector: `#${role}`,
    html: "",
    computedStyles: null,
    screenshotPath: "",
    assets: { images: [], backgroundImages: [], fonts: [] },
    links: [],
    textContent: [],
    tailwind: [],
    interactions: [],
    scope: "page",
    ...over,
  };
}

const manifest = (role: string, over: Partial<MigratedComponent> = {}) =>
  live(role, {
    nameFrom: "manifest",
    liveType: `site/sections/${role}.tsx`,
    liveTypeAttr: "data-manifest-key",
    ...over,
  });

function bundle(over: Partial<MigrationBundle>): MigrationBundle {
  return {
    url: "https://site.test",
    timestamp: "2026-11-16T00:00:00.000Z",
    target: "tanstack-deco",
    pages: [],
    components: [],
    ...over,
  } as unknown as MigrationBundle;
}

const noSource = { kind: "live-only", label: "Live", dir: null };
const emptyInv = { components: [], notes: [] };

function build(b: MigrationBundle): MigrationPlan {
  return buildMigrationPlan({ bundle: b, source: noSource, inventory: emptyInv });
}

describe("buildMigrationPlan — what the capture learned about itself", () => {
  const cards = manifest("cards", {
    deferred: "fetched",
    children: [{ role: "carousel", selector: "#cards ul" }],
  });
  const cards2 = manifest("cards", { selector: "#cards-2", deferred: "rendered" });
  const text = manifest("text-image-section", { deferred: "rendered", wrapperSelector: "#w" });
  const guess = live("hero-banner", { nameFrom: "heuristic" });

  const plan = build(
    bundle({
      components: [cards, cards2, text, guess],
      pages: [
        {
          url: "https://site.test/",
          path: "/",
          kind: "home",
          components: [cards, cards2, text, guess],
          kindEvidence: "URL shape reads as home",
          deferral: {
            found: 3,
            resolvedByScroll: 1,
            resolvedByFetch: 1,
            unresolved: [
              {
                selector: "#s9",
                url: "/deco/render?n=9",
                reason: "request failed (non-2xx or blocked)",
              },
            ],
            complete: false,
          },
        },
        {
          url: "https://site.test/about",
          path: "/about",
          kind: "other",
          components: [],
          deferral: {
            found: 0,
            resolvedByScroll: 0,
            resolvedByFetch: 0,
            unresolved: [],
            complete: true,
          },
        },
      ] as never,
      discovery: { pages: "links", siteProfile: "content", profileEvidence: "no commerce signal" },
    }),
  );
  const row = (n: string) => plan.components.find((c) => c.name === n)!;

  it("rows from a declared type carry the live type, nameFrom and how the content was obtained", () => {
    expect(row("text-image-section")).toMatchObject({
      nameFrom: "manifest",
      liveType: "site/sections/text-image-section.tsx",
      deferred: "rendered",
      status: "pending",
    });
    expect(row("hero-banner")).toMatchObject({ nameFrom: "heuristic" });
    expect(row("hero-banner").liveType).toBeUndefined();
  });

  it("the same declared type seen twice is ONE row: first instance's evidence, fetched wins", () => {
    expect(plan.components.filter((c) => c.name === "cards")).toHaveLength(1);
    expect(row("cards")).toMatchObject({
      selector: "#cards",
      deferred: "fetched",
      children: [{ role: "carousel", selector: "#cards ul" }],
    });
  });

  it("a type on several pages is one row with a page count; per-page counts live on the page", () => {
    // `blog` appears 4x on each of three pages (a structural repeat per page): 3 pages, never "12 things".
    const blog = (n: number) => manifest("blog", { repeated: n });
    const p = build(
      bundle({
        components: [blog(4)],
        pages: [
          { path: "/a", kind: "other", components: [blog(4)] },
          { path: "/b", kind: "other", components: [blog(4)] },
          { path: "/c", kind: "other", components: [blog(4), manifest("cards")] },
          { path: "/d", kind: "other", components: [] },
        ] as never,
      }),
    );
    expect(p.components.find((c) => c.name === "blog")).toMatchObject({ pages: 3 });
    expect(p.components.find((c) => c.name === "blog")).not.toHaveProperty("instances");
    expect(p.pages.map((x) => x.instances)).toEqual([
      { blog: 4 },
      { blog: 4 },
      { blog: 4 },
      undefined,
    ]);
    // two different-signature captures of one type on a page add up on that page
    const two = build(
      bundle({
        components: [manifest("cards")],
        pages: [
          {
            path: "/",
            kind: "home",
            components: [manifest("cards"), manifest("cards", { repeated: 2 })],
          },
        ] as never,
      }),
    );
    expect(two.pages[0]!.instances).toEqual({ cards: 3 });
    expect(two.components[0]!.pages).toBe(1);
  });

  it("every row is written pending", () => {
    expect(plan.components.every((c) => c.status === "pending")).toBe(true);
    expect(plan.pages.every((p) => p.status === "pending")).toBe(true);
  });

  it("a page records its kind evidence and an INCOMPLETE deferral with the unresolved selectors", () => {
    const home = plan.pages.find((p) => p.path === "/")!;
    expect(home.kindEvidence).toBe("URL shape reads as home");
    expect(home.deferral?.complete).toBe(false);
    expect(home.deferral?.unresolved.map((u) => u.selector)).toEqual(["#s9"]);
  });

  it("FALSE POSITIVE: a page that had no deferred content carries no deferral field at all", () => {
    expect(plan.pages.find((p) => p.path === "/about")).not.toHaveProperty("deferral");
  });

  it("records how pages were discovered", () => {
    expect(plan.discovery).toMatchObject({ pages: "links", siteProfile: "content" });
  });

  it("FALSE POSITIVE: a capture with only guessed names and no discovery data builds the same rows as before, plus nameFrom", () => {
    const old = build(
      bundle({
        components: [live("header", { scope: "global" }), live("hero")],
        pages: [{ path: "/", kind: "home" }] as never,
      }),
    );
    expect(old.discovery).toBeUndefined();
    expect(old.components.map((c) => [c.name, c.selector, c.status])).toEqual([
      ["header", "#header", "pending"],
      ["hero", "#hero", "pending"],
    ]);
    for (const c of old.components) {
      expect(c.liveType).toBeUndefined();
      expect(c.deferred).toBeUndefined();
      expect(c.pages).toBeUndefined();
    }
  });
});

describe("mergePlanDecisions — new fields survive, decisions are kept", () => {
  const mk = (names: string[], extra: Partial<MigrationBundle> = {}) =>
    build(
      bundle({
        components: names.map((n) => manifest(n, { deferred: "fetched" })),
        pages: [{ path: "/", kind: "home" }] as never,
        ...extra,
      }),
    );

  it("carries a decided status onto a fresh row that has the new fields, and keeps those fields from the capture", () => {
    const previous = mk(["cards", "text"]);
    setComponentStatus(previous, "cards", "done");
    const fresh = mk(["cards", "text"], { discovery: { pages: "links" } });
    const { plan, carried } = mergePlanDecisions(fresh, previous);
    const cards = plan.components.find((c) => c.name === "cards")!;
    expect(cards).toMatchObject({
      status: "done",
      nameFrom: "manifest",
      deferred: "fetched",
      liveType: "site/sections/cards.tsx",
    });
    expect(carried).toEqual(["cards"]);
    expect(plan.discovery?.pages).toBe("links");
  });

  it("a decided row the capture stopped seeing is kept with its new fields intact", () => {
    const previous = mk(["gone"]);
    setComponentStatus(previous, "gone", "as-is");
    const { plan, keptUncaptured } = mergePlanDecisions(mk(["other"]), previous);
    expect(keptUncaptured).toEqual(["gone"]);
    expect(plan.components.find((c) => c.name === "gone")).toMatchObject({
      status: "as-is",
      nameFrom: "manifest",
      deferred: "fetched",
    });
  });

  it("a resumed capture that did not re-discover keeps the discovery the last one recorded", () => {
    const previous = mk(["a"], { discovery: { pages: "links", siteProfile: "content" } });
    const { plan } = mergePlanDecisions(mk(["a"]), previous);
    expect(plan.discovery).toEqual({ pages: "links", siteProfile: "content" });
  });

  it("an existing plan from before these fields still loads, merges and reports progress", () => {
    const legacy: MigrationPlan = {
      url: "https://old.test",
      timestamp: "2026-01-01T00:00:00.000Z",
      source: { kind: "live-only", label: "Live", dir: null, notes: [] },
      target: { name: null },
      pages: [{ path: "/", kind: "plp", status: "code", components: ["hero"] }],
      components: [
        {
          name: "hero",
          role: "hero",
          scope: "page",
          origin: "live-only",
          status: "done",
          file: null,
          selector: ".hero",
        },
      ],
    };
    const { plan } = mergePlanDecisions(
      build(bundle({ components: [live("hero")], pages: [{ path: "/", kind: "plp" }] as never })),
      legacy,
    );
    expect(plan.components[0]).toMatchObject({ name: "hero", status: "done" });
    expect(plan.pages[0]).toMatchObject({ kind: "plp", status: "code" });
    expect(planProgress(legacy).components.total).toBe(1);
    expect(pagePlan(legacy, "/")?.tasks?.map((t) => t.name)).toEqual(["hero"]);
  });
});
