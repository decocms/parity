import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as cheerio from "cheerio";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  applyOpenStates,
  openStatesFact,
  placeOpening,
} from "../../src/migrate/open-states-plan.ts";
import type { RecordedOpenView, RecordedOpening } from "../../src/migrate/open-states.ts";
import {
  type MigrationPlan,
  type PlanComponent,
  loadPlan,
  savePlan,
} from "../../src/migrate/plan.ts";
import {
  loadCheckContext,
  saveCheckContext,
  saveFetchLog,
} from "../../src/storage/capture-store.ts";
import { makeContext } from "../helpers/make-context.ts";
import { makePageCapture } from "../helpers/make-page-capture.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const PROD = "https://acme.example.com";

/** The home as a load reads it: the drawer and the minicart are closed shells on <body>. */
const AT_LOAD = `<html><body>
<header><button id="hamburger">☰</button><ul class="mega"><li><a href="/novidades">Novidades</a><div class="panel"><a href="/a">A</a></div></li></ul><button id="cart">Sacola</button></header>
<div id="drawer"></div>
<div id="overlay"></div>
<main><h1>Acme</h1></main>
</body></html>`;

const row = (
  name: string,
  selector: string | null,
  scope: PlanComponent["scope"] = "page",
): PlanComponent => ({
  name,
  role: name,
  scope,
  origin: "live-only",
  status: "pending",
  file: null,
  selector,
});

const view = (over: Partial<RecordedOpenView>): RecordedOpenView => ({
  status: "open",
  page: "/",
  panelPath: "html > body > div:nth-of-type(1)",
  box: { x: 0, y: 0, width: 300, height: 839 },
  html: "open-states/x.mobile.html",
  boxTree: null,
  text: "",
  links: [],
  images: [],
  levels: [],
  facts: { focusInside: false, escapeCloses: true, outsideCloses: null, focusOpens: null },
  emptyWhenClosed: true,
  ...over,
});

const opening = (over: Partial<RecordedOpening>): RecordedOpening => ({
  id: "menu-abrir-menu",
  kind: "menu",
  action: "click",
  label: "Abrir menu",
  selector: "#hamburger",
  triggerPath: "html > body > header > button:nth-of-type(1)",
  pages: ["/", "/c/roupas"],
  global: true,
  views: { mobile: view({}) },
  ...over,
});

const ROWS = [
  row("header", "html > body > header", "global"),
  row("side-drawer", "html > body > div:nth-of-type(1)"),
  row("hero", "html > body > main"),
];

describe("placeOpening: the stated rule", () => {
  const $ = cheerio.load(AT_LOAD);
  it("a row that is the opened panel is the opening (panel), even when it is big", () => {
    expect(placeOpening($, "mobile", opening({}), view({}), ROWS)).toEqual({
      place: "panel",
      row: "side-drawer",
    });
  });
  it("a small panel is part of the row that holds its trigger; the header around a mega menu is its owner", () => {
    const mega = opening({
      id: "megamenu-novidades",
      kind: "megamenu",
      action: "hover",
      triggerPath: "html > body > header > ul > li",
    });
    const v = view({
      panelPath: "html > body > header > ul > li > div",
      box: { x: 0, y: 40, width: 600, height: 200 },
    });
    expect(placeOpening($, "desktop", mega, v, ROWS)).toEqual({ place: "part", row: "header" });
  });
  it("an accordion that unfolds in place is its row's content, however long", () => {
    const column = opening({
      id: "megamenu-produtos",
      kind: "megamenu",
      action: "click",
      triggerPath: "html > body > header > ul > li",
    });
    const v = view({
      panelPath: "html > body > header > ul > li > div",
      box: { x: 0, y: 40, width: 412, height: 700 },
    });
    expect(placeOpening($, "mobile", column, v, ROWS)).toEqual({ place: "part", row: "header" });
    const hover = { ...column, action: "hover" as const };
    expect(placeOpening($, "mobile", hover, v, ROWS)).toEqual({ place: "row", row: null });
  });
  it("a big panel no row is, is a row of its own; so is one whose trigger no row holds", () => {
    const cart = opening({
      id: "minicart-sacola",
      kind: "minicart",
      triggerPath: "html > body > header > button:nth-of-type(2)",
    });
    const v = view({
      panelPath: "html > body > aside",
      box: { x: 90, y: 0, width: 320, height: 839 },
    });
    expect(placeOpening($, "mobile", cart, v, ROWS)).toEqual({ place: "row", row: null });
    const many = view({
      panelPath: "html > body > aside",
      box: { x: 0, y: 0, width: 100, height: 100 },
      links: Array.from({ length: 20 }, (_, i) => ({
        href: `/${i}`,
        text: `${i}`,
        level: 1 as const,
      })),
    });
    expect(placeOpening($, "mobile", cart, many, ROWS)).toEqual({ place: "row", row: null });
    const orphan = opening({ triggerPath: "html > body > nav > button" });
    const small = view({
      panelPath: "html > body > aside",
      box: { x: 0, y: 0, width: 100, height: 100 },
    });
    expect(placeOpening($, "mobile", orphan, small, ROWS)).toEqual({ place: "row", row: null });
  });
});

describe("applyOpenStates", () => {
  const tmp = makeTmpDir();
  const dir = tmp.path;
  const golden = join(dir, "golden");
  beforeEach(() => {
    const prodPages = ["/", "/c/roupas"].map((p) =>
      makePageCapture({
        url: `${PROD}${p}`,
        pass: "visual",
        pairKey: p,
        viewport: "mobile",
        html: AT_LOAD,
      }),
    );
    saveCheckContext(golden, makeContext({ prodPages, viewports: ["mobile"] }), {
      prodUrl: PROD,
      candUrl: PROD,
    });
    saveFetchLog(golden, { formatVersion: 1, entries: [] });
    const plan: MigrationPlan = {
      url: `${PROD}/`,
      timestamp: "t",
      source: { kind: "live-only", label: "", dir: null, notes: [] },
      target: { name: null },
      pages: [
        {
          path: "/",
          kind: "home",
          status: "pending",
          components: ["header", "side-drawer", "hero"],
        } as MigrationPlan["pages"][number],
        {
          path: "/c/roupas",
          kind: "plp",
          status: "pending",
          components: ["header"],
        } as MigrationPlan["pages"][number],
      ],
      components: ROWS.map((r) => ({ ...r })),
    };
    savePlan(dir, plan);
  });
  afterEach(() => tmp.cleanup());

  it("reads an old recording as not recorded and changes nothing", () => {
    expect(applyOpenStates(dir)).toBeNull();
    expect(loadPlan(dir)?.components.some((c) => c.opens || c.closedEmpty)).toBe(false);
  });

  it("puts each opening on its row, marks the empty shell, and gives the porter the open capture", () => {
    writeFileSync(join(golden, "open-states.x.html"), "");
    const menuHtml = '<div id="drawer"><nav><a href="/roupas">Roupas</a></nav></div>';
    writeFileSync(join(golden, "menu.mobile.html"), menuHtml);
    writeFileSync(join(golden, "cart.mobile.html"), "<aside><p>Sua sacola está vazia</p></aside>");
    const record = {
      version: 1,
      recordedAt: "t",
      prodUrl: PROD,
      viewports: ["mobile"],
      pages: [{ path: "/" }],
      limits: { pages: 1, perPage: 8, budgetMs: 1, levels: 6 },
      truncated: false,
      refused: [],
      states: [
        opening({
          views: {
            mobile: view({
              html: "menu.mobile.html",
              links: [{ href: "/roupas", text: "Roupas", level: 1 }],
            }),
          },
        }),
        opening({
          id: "minicart-sacola",
          kind: "minicart",
          label: "Sacola",
          triggerPath: "html > body > header > button:nth-of-type(2)",
          views: {
            mobile: view({
              html: "cart.mobile.html",
              panelPath: "html > body > aside",
              box: { x: 90, y: 0, width: 320, height: 839 },
            }),
          },
        }),
      ],
    };
    writeFileSync(join(golden, "open-states.json"), JSON.stringify(record));
    const out = applyOpenStates(dir);
    expect(out?.placed).toEqual([
      "side-drawer ← menu-abrir-menu (panel)",
      "minicart-open ← minicart-sacola (row)",
    ]);
    expect(out?.added).toEqual(["minicart-open"]);
    const plan = loadPlan(dir) as MigrationPlan;
    const drawer = plan.components.find((c) => c.name === "side-drawer") as PlanComponent;
    expect(drawer.closedEmpty).toBe(true);
    expect(drawer.opens).toEqual([{ id: "menu-abrir-menu", as: "panel" }]);
    const cart = plan.components.find((c) => c.name === "minicart-open");
    expect(cart?.scope).toBe("global");
    // On the pages its trigger is on.
    expect(plan.pages.map((p) => p.components?.includes("minicart-open"))).toEqual([true, true]);
    expect(openStatesFact(drawer)).toContain("1 opening(s) recorded OPEN: menu-abrir-menu (panel)");

    const manifest = JSON.parse(
      readFileSync(join(dir, "migrate", "acme.example.com", "manifest.json"), "utf8"),
    );
    const entry = manifest.components.find((c: { role: string }) => c.role === "minicart-open");
    expect(entry.openStates[0]).toMatchObject({
      id: "minicart-sacola",
      viewport: "mobile",
      as: "row",
    });
    expect(entry.openStates[0].html).toContain("Sua sacola está vazia");
    const d = manifest.components.find((c: { role: string }) => c.role === "side-drawer");
    expect(d.openStates[0].links).toEqual([{ href: "/roupas", text: "Roupas", level: 1 }]);

    // Recomputed whole: the opening gone from the recording takes its made row with it, a decided row stays.
    writeFileSync(
      join(golden, "open-states.json"),
      JSON.stringify({ ...record, states: [record.states[0]] }),
    );
    expect(applyOpenStates(dir)?.removed).toEqual(["minicart-open"]);
    expect(loadPlan(dir)?.pages.some((p) => p.components?.includes("minicart-open"))).toBe(false);
    expect(existsSync(join(golden, "context.json"))).toBe(true);
    expect(loadCheckContext(golden).ctx.prodPages).toHaveLength(2);
  });
});
