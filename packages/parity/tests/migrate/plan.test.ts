import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  type MigrationPlan,
  type PlanComponent,
  buildMigrationPlan,
  disposition,
  loadPlan,
  mergePlanDecisions,
  mergeScopedBoards,
  pageColumn,
  pagePlan,
  planBoard,
  planProgress,
  provenanceCounts,
  recordTouch,
  savePlan,
  setComponentProvenance,
  setComponentReference,
  setComponentStatus,
  setComponentVerified,
  setPageStatus,
  syntheticSourceComponents,
  totalTouches,
} from "../../src/migrate/plan.ts";
import type { SourceComponent, SourceInventory } from "../../src/migrate/sources/types.ts";
import type { MigratedComponent, MigrationBundle } from "../../src/types/migrate.ts";

/** Minimal live component — buildMigrationPlan only reads role + scope. */
function live(role: string, scope: "global" | "page"): MigratedComponent {
  return {
    role,
    selector: `.${role}`,
    html: "",
    computedStyles: null,
    screenshotPath: "",
    assets: { images: [], backgroundImages: [], fonts: [] },
    links: [],
    textContent: [],
    tailwind: [],
    interactions: [],
    scope,
  };
}

/** Minimal bundle — only the fields buildMigrationPlan touches are real. */
function bundleOf(
  components: MigratedComponent[],
  pages?: { path: string; kind: string; components?: MigratedComponent[] }[],
): MigrationBundle {
  return {
    url: "https://shop.example",
    timestamp: "2026-08-19T00:00:00.000Z",
    target: "faststore",
    pages: pages ?? [{ path: "/", kind: "home" }],
    components,
  } as unknown as MigrationBundle;
}

function src(name: string, role: string, scope: "global" | "page" | null): SourceComponent {
  return { name, file: `src/sections/${name}.tsx`, role, scope };
}

function inv(components: SourceComponent[], notes: string[] = []): SourceInventory {
  return { components, notes };
}

describe("where a section's content comes from on prod", () => {
  const on = (role: string, rendering?: MigratedComponent["rendering"]) => ({
    ...{ ...live(role, "page"), rendering },
  });
  const planOf = (home: MigratedComponent[], pdp: MigratedComponent[]) =>
    buildMigrationPlan({
      bundle: bundleOf(
        [...home, ...pdp],
        [
          { path: "/", kind: "home", components: home },
          { path: "/p", kind: "pdp", components: pdp },
        ],
      ),
      source: { kind: "live-only", label: "", dir: null },
      inventory: { components: [], notes: [] } as unknown as SourceInventory,
    });
  const of = (p: MigrationPlan, name: string) => p.components.find((c) => c.name === name);

  it("is one value when every page agrees, page by page when not, and absent when nobody read it", () => {
    const p = planOf(
      [on("hero", "server"), on("shelf", "server"), on("faq", "unknown"), on("old")],
      [on("hero", "server"), on("shelf", "deferred")],
    );
    expect(of(p, "hero")?.rendering).toEqual({ mode: "server" });
    expect(of(p, "faq")?.rendering).toEqual({ mode: "unknown" });
    const pages = { "/": "server", "/p": "deferred" };
    expect(of(p, "shelf")?.rendering).toEqual({ mode: "mixed", pages });
    expect(of(p, "old")).not.toHaveProperty("rendering");
  });

  it("survives a re-capture that did not read it, and is replaced by one that did", () => {
    const before = planOf([on("hero", "server")], []);
    const again = (mode?: MigratedComponent["rendering"]) =>
      of(mergePlanDecisions(planOf([on("hero", mode)], []), before).plan, "hero")?.rendering;
    expect(again()).toEqual({ mode: "server" });
    expect(again("deferred")).toEqual({ mode: "deferred" });
  });
});

describe("buildMigrationPlan — origin reconciliation", () => {
  it("tags a component present in both code and live capture as `both`", () => {
    const plan = buildMigrationPlan({
      bundle: bundleOf([live("Hero", "page")]),
      source: { kind: "deco-fresh", label: "Deco/Fresh", dir: "/repo" },
      inventory: inv([src("Hero", "section", "page")]),
    });
    const hero = plan.components.find((c) => c.name === "Hero");
    expect(hero?.origin).toBe("both");
    expect(hero?.file).toBe("src/sections/Hero.tsx");
  });

  it("tags a code-only component as `source-only`", () => {
    const plan = buildMigrationPlan({
      bundle: bundleOf([]),
      source: { kind: "deco-fresh", label: "Deco/Fresh", dir: "/repo" },
      inventory: inv([src("UnusedBanner", "section", "page")]),
    });
    expect(plan.components).toHaveLength(1);
    expect(plan.components[0]!.origin).toBe("source-only");
  });

  it("tags a live-only component (no source file) as `live-only`", () => {
    const plan = buildMigrationPlan({
      bundle: bundleOf([live("product-summary", "page")]),
      source: { kind: "vtex-io", label: "VTEX IO", dir: "/repo" },
      inventory: inv([]),
    });
    expect(plan.components[0]!.origin).toBe("live-only");
    expect(plan.components[0]!.file).toBeNull();
  });

  it("matches across case and separator differences", () => {
    const plan = buildMigrationPlan({
      bundle: bundleOf([live("product_summary", "page")]),
      source: { kind: "vtex-io", label: "VTEX IO", dir: "/repo" },
      inventory: inv([src("ProductSummary", "component", "page")]),
    });
    // One reconciled row, not two — `product_summary` == `ProductSummary`.
    expect(plan.components).toHaveLength(1);
    expect(plan.components[0]!.origin).toBe("both");
  });

  it("produces a valid plan in live-only mode (empty source inventory)", () => {
    const plan = buildMigrationPlan({
      bundle: bundleOf([live("header", "global"), live("footer", "global")]),
      source: { kind: "live-only", label: "Live site only", dir: null },
      inventory: inv([], ["scraped from DOM"]),
    });
    expect(plan.components.map((c) => c.origin)).toEqual(["live-only", "live-only"]);
    expect(plan.source.dir).toBeNull();
    expect(plan.source.notes).toEqual(["scraped from DOM"]);
  });

  it("defaults every component's status to `pending`", () => {
    const plan = buildMigrationPlan({
      bundle: bundleOf([live("Hero", "page")]),
      source: { kind: "deco-fresh", label: "Deco/Fresh", dir: "/repo" },
      inventory: inv([src("Nav", "section", "global")]),
    });
    expect(plan.components.every((c) => c.status === "pending")).toBe(true);
  });
});

describe("savePlan / loadPlan", () => {
  it("round-trips a plan and returns null when absent", () => {
    const dir = mkdtempSync(join(tmpdir(), "parity-plan-"));
    try {
      expect(loadPlan(dir)).toBeNull();
      const plan = buildMigrationPlan({
        bundle: bundleOf([live("Hero", "page")]),
        source: { kind: "deco-fresh", label: "Deco/Fresh", dir: "/repo" },
        inventory: inv([src("Hero", "section", "page")]),
      });
      savePlan(dir, plan);
      const loaded = loadPlan(dir) as MigrationPlan;
      expect(loaded).toEqual(plan);
      // The orchestrator flips status in-place and re-saves.
      loaded.components[0]!.status = "done";
      savePlan(dir, loaded);
      expect(loadPlan(dir)!.components[0]!.status).toBe("done");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("syntheticSourceComponents", () => {
  it("emits one synthetic MigratedComponent per source-only row, empty capture", () => {
    const plan = buildMigrationPlan({
      bundle: bundleOf([live("Hero", "page")]),
      source: { kind: "deco-fresh", label: "Deco/Fresh", dir: "/repo" },
      inventory: inv([src("Hero", "section", "page"), src("UnusedBanner", "section", "global")]),
    });
    const synthetic = syntheticSourceComponents(plan);
    expect(synthetic).toHaveLength(1);
    const banner = synthetic[0]!;
    expect(banner.role).toBe("UnusedBanner");
    expect(banner.synthetic).toBe(true);
    expect(banner.scope).toBe("global");
    expect(banner.html).toBe("");
    expect(banner.tailwind).toEqual([]);
  });

  it("defaults null scope to `page`", () => {
    const plan = buildMigrationPlan({
      bundle: bundleOf([]),
      source: { kind: "deco-fresh", label: "Deco/Fresh", dir: "/repo" },
      inventory: inv([src("Loose", "section", null)]),
    });
    expect(syntheticSourceComponents(plan)[0]!.scope).toBe("page");
  });
});

describe("setPageStatus", () => {
  function planWithPages(): MigrationPlan {
    const plan = buildMigrationPlan({
      bundle: bundleOf([]),
      source: { kind: "live-only", label: "Live", dir: null },
      inventory: inv([]),
    });
    plan.pages = [
      { path: "/", kind: "home", status: "pending" },
      { path: "/refrigeracion", kind: "plp", status: "pending" },
    ];
    return plan;
  }

  it("novas páginas do plano nascem como pending", () => {
    const plan = buildMigrationPlan({
      bundle: bundleOf([]),
      source: { kind: "live-only", label: "Live", dir: null },
      inventory: inv([]),
    });
    expect(plan.pages[0]).toMatchObject({ path: "/", status: "pending" });
  });

  it("marca uma página como code (rota pronta, conteúdo faltando)", () => {
    const plan = planWithPages();
    expect(setPageStatus(plan, "/refrigeracion", "code")?.status).toBe("code");
    expect(plan.pages[1]!.status).toBe("code");
  });

  it("casa o path de forma tolerante (barra sobrando/faltando)", () => {
    const plan = planWithPages();
    expect(setPageStatus(plan, "refrigeracion/", "done")?.path).toBe("/refrigeracion");
  });

  it("retorna null quando a página não existe", () => {
    expect(setPageStatus(planWithPages(), "/inexistente", "done")).toBeNull();
  });
});

describe("planProgress", () => {
  it("separa componentes assentados dos que faltam, e páginas sem conteúdo", () => {
    const plan = buildMigrationPlan({
      bundle: bundleOf([live("header", "global"), live("product-shelf", "page")]),
      source: { kind: "live-only", label: "Live", dir: null },
      inventory: inv([]),
    });
    plan.components = [
      { ...plan.components[0]!, name: "Navbar", status: "done" },
      { ...plan.components[1]!, name: "ProductShelf", status: "pending" },
      { ...plan.components[1]!, name: "Hero", status: "partial" },
      { ...plan.components[1]!, name: "PortalRoot", status: "skipped" },
    ];
    plan.pages = [
      { path: "/", kind: "home", status: "done" },
      { path: "/plp", kind: "plp", status: "code" },
      { path: "/pdp", kind: "pdp", status: "pending" },
    ];

    const p = planProgress(plan);
    expect(p.components.byStatus).toMatchObject({
      done: 1,
      pending: 1,
      partial: 1,
      skipped: 1,
    });
    // "não precisa mexer" = done + skipped
    expect(p.components.settled.sort()).toEqual(["Navbar", "PortalRoot"]);
    expect(p.components.remaining.map((r) => r.name).sort()).toEqual(["Hero", "ProductShelf"]);
    // páginas com código mas sem conteúdo publicado
    expect(p.pages.awaitingContent).toEqual(["/plp"]);
    expect(p.pages.byStatus).toMatchObject({ done: 1, code: 1, pending: 1 });
    expect(p.pages.remaining.map((r) => r.path).sort()).toEqual(["/pdp", "/plp"]);
  });

  it("trata página sem campo status (plano antigo) como pending", () => {
    const plan = buildMigrationPlan({
      bundle: bundleOf([]),
      source: { kind: "live-only", label: "Live", dir: null },
      inventory: inv([]),
    });
    plan.pages = [{ path: "/", kind: "home" }];
    expect(planProgress(plan).pages.byStatus.pending).toBe(1);
  });
});

describe("buildMigrationPlan — page/component edges", () => {
  it("carries each page's components from the capture into the plan", () => {
    const navbar = live("navbar", "global");
    const shelf = live("product-shelf", "page");
    const plan = buildMigrationPlan({
      bundle: bundleOf(
        [navbar, shelf],
        [
          { path: "/", kind: "home", components: [navbar, shelf] },
          { path: "/p", kind: "pdp", components: [navbar] },
        ],
      ),
      source: { kind: "vtex-io", label: "VTEX IO", dir: null },
      inventory: inv([]),
    });

    expect(new Set(plan.pages[0]?.components)).toEqual(new Set(["navbar", "product-shelf"]));
    expect(plan.pages[1]?.components).toEqual(["navbar"]);
  });

  it("resolves a page's component to the plan row's name, not the raw role", () => {
    const shelf = live("product-shelf", "page");
    const plan = buildMigrationPlan({
      bundle: bundleOf([shelf], [{ path: "/", kind: "home", components: [shelf] }]),
      source: { kind: "deco-fresh", label: "Fresh", dir: "/tmp/src" },
      // Code calls it ProductShelf; the capture calls it product-shelf. One row, code's name.
      inventory: inv([src("ProductShelf", "product-shelf", "page")]),
    });

    expect(plan.components).toHaveLength(1);
    expect(plan.pages[0]?.components).toEqual(["ProductShelf"]);
  });

  it("dedupes a component repeated on the same page", () => {
    const card = live("product-card", "page");
    const plan = buildMigrationPlan({
      bundle: bundleOf([card], [{ path: "/", kind: "home", components: [card, card, card] }]),
      source: { kind: "vtex-io", label: "VTEX IO", dir: null },
      inventory: inv([]),
    });

    expect(plan.pages[0]?.components).toEqual(["product-card"]);
  });

  it("survives a bundle whose pages carry no component list", () => {
    const plan = buildMigrationPlan({
      bundle: bundleOf([live("navbar", "global")], [{ path: "/", kind: "home" }]),
      source: { kind: "vtex-io", label: "VTEX IO", dir: null },
      inventory: inv([]),
    });

    expect(plan.pages[0]?.components).toEqual([]);
  });

  it("captures each component's selector so `parity section` can be built later", () => {
    const plan = buildMigrationPlan({
      bundle: bundleOf([live("navbar", "global")]),
      source: { kind: "vtex-io", label: "VTEX IO", dir: null },
      inventory: inv([]),
    });

    expect(plan.components[0]?.selector).toBe(".navbar");
  });
});

/** A plan with one page holding every component under test. */
function planWith(names: string[]): MigrationPlan {
  const comps = names.map((n) => live(n, "page"));
  return buildMigrationPlan({
    bundle: bundleOf(comps, [{ path: "/p", kind: "pdp", components: comps }]),
    source: { kind: "vtex-io", label: "VTEX IO", dir: null },
    inventory: inv([]),
  });
}

describe("pagePlan — the source file on every row", () => {
  // The worksheet's `command` says WHERE the target differs; `source` says what the
  // component IS. Both halves were already in the plan (`source.dir` + the component's
  // `file`) and were simply never joined, so rows got worked from the command alone.
  function planWithSource(dir: string | null): MigrationPlan {
    const comps = [live("Hero", "page")];
    return buildMigrationPlan({
      bundle: bundleOf(comps, [{ path: "/p", kind: "pdp", components: comps }]),
      source: { kind: "deco-fresh", label: "Deco/Fresh", dir },
      inventory: inv([src("Hero", "Hero", "page")]),
    });
  }

  it("joins source.dir with the component's file", () => {
    const page = pagePlan(planWithSource("/repo"), "/p");
    expect(page?.tasks?.[0]?.source).toBe("/repo/src/sections/Hero.tsx");
  });

  it("carries the source on a VALIDATE row, not just a build one", () => {
    // The case this field exists for: the component is already ported and the user says it
    // looks wrong. That is still a porting task, so the implementation has to be on the row.
    const plan = planWithSource("/repo");
    setComponentStatus(plan, "Hero", "done");

    const task = pagePlan(plan, "/p", "https://cand.example")?.tasks?.[0];
    expect(task?.disposition).toBe("validate");
    expect(task?.source).toBe("/repo/src/sections/Hero.tsx");
    // Both halves present: the specification AND the oracle.
    expect(task?.command).toContain("parity section");
  });

  it("a design-plan row (no selector) gets its audit command once set-reference gives it one", () => {
    const plan = planWithSource(null);
    plan.url = "";
    setComponentStatus(plan, "Hero", "done");
    const hero = plan.components.find((c) => c.name === "Hero") as PlanComponent;
    hero.selector = null; // what `parity design plan` writes
    hero.liveType = undefined;
    hero.reference = {
      url: "",
      selector: null,
      note: "n",
      designNode: { file: "design/source.fig", nodeId: "1:2" },
    };
    expect(pagePlan(plan, "/p", "https://cand.example")?.tasks?.[0]?.command).toBeNull();
    hero.reference = { ...hero.reference, selector: "#hero" };
    expect(pagePlan(plan, "/p", "https://cand.example")?.tasks?.[0]?.command).toContain(
      "parity plan audit",
    );
  });

  it("a design node is the reference: no `parity section --prod` against an empty url", () => {
    const plan = planWithSource("/repo");
    plan.url = ""; // a plan built from a design has no prod
    setComponentStatus(plan, "Hero", "upgrade");
    const hero = plan.components.find((c) => c.name === "Hero") as PlanComponent;
    hero.reference = {
      url: "",
      selector: null,
      note: "from the design",
      designNode: { file: "design/source.fig", nodeId: "1:2" },
    };
    // An upgrade with a design node is checkable; one with only a design LINK is not.
    expect(disposition(hero)).toBe("validate");
    const task = pagePlan(plan, "/p", "https://cand.example")?.tasks?.[0];
    expect(task?.against).toEqual({ url: "design/source.fig#1:2", kind: "design" });
    expect(task?.command).toBe("parity plan audit --cand https://cand.example --only Hero");
    // With the plan's dir: runnable from any cwd; a comma in the name is escaped for --only.
    hero.name = "Hero, mobile";
    plan.pages[0]!.components = ["Hero, mobile"];
    expect(
      pagePlan(plan, "/p", "https://cand.example", "/work/site/.parity")?.tasks?.[0]?.command,
    ).toBe(
      "parity plan audit --cand https://cand.example --dir /work/site/.parity --only 'Hero\\, mobile'",
    );
    hero.name = "Hero";
    plan.pages[0]!.components = ["Hero"];
    expect(task?.command).not.toContain("--prod");
    hero.reference = { url: "", selector: null, note: "n", design: "https://figma.example/file/x" };
    expect(disposition(hero)).toBe("upgrade");
  });

  it("tolerates a trailing slash on source.dir without doubling it", () => {
    const page = pagePlan(planWithSource("/repo/"), "/p");
    expect(page?.tasks?.[0]?.source).toBe("/repo/src/sections/Hero.tsx");
  });

  it("falls back to the repo-relative file when the plan has no source dir", () => {
    const page = pagePlan(planWithSource(null), "/p");
    expect(page?.tasks?.[0]?.source).toBe("src/sections/Hero.tsx");
  });

  it("is null for a live-only component, which no file defines", () => {
    // Only then are the captures the specification — and the null is what tells a reader
    // that a redraw was unavoidable rather than chosen.
    const page = pagePlan(planWith(["a"]), "/p");
    expect(page?.tasks?.[0]?.source).toBeNull();
  });
});

describe("pagePlan — disposition per component", () => {
  it("classifies pending and partial as build", () => {
    const plan = planWith(["a", "b"]);
    setComponentStatus(plan, "b", "partial");

    const page = pagePlan(plan, "/p");
    expect(page?.counts.build).toBe(2);
    expect(page?.ready).toBe(false);
  });

  it("classifies done-but-unchecked as validate, and done-and-checked as settled", () => {
    const plan = planWith(["a", "b"]);
    setComponentStatus(plan, "a", "done");
    setComponentStatus(plan, "b", "done");
    setComponentVerified(plan, "b", "pass", "2026-08-21T00:00:00.000Z");

    const page = pagePlan(plan, "/p");
    expect(page?.counts.validate).toBe(1);
    expect(page?.counts.settled).toBe(1);
    expect(page?.tasks?.find((t) => t.name === "a")?.disposition).toBe("validate");
  });

  it("does NOT settle a row whose check came back inconclusive", () => {
    // `inconclusive` is the instrument saying it could not read this one, not
    // a verdict about the component. Settling on it drops the row off the
    // worksheet having compared nothing — the outcome the page loop refuses:
    // "nothing was measured, so the row stays open".
    const plan = planWith(["a", "b"]);
    setComponentStatus(plan, "a", "done");
    setComponentStatus(plan, "b", "done");
    setComponentVerified(plan, "a", "inconclusive", "2026-08-21T00:00:00.000Z");
    setComponentVerified(plan, "b", "fail", "2026-08-21T00:00:00.000Z");

    const page = pagePlan(plan, "/p");
    expect(page?.tasks?.find((t) => t.name === "a")?.disposition).toBe("validate");
    // A `fail` DOES settle the row — it becomes an issue, which is somewhere
    // else. Only "we could not look" keeps it on the worksheet.
    expect(page?.tasks?.find((t) => t.name === "b")?.disposition).toBe("settled");
    expect(page?.ready).toBe(false);
  });

  it("records the verdict it was given, all three of them", () => {
    const plan = planWith(["a", "b", "c"]);
    for (const [name, verdict] of [
      ["a", "pass"],
      ["b", "fail"],
      ["c", "inconclusive"],
    ] as const) {
      const got = setComponentVerified(plan, name, verdict, "2026-08-21T00:00:00.000Z");
      expect(got?.verified?.verdict).toBe(verdict);
    }
  });

  it("classifies as-is with no task and skipped as settled", () => {
    const plan = planWith(["a", "b"]);
    setComponentStatus(plan, "a", "as-is");
    setComponentStatus(plan, "b", "skipped");

    const page = pagePlan(plan, "/p");
    expect(page?.counts["as-is"]).toBe(1);
    expect(page?.counts.settled).toBe(1);
    expect(page?.tasks?.find((t) => t.name === "a")?.command).toBeNull();
    expect(page?.ready).toBe(true);
  });

  it("leaves an upgrade with no reference as human review, not a validation", () => {
    const plan = planWith(["a"]);
    setComponentStatus(plan, "a", "upgrade");

    const page = pagePlan(plan, "/p", "https://cand.example");
    expect(page?.counts.upgrade).toBe(1);
    expect(page?.counts.validate).toBe(0);
    expect(page?.tasks?.[0]?.command).toBeNull();
    // Nothing left to build or check automatically.
    expect(page?.ready).toBe(true);
  });

  it("validates an upgrade against its reference site instead of prod", () => {
    const plan = planWith(["a"]);
    setComponentStatus(plan, "a", "upgrade");
    setComponentReference(plan, "a", {
      url: "https://other.example",
      selector: ".hero-v2",
      note: "brought over from the other storefront, deliberately ahead",
    });

    const page = pagePlan(plan, "/p", "https://cand.example");
    const task = page?.tasks?.[0];
    expect(task?.disposition).toBe("validate");
    expect(task?.against).toEqual({ url: "https://other.example", kind: "reference" });
    expect(task?.command).toBe(
      "parity section --prod https://other.example/p --cand https://cand.example/p --selector .hero-v2",
    );
    expect(task?.note).toContain("deliberately ahead");
  });

  it("points a plain validation at the prod URL from the plan", () => {
    const plan = planWith(["a"]);
    setComponentStatus(plan, "a", "done");

    const task = pagePlan(plan, "/p", "https://cand.example")?.tasks?.[0];
    expect(task?.against).toEqual({ url: "https://shop.example", kind: "prod" });
    expect(task?.command).toBe(
      "parity section --prod https://shop.example/p --cand https://cand.example/p --selector .a",
    );
  });

  it("omits the command when no candidate URL is given", () => {
    const plan = planWith(["a"]);
    setComponentStatus(plan, "a", "done");

    const page = pagePlan(plan, "/p");
    expect(page?.counts.validate).toBe(1);
    expect(page?.tasks?.[0]?.command).toBeNull();
  });

  it("matches the page path leniently and returns null for an unknown one", () => {
    const plan = planWith(["a"]);
    expect(pagePlan(plan, "p")?.path).toBe("/p");
    expect(pagePlan(plan, "/p/")?.path).toBe("/p");
    expect(pagePlan(plan, "/nope")).toBeNull();
  });

  it("reports unknown (null) tasks for a plan written before page/component edges", () => {
    const plan = planWith(["a"]);
    // Simulate a plan from before the edges existed.
    const page0 = plan.pages[0];
    if (page0) delete page0.components;

    const page = pagePlan(plan, "/p");
    expect(page?.tasks).toBeNull();
    expect(page?.ready).toBe(true);
  });
});

describe("setComponentVerified", () => {
  it("records `reference` when the component has one, `prod` otherwise", () => {
    const plan = planWith(["a", "b"]);
    setComponentReference(plan, "a", { url: "https://other.example", selector: null, note: "why" });

    setComponentVerified(plan, "a", "pass", "2026-08-21T00:00:00.000Z");
    setComponentVerified(plan, "b", "fail", "2026-08-21T00:00:00.000Z", "hero is 40px shorter");

    expect(plan.components.find((c) => c.name === "a")?.verified).toEqual({
      at: "2026-08-21T00:00:00.000Z",
      verdict: "pass",
      against: "reference",
    });
    expect(plan.components.find((c) => c.name === "b")?.verified).toEqual({
      at: "2026-08-21T00:00:00.000Z",
      verdict: "fail",
      against: "prod",
      note: "hero is 40px shorter",
    });
  });

  it("returns null for an unknown component", () => {
    expect(
      setComponentVerified(planWith(["a"]), "zzz", "pass", "2026-08-21T00:00:00.000Z"),
    ).toBeNull();
  });
});

describe("planProgress — deliberate outcomes", () => {
  it("counts as-is and upgrade as settled but reports them apart", () => {
    const plan = planWith(["a", "b", "c", "d"]);
    setComponentStatus(plan, "a", "as-is");
    setComponentStatus(plan, "b", "upgrade");
    setComponentStatus(plan, "c", "done");

    const p = planProgress(plan);
    expect(p.components.accepted).toEqual({ asIs: ["a"], upgrade: ["b"] });
    expect(new Set(p.components.settled)).toEqual(new Set(["a", "b", "c"]));
    expect(p.components.remaining.map((r) => r.name)).toEqual(["d"]);
    expect(p.components.byStatus["as-is"]).toBe(1);
    expect(p.components.byStatus.upgrade).toBe(1);
  });
});

// Issue #466: a component live on prod at capture time that prod has since dropped. It was built
// from the capture and shipped disabled, so it is neither missing work nor a skipped one.
describe("vanished", () => {
  const NOTE = "2026-10-01: campaign banner ended; shipped disabled in the CMS";

  it("is settled, not remaining, and reported apart from skipped", () => {
    const plan = planWith(["banner", "promo", "hero"]);
    setComponentStatus(plan, "banner", "vanished", { note: NOTE });
    setComponentStatus(plan, "promo", "skipped");

    const p = planProgress(plan);
    expect(p.components.settled).toContain("banner");
    expect(p.components.remaining.map((r) => r.name)).toEqual(["hero"]);
    expect(p.components.byStatus.vanished).toBe(1);
    expect(p.components.settledByStatus).toEqual({
      done: [],
      skipped: ["promo"],
      vanished: ["banner"],
    });
  });

  it("disposes as settled on the worksheet, with its note as the why", () => {
    const plan = planWith(["banner"]);
    const c = setComponentStatus(plan, "banner", "vanished", { note: NOTE });
    expect(c && disposition(c)).toBe("settled");
    const task = pagePlan(plan, "/p", "https://cand.example")?.tasks?.[0];
    expect(task).toMatchObject({ disposition: "settled", command: null, note: NOTE });
    // No reference SITE was invented: the row still has nothing to validate against.
    expect(c?.reference?.url).toBe("");
  });

  it("refuses a vanished row without a note, and leaves the row untouched", () => {
    const plan = planWith(["banner"]);
    expect(() => setComponentStatus(plan, "banner", "vanished")).toThrow(/needs a note/);
    expect(() => setComponentStatus(plan, "banner", "vanished", { note: "  " })).toThrow(
      /needs a note/,
    );
    expect(plan.components[0]?.status).toBe("pending");
    expect(plan.components[0]?.reference).toBeNull();
  });

  it("accepts a note already recorded on the row", () => {
    const plan = planWith(["banner"]);
    setComponentReference(plan, "banner", { url: "", selector: null, note: NOTE });
    expect(setComponentStatus(plan, "banner", "vanished")?.status).toBe("vanished");
  });

  it("leaves the other statuses as they were: no note required, same disposition", () => {
    const plan = planWith(["a", "b", "c", "d", "e", "f"]);
    const statuses = ["pending", "partial", "done", "as-is", "upgrade", "skipped"] as const;
    const got = statuses.map((s, i) => {
      const c = setComponentStatus(plan, plan.components[i]?.name ?? "", s);
      return [s, c ? disposition(c) : null, c?.reference ?? null];
    });
    expect(got).toHaveLength(statuses.length);
    expect(got).toEqual([
      ["pending", "build", null],
      ["partial", "build", null],
      ["done", "validate", null],
      ["as-is", "as-is", null],
      ["upgrade", "upgrade", null],
      ["skipped", "settled", null],
    ]);
  });

  it("survives a re-capture like any other decision", () => {
    const prev = planWith(["banner"]);
    setComponentStatus(prev, "banner", "vanished", { note: NOTE });
    const { plan } = mergePlanDecisions(planWith(["banner"]), prev);
    expect(plan.components[0]).toMatchObject({ status: "vanished", reference: { note: NOTE } });
  });
});

describe("mergePlanDecisions", () => {
  /** A freshly captured plan — every row `pending`, the way buildMigrationPlan writes it. */
  function fresh(names: string[]): MigrationPlan {
    return planWith(names);
  }

  it("returns the fresh plan untouched when there is nothing to merge", () => {
    const f = fresh(["a"]);
    const out = mergePlanDecisions(f, null);
    expect(out.plan).toBe(f);
    expect(out.carried).toEqual([]);
    expect(out.keptUncaptured).toEqual([]);
  });

  it("carries status, reference and verification onto the fresh rows", () => {
    const previous = fresh(["a", "b", "c"]);
    setComponentStatus(previous, "a", "done");
    setComponentStatus(previous, "b", "upgrade");
    setComponentReference(previous, "b", {
      url: "https://other.example",
      selector: ".v2",
      note: "better one from the other site",
    });
    setComponentVerified(previous, "b", "pass", "2026-08-21T00:00:00.000Z");

    const out = mergePlanDecisions(fresh(["a", "b", "c"]), previous);
    const a = out.plan.components.find((c) => c.name === "a");
    const b = out.plan.components.find((c) => c.name === "b");

    expect(a?.status).toBe("done");
    expect(b?.status).toBe("upgrade");
    expect(b?.reference?.note).toBe("better one from the other site");
    expect(b?.verified?.against).toBe("reference");
    expect(new Set(out.carried)).toEqual(new Set(["a", "b"]));
    // Untouched rows stay pending.
    expect(out.plan.components.find((c) => c.name === "c")?.status).toBe("pending");
  });

  it("never downgrades a fresh row using a previous `pending`", () => {
    const previous = fresh(["a"]);
    const f = fresh(["a"]);
    setComponentStatus(f, "a", "done");

    const out = mergePlanDecisions(f, previous);
    expect(out.plan.components[0]?.status).toBe("done");
    expect(out.carried).toEqual([]);
  });

  // Was "reports ... instead of dropping them silently". Reporting was not
  // enough: the warning scrolled past and the row was already gone from the
  // file on disk. A decision is the one thing in this plan no rerun can
  // reproduce, so the capture is not allowed to delete it.
  it("keeps a decided component the capture no longer sees, and says it did", () => {
    const previous = fresh(["a", "gone", "also-gone"]);
    setComponentStatus(previous, "gone", "as-is");

    const out = mergePlanDecisions(fresh(["a"]), previous);
    expect(out.keptUncaptured).toEqual(["gone"]);
    expect(out.plan.components.map((c) => c.name)).toEqual(["a", "gone"]);
    // `also-gone` was never decided, so there is nothing to preserve and the
    // capture's row set wins.
    expect(out.plan.components.map((c) => c.name)).not.toContain("also-gone");
    expect(out.plan.components.find((c) => c.name === "gone")?.status).toBe("as-is");
  });

  // The bug this whole change exists for. `plan set-status --create` was a way
  // to record a decision with a hidden expiry date: a manual row is by
  // definition never in a capture, so the next `migrate` deleted it. Reported
  // from a live migration where a hand-created `header as-is` disappeared into
  // a `git add -A`.
  it("keeps a manual row even with no decision on it", () => {
    const previous = fresh(["a"]);
    setComponentStatus(previous, "header", "pending", { create: { scope: "global" } });

    const out = mergePlanDecisions(fresh(["a"]), previous);
    expect(out.plan.components.map((c) => c.name)).toContain("header");
    expect(out.keptUncaptured).toContain("header");
  });

  it("keeps a manual row's decision and reference across a re-capture", () => {
    const previous = fresh(["a"]);
    setComponentStatus(previous, "header", "as-is", { create: { scope: "global" } });
    setComponentReference(previous, "header", {
      url: "https://prod",
      selector: null,
      note: "sticky shell",
    });

    const out = mergePlanDecisions(fresh(["a"]), previous);
    const header = out.plan.components.find((c) => c.name === "header");
    expect(header?.status).toBe("as-is");
    expect(header?.reference?.note).toBe("sticky shell");
    expect(header?.origin).toBe("manual");
  });

  it("keeps a decided page the capture stopped sampling", () => {
    const previous = fresh(["a"]);
    previous.pages = [
      { path: "/", kind: "home", status: "done", components: [] },
      { path: "/gone", kind: "plp", status: "as-is" as never, components: [] },
      { path: "/never-decided", kind: "plp", status: "pending", components: [] },
    ];
    const f = fresh(["a"]);
    f.pages = [{ path: "/", kind: "home", status: "pending", components: [] }];

    const out = mergePlanDecisions(f, previous);
    expect(out.plan.pages.map((p) => p.path)).toEqual(["/", "/gone"]);
    expect(out.plan.pages[0]?.status).toBe("done");
  });

  // Human-touch counters and reuse provenance describe the RUN, not the
  // capture, so a re-capture must not reset them.
  it("carries telemetry and provenance across a re-capture", () => {
    const previous = fresh(["a"]);
    recordTouch(previous, "/");
    recordTouch(previous, "/");
    setComponentProvenance(previous, "a", "library");

    const out = mergePlanDecisions(fresh(["a"]), previous);
    expect(totalTouches(out.plan)).toBe(2);
    expect(out.plan.components.find((c) => c.name === "a")?.provenance).toBe("library");
  });

  it("carries page readiness across a re-capture", () => {
    const previous = fresh(["a"]);
    setPageStatus(previous, "/p", "code");

    const out = mergePlanDecisions(fresh(["a"]), previous);
    expect(out.plan.pages[0]?.status).toBe("code");
  });

  it("lets the fresh capture own the row set, so new components arrive pending", () => {
    const previous = fresh(["a"]);
    setComponentStatus(previous, "a", "done");

    const out = mergePlanDecisions(fresh(["a", "brand-new"]), previous);
    expect(out.plan.components.map((c) => c.name).sort()).toEqual(["a", "brand-new"]);
    expect(out.plan.components.find((c) => c.name === "brand-new")?.status).toBe("pending");
  });

  it("matches names case- and separator-insensitively, like the reconciler", () => {
    const previous = fresh(["product-shelf"]);
    setComponentStatus(previous, "product-shelf", "done");

    const f = planWith(["product-shelf"]);
    const row = f.components[0];
    if (row) row.name = "ProductShelf";

    const out = mergePlanDecisions(f, previous);
    expect(out.plan.components[0]?.status).toBe("done");
  });
});

describe("pageColumn — raia derivada", () => {
  function columnOf(names: string[], mutate?: (p: MigrationPlan) => void): string {
    const plan = planWith(names);
    mutate?.(plan);
    return pageColumn(pagePlan(plan, "/p")!);
  }

  it("backlog quando nada começou", () => {
    expect(columnOf(["a", "b"])).toBe("backlog");
  });

  it("building quando algum componente já andou", () => {
    expect(
      columnOf(["a", "b"], (p) => {
        setComponentStatus(p, "a", "done");
      }),
    ).toBe("building");
  });

  it("review quando não sobra build nem validate, mas a página não foi fechada", () => {
    expect(
      columnOf(["a"], (p) => {
        setComponentStatus(p, "a", "done");
        setComponentVerified(p, "a", "pass", "2026-08-21T00:00:00.000Z");
      }),
    ).toBe("review");
  });

  it("done e skipped vêm do status explícito da página", () => {
    expect(columnOf(["a"], (p) => void setPageStatus(p, "/p", "done"))).toBe("done");
    expect(columnOf(["a"], (p) => void setPageStatus(p, "/p", "skipped"))).toBe("skipped");
  });

  it("triage quando o plano não tem aresta (plano antigo)", () => {
    const plan = planWith(["a"]);
    for (const page of plan.pages) page.components = undefined;
    expect(pageColumn(pagePlan(plan, "/p")!)).toBe("triage");
  });

  it("triage quando a captura não viu componente nenhum — não é 'pronto'", () => {
    const plan = planWith(["a"]);
    for (const page of plan.pages) page.components = [];
    expect(pageColumn(pagePlan(plan, "/p")!)).toBe("triage");
  });
});

describe("planBoard", () => {
  it("agrupa páginas por raia e lista o que bloqueia cada uma", () => {
    const header = live("header", "global");
    const shelf = live("product-shelf", "page");
    const hero = live("hero", "page");
    const plan = buildMigrationPlan({
      bundle: bundleOf(
        [header, shelf, hero],
        [
          { path: "/", kind: "home", components: [header, hero] },
          { path: "/p", kind: "pdp", components: [header, shelf] },
        ],
      ),
      source: { kind: "vtex-io", label: "VTEX IO", dir: null },
      inventory: inv([]),
    });

    const board = planBoard(plan);
    expect(board.sampled).toBe(2);
    expect(board.columns.backlog.map((c) => c.path).sort()).toEqual(["/", "/p"]);

    // Globais não poluem cada card — saem uma vez em `shell`.
    expect(board.shell).toEqual(["header"]);
    const pdp = board.columns.backlog.find((c) => c.path === "/p")!;
    expect(pdp.blockers).toEqual(["product-shelf"]);
    expect(pdp.blockers).not.toContain("header");
  });

  it("lista em `unassigned` o componente do código que nenhuma página amostrada usa", () => {
    const seen = live("hero", "page");
    const plan = buildMigrationPlan({
      bundle: bundleOf([seen], [{ path: "/", kind: "home", components: [seen] }]),
      source: { kind: "deco-fresh", label: "Deco/Fresh", dir: "/repo" },
      inventory: inv([src("OrphanSection", "section", "page")]),
    });

    const board = planBoard(plan);
    expect(board.unassigned).toContain("OrphanSection");
    expect(board.unassigned).not.toContain("hero");
  });
});

describe("mergeScopedBoards (issue #458)", () => {
  const scopePlan = (path: string, own: string) => {
    const header = live("header", "global");
    const footer = live("footer", "global");
    const page = live(own, "page");
    return buildMigrationPlan({
      bundle: bundleOf(
        [header, footer, page],
        [{ path, kind: "other", components: [header, page] }],
      ),
      source: { kind: "vtex-io", label: "VTEX IO", dir: null },
      inventory: inv([]),
    });
  };

  it("tags every card with its scope and shows a component the scopes disagree on", () => {
    const site = scopePlan("/", "hero");
    const account = scopePlan("/account", "account-menu");
    setComponentStatus(account, "header", "done");

    const board = mergeScopedBoards([
      { scope: ".parity", plan: site },
      { scope: ".parity/account", plan: account },
    ]);

    const cards = Object.values(board.columns).flat();
    expect(cards.map((c) => `${c.scope} ${c.path}`).sort()).toEqual([
      ".parity /",
      ".parity/account /account",
    ]);
    expect(board.sampled).toBe(2);
    // Both rows are reported, not one silently picked.
    expect(board.conflicts).toEqual([
      {
        component: "header",
        rows: [
          { scope: ".parity", status: "pending", disposition: "build" },
          { scope: ".parity/account", status: "done", disposition: "validate" },
        ],
      },
    ]);
    // `footer` is pending in both: shared, not a conflict.
    expect(board.conflicts.map((c) => c.component)).not.toContain("footer");
    expect(board.shell).toContain(".parity: footer");
    expect(board.shell).toContain(".parity/account: footer");
  });
});

describe("provenance and touches", () => {
  const base = () =>
    buildMigrationPlan({
      bundle: bundleOf(
        [live("Header", "global"), live("product-shelf", "page"), live("Footer", "global")],
        [
          { path: "/", kind: "home" },
          { path: "/p", kind: "pdp" },
        ],
      ),
      source: { kind: "live-only", label: "Live only", dir: null },
      inventory: inv([]),
    });

  it("records where a component came from, matching names leniently", () => {
    const plan = base();
    expect(setComponentProvenance(plan, "ProductShelf", "library")?.name).toBe("product-shelf");
    expect(plan.components.find((c) => c.name === "product-shelf")?.provenance).toBe("library");
  });

  it("returns null for a component the plan does not have", () => {
    expect(setComponentProvenance(base(), "Nope", "built")).toBeNull();
  });

  // Reuse is the only mechanism that makes the next migration cheaper, so
  // "nobody said" has to be visible rather than folded into either bucket.
  it("counts unrecorded provenance separately from built", () => {
    const plan = base();
    setComponentProvenance(plan, "Header", "library");
    setComponentProvenance(plan, "Footer", "built");
    expect(provenanceCounts(plan)).toEqual({ library: 1, built: 1, unrecorded: 1 });
  });

  it("counts a human touch per page and in total", () => {
    const plan = base();
    expect(recordTouch(plan, "/")).toBe(1);
    expect(recordTouch(plan, "/")).toBe(2);
    expect(recordTouch(plan, "/p")).toBe(1);
    expect(plan.telemetry?.touches).toEqual({ "/": 2, "/p": 1 });
    expect(totalTouches(plan)).toBe(3);
  });

  it("normalizes a page path the same way the rest of the plan does", () => {
    const plan = base();
    recordTouch(plan, "/");
    recordTouch(plan, "");
    expect(plan.telemetry?.touches).toEqual({ "/": 2 });
  });

  // A person pointing at something on a page the capture never sampled is
  // exactly the case worth knowing about; dropping it would make the metric
  // flatter than reality.
  it("counts a touch on an unsampled page rather than discarding it", () => {
    const plan = base();
    expect(recordTouch(plan, "/never-captured")).toBe(1);
    expect(totalTouches(plan)).toBe(1);
  });

  it("reports zero touches on a plan that never recorded any", () => {
    expect(totalTouches(base())).toBe(0);
  });
});

describe("set-status --create", () => {
  const base = () =>
    buildMigrationPlan({
      bundle: bundleOf([live("footer", "global")], [{ path: "/", kind: "home" }]),
      source: { kind: "live-only", label: "Live only", dir: null },
      inventory: inv([]),
    });

  it("still returns null without --create, so a typo cannot invent a row", () => {
    const plan = base();
    expect(setComponentStatus(plan, "heaader", "done")).toBeNull();
    expect(plan.components).toHaveLength(1);
  });

  // A capture can miss a component that exists: a zero-height overlay header
  // was dropped by the detector's area filter on a real migration, leaving the
  // plan unable to hold a decision about the one global whose difference was
  // deliberate and permanent.
  it("creates the row when asked, marked origin manual", () => {
    const plan = base();
    const created = setComponentStatus(plan, "header", "as-is", {
      create: { scope: "global" },
    });
    expect(created).toMatchObject({
      name: "header",
      scope: "global",
      origin: "manual",
      status: "as-is",
    });
    expect(plan.components).toHaveLength(2);
  });

  it("updates an existing row rather than creating a duplicate", () => {
    const plan = base();
    setComponentStatus(plan, "Footer", "as-is", { create: { scope: "global" } });
    expect(plan.components).toHaveLength(1);
    expect(plan.components[0]?.status).toBe("as-is");
    expect(plan.components[0]?.origin).toBe("live-only");
  });

  it("a created row participates in progress and provenance like any other", () => {
    const plan = base();
    setComponentStatus(plan, "header", "as-is", { create: { scope: "global" } });
    expect(planProgress(plan).components.total).toBe(2);
    expect(provenanceCounts(plan).unrecorded).toBe(2);
  });
});

describe("source sections joined to the DOM components that render them (#540)", () => {
  /** A live section the page declared: heuristic-looking name, but `liveType` is the file path. */
  function declared(role: string, liveType: string): MigratedComponent {
    return { ...live(role, "page"), liveType, nameFrom: "manifest" } as MigratedComponent;
  }
  const srcAt = (name: string, file: string): SourceComponent => ({
    name,
    file,
    role: "section",
    scope: "page",
  });
  const build = (live: MigratedComponent[], sources: SourceComponent[]) =>
    buildMigrationPlan({
      bundle: bundleOf(live, [{ path: "/", kind: "home", components: live }]),
      source: { kind: "deco-fresh", label: "Deco/Fresh", dir: "/repo" },
      inventory: inv(sources),
    });

  const hero = declared("hero-banner", "site/sections/Hero/BannerCaroussel.tsx");
  const faq = declared("faq", "site/sections/Faq/Faq.tsx");
  const sources = [
    srcAt("BannerCaroussel", "sections/Hero/BannerCaroussel.tsx"),
    srcAt("Carousel", "sections/Carousel.tsx"),
  ];

  it("one component is one row, carrying both names", () => {
    const plan = build([hero, faq], sources);
    const row = plan.components.find((c) => c.name === "BannerCaroussel");
    expect(row).toMatchObject({
      origin: "both",
      liveName: "hero-banner",
      selector: ".hero-banner",
    });
    // A genuinely distinct pair stays two rows: `faq` has no source file, `Carousel` no DOM twin.
    expect(plan.components.map((c) => [c.name, c.origin]).sort()).toEqual([
      ["BannerCaroussel", "both"],
      ["Carousel", "source-only"],
      ["faq", "live-only"],
    ]);
    // The page lists the row, not the DOM spelling.
    expect(plan.pages[0]!.components).toEqual(["BannerCaroussel", "faq"]);
  });

  it("joins nothing when two source files claim the same declared type", () => {
    const plan = build(
      [hero],
      [
        srcAt("A", "sections/Hero/BannerCaroussel.tsx"),
        srcAt("B", "islands/Hero/BannerCaroussel.tsx"),
      ],
    );
    expect(plan.components).toHaveLength(3);
    expect(plan.components.every((c) => !c.liveName)).toBe(true);
  });

  it("folds an earlier plan's duplicate row into the joined one, keeping its decision", () => {
    const prev = build([hero, faq], sources);
    // The pre-join plan: the DOM-named twin exists as its own row and carries the decision.
    prev.components = [
      ...prev.components.filter((c) => c.name !== "BannerCaroussel"),
      {
        ...prev.components[0]!,
        name: "BannerCaroussel",
        origin: "source-only",
        liveName: undefined,
      },
      { ...prev.components[0]!, name: "hero-banner", origin: "live-only", file: null },
    ];
    setComponentStatus(prev, "hero-banner", "as-is");
    const out = mergePlanDecisions(build([hero, faq], sources), prev);
    const names = out.plan.components.map((c) => c.name).sort();
    expect(names).toEqual(["BannerCaroussel", "Carousel", "faq"]);
    expect(out.plan.components.find((c) => c.name === "BannerCaroussel")).toMatchObject({
      status: "as-is",
      foldedFrom: ["hero-banner"],
    });
    expect(out.folded).toEqual(["hero-banner → BannerCaroussel"]);
    expect(out.keptUncaptured).toEqual([]);
  });
});

describe("mergePlanDecisions — site-index rows", () => {
  it("keeps a pending site-index page on recapture, with its board card; drops a pending capture page", () => {
    const mk = (pages: unknown[]) => ({ components: [], pages }) as never as MigrationPlan;
    const prev = mk([
      {
        path: "/cat-0",
        kind: "plp",
        status: "pending",
        from: "site-index",
        template: "plp#1",
        boardItemId: "b1",
      },
      { path: "/gone", kind: "other", status: "pending" },
    ]);
    const r = mergePlanDecisions(mk([{ path: "/", kind: "home", status: "pending" }]), prev);
    expect(r.plan.pages.map((p) => p.path)).toEqual(["/", "/cat-0"]);
    expect(r.plan.pages[1]?.boardItemId).toBe("b1");
  });
});
