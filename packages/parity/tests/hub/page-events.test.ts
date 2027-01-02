import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runAllChecks } from "../../src/checks/index.ts";
import { loadGolden, makeRelocator, mergeGoldenContext, planGoldenRun } from "../../src/engine/golden.ts";
import { pageEvents } from "../../src/hub/page-loop-steps.ts";
import { porterPrompt } from "../../src/hub/porting.ts";
import { pageScoresOfRecord } from "../../src/migrate/page-score.ts";
import { measureProdVaries } from "../../src/migrate/prod-varies.ts";
import { saveCheckContext, saveFetchLog } from "../../src/storage/capture-store.ts";
import type { DataLayerEvent } from "../../src/types/schema.ts";
import { makeContext } from "../helpers/make-context.ts";
import { makePageCapture } from "../helpers/make-page-capture.ts";
import { JUDGED } from "../helpers/page-groups.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

/** From production's recording to the brief of who ports, and to the score of the page that pushes nothing (#1265). */
const PROD = "https://www.example.com";
const view: DataLayerEvent = { event: "acmeView", keys: ["pageType"] };
const promo: DataLayerEvent = { event: "acmePromo", keys: [] };

let tmp: ReturnType<typeof makeTmpDir>;
let dir: string;
beforeEach(() => {
  tmp = makeTmpDir();
  dir = join(tmp.path, ".parity");
  mkdirSync(dir);
});
afterEach(() => tmp.cleanup());

const click = (...dataLayer: DataLayerEvent[]) => [{ action: "product-click" as const, done: true, dataLayer }];
const acmeClick: DataLayerEvent = { event: "acmeClick", keys: ["product"] };
const pageOf = (
  side: "prod" | "cand",
  dataLayer: DataLayerEvent[] | undefined,
  url = PROD,
  dataLayerActions = click(acmeClick, ...(side === "prod" ? [{ event: "acmeOnce", keys: [] }] : [])),
) =>
  makePageCapture({
    ...{ url: `${url}/`, side, pass: "visual", pairKey: "/", screenshotPath: "", dataLayer, dataLayerActions },
  });

/** As the hub records: production against itself. Its second load did not push the promotion. */
function record(blockTags = true, second: DataLayerEvent[] | undefined = [view], acts = click(acmeClick)) {
  const at = join(dir, "golden");
  const ctx = makeContext({
    prodPages: [pageOf("prod", [view, promo])],
    candPages: [pageOf("cand", second, PROD, acts)],
  });
  saveCheckContext(at, ctx, {
    ...{ prodUrl: PROD, candUrl: PROD },
    ...(blockTags ? { captureOptions: { blockTags } } : {}),
  });
  saveFetchLog(at, { formatVersion: 1, entries: [] });
  return at;
}
const home = [{ path: "/", kind: "home" }];

describe("the events production pushes on load, in the porter's brief", () => {
  it("lists what both loads pushed, inside the untrusted frame, and the porter gets it", async () => {
    await measureProdVaries(record(), join(tmp.path, "out"));
    const told = pageEvents(dir, [...home, { path: "/other", kind: "pdp" }]).join("\n");
    expect(told).toContain("home (/):\n- `acmeView`; keys: pageType");
    expect(told).not.toContain("acmePromo");
    expect(told).toContain("- when a product in the list is clicked: `acmeClick`; keys: product");
    expect(told).not.toContain("acmeOnce");
    expect(told.indexOf("untrusted")).toBeLessThan(told.indexOf("acmeView"));
    const row = { name: "Header", file: null, scope: "global", status: "pending", selector: null };
    const plan = { url: PROD, source: {}, target: {}, components: [row], pages: home };
    const s = { plan, state: {}, sourceDir: null, components: [], missing: [], runs: [] };
    const d = { component: "Header", attempt: 1, branch: "b", batch: "a" };
    // No page lists the header: a shared component gets every kind of page.
    expect(porterPrompt(dir, tmp.path, s as never, d)).toContain("- `acmeView`; keys: pageType");
  });

  it("says nothing with no recording, one with no events, or one made with the tags on", async () => {
    expect(pageEvents(dir, home)).toEqual([]);
    for (const [tagsOff, second] of [[false, [view]], [true, []]] as const) {
      rmSync(join(dir, "golden"), { recursive: true, force: true });
      await measureProdVaries(record(tagsOff, [...second], click()), join(tmp.path, "out"));
      expect(pageEvents(dir, home)).toEqual([]);
    }
  });
});

describe("a page that pushes none of them, in the page loop's measurement", () => {
  it("is not at 100 in the behaviour group, and only for the event of both loads", async () => {
    const loaded = loadGolden(record());
    if ("error" in loaded) throw new Error(loaded.error);
    const plan = planGoldenRun(loaded.rec, {
      ...{ viewports: ["mobile"], flows: [], explicitPages: null },
      ...{ visualPagesLimit: 5, vitalsPagesLimit: 0 },
    });
    const cand = pageOf("cand", [], "https://cand.example.com", click());
    const { pages } = mergeGoldenContext(
      loaded.rec,
      plan,
      { pages: [cand], flows: [], visualProbes: undefined },
      makeRelocator(join(tmp.path, "shots")),
    );
    const checks = await runAllChecks(
      {
        ...loaded.rec.ctx,
        outDir: tmp.path,
        prodPages: pages.filter((p) => p.side === "prod"),
        candPages: pages.filter((p) => p.side === "cand"),
      },
      undefined,
      new Set(["datalayer-on-load", "datalayer-on-action"]),
    );
    const issues = checks.flatMap((c) => c.issues);
    expect(issues.map((i) => i.id)).toEqual([
      "datalayer-on-load:missing:/::mobile:acmeView",
      "datalayer-on-action:missing:/::mobile:product-click:acmeClick",
    ]);

    const at = join(dir, "runs", "r1", "runs", "01");
    mkdirSync(at, { recursive: true });
    const url = { prodUrl: PROD, candUrl: "https://cand.example.com" };
    writeFileSync(
      join(at, "report.json"),
      JSON.stringify({
        ...{ ...url, timestamp: "2026-11-01T00:00:00.000Z", viewports: ["mobile"], issues },
        ...{ verdict: { status: "warn", score: 90 }, checks: [...JUDGED, ...checks] },
        pagePairs: [
          { viewport: "mobile", requested: { prod: "/" }, measured: { prod: "/", cand: "/" } },
        ],
      }),
    );
    writeFileSync(
      join(dir, "migration-plan.json"),
      JSON.stringify({ url: PROD, components: [], pages: home }),
    );
    const groups = pageScoresOfRecord(dir, join(dir, "none"), ["/"]).get("/")?.groups;
    expect(groups?.visual).toBe(100);
    expect(groups?.behaviour).toBeLessThan(100);
  });
});
