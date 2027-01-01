import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { productionVaries, promptFor } from "../../src/hub/page-loop-steps.ts";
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

describe("the triager's brief, which decides what becomes a card (#908)", () => {
  type Prompt = Parameters<typeof promptFor>;
  const ASIDE = "visual:heatmap:/::desktop:0";
  const triage = (facts: Record<string, unknown>, plan = { url: "https://shop.example.com" }) =>
    promptFor(
      {
        ...{ do: "dispatch", agent: "triager", page: "/", round: 1, attempt: 1, cards: [] },
        ...{ refs: [], reason: "below target", facts: { score: 80, target: 95, ...facts } },
      } as unknown as Prompt[0],
      {
        ...{ dir: tmp.path, plan: { ...plan, pages: [], components: [] }, page: "/", cards: [] },
        ...{ rows: [], events: [], branch: "b", state: {}, measured: '{"top":[]}' },
      } as unknown as Prompt[1],
    );

  it("false positive: says how many findings the run set aside, lists them inside the untrusted frame, and where it varies", () => {
    // A recording is there (`goldenDir` asks for its context), measured against itself.
    writeFileSync(join(golden, "context.json"), "{}");
    measured([{ viewport: "desktop", state: "varies", regions: [banner] }]);
    const live = { id: "visual:heatmap:/::desktop:1", summary: "[size] banner height", cards: [] };
    const p = triage({ issues: [live], setAside: [ASIDE], setAsideCount: 1 });
    expect(p).toContain(
      "1 finding(s) of this page lie wholly inside regions where production differs",
    );
    expect(p).toContain("Do not file a finding for them");
    // The ids name the page's path, which the page chose: inside the measurement's frame, and nowhere else.
    const open = p.indexOf("source=measurement>");
    const close = p.indexOf("</", open);
    expect(open).toBeGreaterThan(0);
    expect(p.slice(open, close)).toContain(`set_aside_production_varies: ["${ASIDE}"]`);
    expect(p.slice(0, open)).not.toContain(ASIDE);
    expect(p.slice(close)).not.toContain(ASIDE);
    expect(p).toContain("production_varies: desktop: 1 region(s) vary");
    expect(p).toContain("## Production varies by itself on this page");
  });

  it("a link that waits for another page is not to be carded; a wrong destination stays on the list", () => {
    const wrong = { id: "link-destination:wrong:nav:sale", summary: "should go to /sale", cards: [] };
    const waiting = [{ id: "nav:broken:/shoes", waitsFor: "/shoes" }];
    const p = triage({ issues: [wrong], waiting, waitingCount: 1 });
    expect(p).toContain("1 link(s) of this page fail because they lead to a page the plan still has");
    expect(p).toContain(`waiting_for_other_pages: ${JSON.stringify(waiting)}`);
    expect(p).toContain(`issues_of_this_page: ${JSON.stringify([wrong])}`);
    expect(triage({ issues: [wrong] })).not.toContain("waiting_for_other_pages");
  });

  it("names the groups below target and each issue's own; go-live findings are told apart, not dropped", () => {
    const seo = { id: "meta:title:/", group: "seo", summary: "title differs", cards: [] };
    const below = [{ group: "seo", score: 92, target: 100 }];
    const p = triage({ issues: [seo], below, goLive: ["vitals:lcp:/"], goLiveCount: 1 });
    expect(p).toContain("Below target: seo 92 of 100");
    expect(p).toContain(`issues_of_this_page: ${JSON.stringify([seo])}`);
    expect(p).toContain("1 finding(s) of this page are about analytics");
    expect(p).toContain('judged_at_go_live: ["vitals:lcp:/"]');
    expect(triage({ issues: [seo], below })).not.toContain("judged_at_go_live");
  });

  it("real defect: with nothing set aside it says nothing of it, and every listed issue stays the triage's", () => {
    const live = { id: "visual:heatmap:/::desktop:1", summary: "[size] banner height", cards: [] };
    const p = triage({ issues: [live] });
    expect(p).not.toContain("set_aside_production_varies");
    expect(p).not.toContain("lie wholly inside regions");
    expect(p).toContain("visual:heatmap:/::desktop:1");
    // No recording: not checked, never "does not vary".
    expect(p).toContain("production_varies: not checked");
  });
});
