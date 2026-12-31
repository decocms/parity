import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { productionVaries } from "../../src/hub/page-loop-steps.ts";
import { PROD_VARIES_FILE, type PageVaries } from "../../src/migrate/prod-varies.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

let tmp: ReturnType<typeof makeTmpDir>;
let golden: string;
beforeEach(() => {
  tmp = makeTmpDir();
  golden = join(tmp.path, "golden");
  mkdirSync(golden);
});
afterEach(() => tmp.cleanup());

const measured = (pages: Array<Partial<PageVaries> & { state: PageVaries["state"] }>) =>
  writeFileSync(
    join(golden, PROD_VARIES_FILE),
    JSON.stringify({
      ...{ version: 1, recordedAt: "2026-12-01T00:00:00.000Z", measuredAt: "t", maxShare: 0.33 },
      ...{
        seen: "the two loads of production in the recording of 2026-12-01",
        kept: "its first load",
      },
      pages: pages.map((p) => ({ key: `/::${p.viewport}`, page: "/", regions: [], ...p })),
    }),
  );
const banner = { x: 0, y: 100, width: 1440, height: 500, type: "image-source", summary: "s" };

describe("the brief about production's own variation (#908)", () => {
  it("tells porter, fixer and judges where it varies, and what to do with it", () => {
    measured([
      { viewport: "desktop", state: "varies", regions: [banner] },
      { viewport: "mobile", state: "steady" },
    ]);
    const { fact, part } = productionVaries(golden, "/");
    expect(fact).toContain("desktop: 1 region(s) vary, at 0,100 1440×500 (image-source)");
    expect(fact).toContain("mobile: no difference between its two loads");
    expect(fact).toContain("reference: its first load");
    const text = part.join("\n");
    expect(text).toContain("## Production varies by itself on this page");
    expect(text).toContain("still a defect");
    expect(text).not.toContain("unsteady");
  });

  it("says unsteady apart, with nothing set aside", () => {
    measured([
      { viewport: "desktop", state: "unsteady", reason: "its two loads had different heights" },
    ]);
    const { fact, part } = productionVaries(golden, "/");
    expect(fact).toContain("unsteady, its two loads had different heights; no region is set aside");
    expect(part.join("\n")).toContain("## Production is unsteady on this page");
  });

  it("says not checked, with no part, when nobody measured it: never as a page that does not vary", () => {
    for (const [dir, page] of [
      [undefined, "/"],
      [golden, "/"],
    ] as const) {
      const { fact, part } = productionVaries(dir, page);
      expect(fact).toMatch(/^not checked/);
      expect(part).toEqual([]);
    }
    measured([{ viewport: "desktop", state: "steady" }]);
    expect(productionVaries(golden, "/other").fact).toMatch(/^not checked/);
    const steady = productionVaries(golden, "/");
    expect(steady.fact).toMatch(/^desktop: no difference/);
    expect(steady.part).toEqual([]);
  });
});
