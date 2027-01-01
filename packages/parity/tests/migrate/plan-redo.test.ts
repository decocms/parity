import { readFileSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startOf } from "../../src/hub/dir-lock.ts";
import { redoPlan } from "../../src/migrate/plan-redo.ts";
import {
  type MigrationPlan,
  type PlanComponent,
  loadPlan,
  savePlan,
} from "../../src/migrate/plan.ts";
import type { LoadedRecording } from "../../src/storage/capture-store.ts";
import { acmeHelp, acmeHome } from "../helpers/io-page.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

/** A recording with the visual pass of each page at one viewport: DOM only, no box tree. */
const recording = (pages: Record<string, string>): LoadedRecording =>
  ({
    ctx: {
      viewports: ["mobile"],
      prodPages: Object.entries(pages).map(([path, html]) => ({
        url: `https://www.example.com${path}`,
        viewport: "mobile",
        pass: "visual",
        status: 200,
        screenshotPath: `files/${path.replace(/\W/g, "_")}.png`,
        html,
      })),
      visualProbes: new Map(),
    },
  }) as unknown as LoadedRecording;

const row = (name: string, extra: Partial<PlanComponent> = {}): PlanComponent => ({
  name,
  role: name,
  scope: "page",
  origin: "live-only",
  status: "pending",
  file: null,
  selector: null,
  nameFrom: "heuristic",
  reference: null,
  verified: null,
  ...extra,
});

/** The detector's plan of a real store, shape only: the header ported, one of its menus under four names, a whole
 * app taken for a banner, a decided strip and a row a person added. */
const guessed = (): MigrationPlan => ({
  url: "https://www.example.com",
  timestamp: "2027-01-01T00:00:00.000Z",
  source: { kind: "live-only", label: "live", dir: null, notes: [] },
  target: { name: "tanstack-deco" },
  pages: [
    {
      path: "/",
      kind: "home",
      status: "code",
      navigation: { mode: "spa", reason: "the source navigates client-side" },
      boardItemId: "card-1",
      components: [
        "submenu",
        "submenu-nav",
        "product-submenu",
        "category-submenu",
        "privacy-banner",
      ],
    },
    { path: "/help", kind: "other", status: "pending", components: ["submenu", "promo-strip"] },
  ],
  components: [
    row("header", {
      scope: "global",
      status: "done",
      statusSource: "human",
      selector: "body > div:nth-of-type(1) > div > div > div > header",
    }),
    ...["submenu", "submenu-nav", "product-submenu", "category-submenu"].map((n) =>
      row(n, { selector: "#header-menu > li:nth-of-type(8) > nav" }),
    ),
    row("privacy-banner", { selector: "div.render-container" }),
    row("promo-strip", {
      status: "as-is",
      selector: ".promo",
      reference: {
        url: "",
        selector: null,
        note: "2027-01-01: accepted, the strip ends with the campaign",
      },
    }),
    row("size-guide", { origin: "manual", status: "pending" }),
  ],
});

let tmp: ReturnType<typeof makeTmpDir>;
beforeEach(() => {
  tmp = makeTmpDir("plan-redo-");
  savePlan(tmp.path, guessed());
});
afterEach(() => tmp.cleanup());

const rec = () => recording({ "/": acmeHome(), "/help": acmeHelp() });

describe("redoPlan", () => {
  it("shows what it would change and writes nothing without being asked", () => {
    const before = readFileSync(join(tmp.path, "migration-plan.json"), "utf8");
    const r = redoPlan(tmp.path, { recording: rec() });
    if ("unavailable" in r) throw new Error(r.unavailable);
    expect(r.written).toBe(false);
    expect(r.pages.read).toBe(2);
    expect(r.added.length).toBeGreaterThan(5);
    expect(readFileSync(join(tmp.path, "migration-plan.json"), "utf8")).toBe(before);
  });

  it("a row the run ported without the menus folded into it is work again; a person's or QA's word on it stands", () => {
    const header = (over: Partial<PlanComponent>) => {
      const plan = guessed();
      Object.assign(plan.components.find((c) => c.name === "header") as PlanComponent, over);
      savePlan(tmp.path, plan);
      const r = redoPlan(tmp.path, { recording: rec(), write: true });
      if ("unavailable" in r) throw new Error(r.unavailable);
      const row = loadPlan(tmp.path)?.components.find((c) => c.name === "header");
      return { reopened: r.reopened, status: row?.status, note: row?.reference?.note };
    };
    const again = header({ statusSource: undefined });
    expect(again).toMatchObject({ reopened: ["header"], status: "pending" });
    expect(again.note).toMatch(/add what it was written without: submenu, /);
    expect(header({ statusSource: "human" })).toMatchObject({ reopened: [], status: "done" });
    const verified = { at: "2027-01-01T00:00:00.000Z", verdict: "pass", against: "prod" } as never;
    expect(header({ statusSource: undefined, verified })).toMatchObject({
      reopened: [],
      status: "done",
    });
  });

  it("merges: ported and decided rows stay, nested menus join the header, a row no section backs leaves as vanished", () => {
    const r = redoPlan(tmp.path, {
      recording: rec(),
      write: true,
      now: new Date("2027-01-02T00:00:00Z"),
    });
    if ("unavailable" in r) throw new Error(r.unavailable);
    expect(r.written).toBe(true);
    const plan = loadPlan(tmp.path) as MigrationPlan;
    const by = (n: string) => plan.components.find((c) => c.name === n);

    // The header keeps its `done` and takes the declared selector and parts.
    expect(by("header")).toMatchObject({
      status: "done",
      selector: "header.site-header",
      nameFrom: "manifest",
    });
    expect(by("header")?.parts?.length).toBeGreaterThan(0);
    // Four names for one menu inside the header: folded into it, not rows.
    expect(r.folded).toHaveLength(4);
    expect(new Set(r.folded.map((f) => f.into))).toEqual(new Set(["header"]));
    expect(by("header")?.foldedFrom).toEqual([
      "submenu",
      "submenu-nav",
      "product-submenu",
      "category-submenu",
    ]);
    expect(by("submenu")).toBeUndefined();
    // The whole app taken for a banner holds no section of its own: it stays, vanished, saying why.
    expect(r.removed.map((x) => x.name)).toEqual(["privacy-banner"]);
    expect(by("privacy-banner")).toMatchObject({ status: "vanished", statusSource: "reconcile" });
    expect(by("privacy-banner")?.reference?.note).toMatch(
      /^2027-01-02: guessed from the page's HTML/,
    );
    // Decided and hand-added rows are never touched.
    expect(by("promo-strip")).toMatchObject({ status: "as-is" });
    expect(by("size-guide")).toMatchObject({ origin: "manual" });
    expect(r.kept).toEqual(expect.arrayContaining(["header", "promo-strip", "size-guide"]));

    // Pages keep their status, navigation and card; their rows are their sections now.
    const home = plan.pages.find((p) => p.path === "/");
    expect(home).toMatchObject({
      status: "code",
      navigation: { mode: "spa" },
      boardItemId: "card-1",
    });
    expect(home?.components).toContain("hero");
    expect(home?.components).not.toContain("submenu");
    expect(home?.sections?.length).toBe(13);
    expect(r.counts.rows.before).toBe(8);
    expect(r.counts.rows.after).toBeGreaterThan(r.counts.rows.before);
  });

  it("keeps the row of what opens: no section of a closed page declares a side menu", () => {
    const plan = guessed();
    plan.components.push(
      row("menu-open", {
        scope: "global",
        selector: "#header-menu > li:nth-of-type(8) > nav",
        opens: [{ id: "menu-menu", as: "row" }],
      }),
    );
    savePlan(tmp.path, plan);
    const r = redoPlan(tmp.path, { recording: rec(), write: true });
    if ("unavailable" in r) throw new Error(r.unavailable);
    expect(r.kept).toContain("menu-open");
    expect(loadPlan(tmp.path)?.components.find((c) => c.name === "menu-open")).toMatchObject({
      status: "pending",
      opens: [{ id: "menu-menu", as: "row" }],
    });
  });

  it("is refused while an agent holds a page, and says so", () => {
    const plan = guessed();
    (plan.pages[1] as MigrationPlan["pages"][number]).claim = {
      token: "t",
      by: "porter",
      heartbeatAt: new Date().toISOString(),
      host: hostname(),
      pid: process.pid,
      pst: startOf(process.pid),
    };
    savePlan(tmp.path, plan);
    const before = readFileSync(join(tmp.path, "migration-plan.json"), "utf8");
    const r = redoPlan(tmp.path, { recording: rec(), write: true });
    if ("unavailable" in r) throw new Error(r.unavailable);
    expect(r.written).toBe(false);
    expect(r.blocked).toMatch(/1 page\(s\) held by an agent \(\/help\)/);
    expect(readFileSync(join(tmp.path, "migration-plan.json"), "utf8")).toBe(before);
  });

  it("is refused while the porting loop runs", () => {
    writeFileSync(
      join(tmp.path, "porting.lock"),
      JSON.stringify({ pid: process.pid, pst: startOf(process.pid) }),
    );
    const r = redoPlan(tmp.path, { recording: rec(), write: true });
    expect("unavailable" in r ? r.unavailable : r.blocked).toBe("the porting loop is running");
  });

  it("writes nothing and says why when nothing on disk declares the sections", () => {
    const before = readFileSync(join(tmp.path, "migration-plan.json"), "utf8");
    expect(redoPlan(tmp.path, { recording: null, write: true })).toEqual({
      unavailable: expect.stringMatching(/^no recording of production and no capture/),
    });
    const plain = recording({ "/": "<html><body><header>x</header><main>y</main></body></html>" });
    expect(redoPlan(tmp.path, { recording: plain, write: true })).toEqual({
      unavailable: expect.stringMatching(/names sections the store declares/),
    });
    expect(readFileSync(join(tmp.path, "migration-plan.json"), "utf8")).toBe(before);
  });

  it("leaves a page the recording lacks as it was, and says it was not read", () => {
    const r = redoPlan(tmp.path, { recording: recording({ "/": acmeHome() }), write: true });
    if ("unavailable" in r) throw new Error(r.unavailable);
    expect(r.pages.unread).toEqual([
      { path: "/help", why: "the recording has no visual pass of this page" },
    ]);
    const plan = loadPlan(tmp.path) as MigrationPlan;
    const help = plan.pages.find((p) => p.path === "/help");
    // Its rows stay, the guessed menu too: nothing was read that could replace it.
    expect(help?.components).toEqual(["submenu", "promo-strip"]);
    expect(help).not.toHaveProperty("sections");
    expect(plan.components.find((c) => c.name === "submenu")?.status).toBe("pending");
  });
});
