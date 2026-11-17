import { describe, expect, it } from "vitest";
import { ALL_CHECKS_BY_NAME } from "../../src/checks/index.ts";
import { firstViewportSsr } from "../../src/checks/first-viewport-ssr.ts";
import { MODULES } from "../../src/checks/modules.ts";
import { TOLERANCES } from "../../src/checks/tolerances.ts";
import { capTriggers, computeScore } from "../../src/engine/verdict.ts";
import { groupIssues } from "../../src/report/group-issues.ts";
import type { FirstViewportProbe, Viewport } from "../../src/types/schema.ts";
import { makeContext } from "../helpers/make-context.ts";
import { content, deferred, deferredHero, hero, probe, section } from "../helpers/make-first-viewport.ts";
import { makePairedPages } from "../helpers/make-page-capture.ts";

function run(
  prod: FirstViewportProbe | undefined,
  cand: FirstViewportProbe | undefined,
  o: { candUrl?: string; viewport?: Viewport; url?: string } = {},
) {
  const { prod: p, cand: c } = makePairedPages({
    url: o.url,
    viewport: o.viewport,
    prodOver: { firstViewport: prod },
    candOver: {
      firstViewport: cand,
      ...(o.candUrl ? { url: o.candUrl, finalUrl: o.candUrl } : {}),
    },
  });
  return firstViewportSsr(makeContext({ prodPages: [p], candPages: [c] }));
}

const ids = (r: ReturnType<typeof run>, prefix: string) =>
  r.issues.filter((i) => i.id.startsWith(prefix));

describe("first-viewport-ssr", () => {
  it("is registered, and lives in the html module", () => {
    expect(ALL_CHECKS_BY_NAME["first-viewport-ssr"]).toBeTypeOf("function");
    expect(MODULES.html.checks).toContain("first-viewport-ssr");
  });

  describe("true positives", () => {
    it("cand defers the header, prod server-renders it -> high regression naming what is missing", () => {
      const r = run(probe([section(), hero()]), probe([deferred(), hero()]));
      expect(r.status).toBe("fail");
      const i = ids(r, "first-viewport:regression:")[0];
      expect(i?.severity).toBe("high");
      expect(i?.inconclusive).toBeUndefined();
      expect(i?.summary).toContain("Header");
      expect(i?.summary).toContain("0 of 99 links");
      expect(i?.summary).toContain("0 of 1 inputs");
      expect(i?.details).toContain("14% of the first viewport");
      expect(r).toMatchObject({ compared: 1, passed: 0, inconclusive: 0, unit: "page-pair" });
    });

    it("both sides defer the header -> a real medium 'prod has the same flaw' finding, not a regression", () => {
      const r = run(probe([deferred(), hero()]), probe([deferred(), hero()]));
      expect(r.status).toBe("warn");
      expect(ids(r, "first-viewport:regression:")).toEqual([]);
      const i = ids(r, "first-viewport:improve:")[0];
      expect(i?.severity).toBe("medium");
      expect(i?.inconclusive).toBeUndefined();
      expect(i?.summary).toContain("prod has the same flaw");
      expect(i?.details).toContain("owner's decision");
      expect(r).toMatchObject({ compared: 1, passed: 0 });
    });

    it("client-rendered SPA shell on BOTH sides -> improve findings, never a regression", () => {
      const shell = (): FirstViewportProbe =>
        probe([
          deferred({ name: "header", keys: [], landmark: "header", server: null }),
          deferred({
            name: "main",
            keys: [],
            landmark: "main",
            share: 0.8,
            final: content(900, 40, 6),
            server: null,
          }),
        ]);
      const r = run(shell(), shell());
      expect(ids(r, "first-viewport:regression:")).toEqual([]);
      expect(ids(r, "first-viewport:improve:").map((i) => i.severity)).toEqual(["medium", "medium"]);
      expect(r.status).toBe("warn");
    });

    it("a section with no prod counterpart is reported as improve with that said", () => {
      const r = run(probe([hero()]), probe([deferred({ name: "Promo", keys: ["site/Promo.tsx"], landmark: null }), hero()]));
      const i = ids(r, "first-viewport:improve:Promo")[0];
      expect(i?.summary).toContain("no prod counterpart");
      expect(i?.severity).toBe("medium");
    });

    it("a skeleton that kept one logo image is still deferred (mean, not max)", () => {
      // images 3/3 but text 0/400, links 0/99, inputs 0/1 -> mean 0.25
      const r = run(probe([section()]), probe([deferred({ server: content(0, 0, 3) })]));
      expect(ids(r, "first-viewport:regression:")).toHaveLength(1);
    });
  });

  describe("false-positive fixtures", () => {
    it("(1) both sides server-render the header -> pass", () => {
      const r = run(probe([section(), hero()]), probe([section(), hero()]));
      expect(r.status).toBe("pass");
      expect(r.issues).toEqual([]);
      expect(r).toMatchObject({ compared: 1, passed: 1 });
    });

    it("(2) a below-the-fold section deferred on cand only -> no finding", () => {
      const below = deferred({ name: "Shelf", keys: ["s/Shelf.tsx"], landmark: null, share: 0 });
      const prodBelow = section({ name: "Shelf", keys: ["s/Shelf.tsx"], landmark: null, share: 0 });
      const r = run(probe([section(), hero(), prodBelow]), probe([section(), hero(), below]));
      expect(r.status).toBe("pass");
      expect(r.issues).toEqual([]);
    });

    it("(4) a tiny client-only section (cart badge, promo sliver) -> no finding", () => {
      const tiny = deferred({ name: "Badge", keys: ["s/Badge.tsx"], landmark: null, share: 0.02 });
      const r = run(probe([section(), tiny]), probe([section(), tiny]));
      expect(r.status).toBe("pass");
      expect(r.issues).toEqual([]);
    });

    it("the viewport-share tolerance is inclusive: exactly minViewportShare counts, a hair under does not", () => {
      const min = TOLERANCES.firstViewportSsr.minViewportShare.value;
      const mk = (share: number) =>
        run(probe([hero(), section({ share })]), probe([hero(), deferred({ share })]));
      expect(ids(mk(min), "first-viewport:regression:")).toHaveLength(1);
      expect(mk(min - 0.001).issues).toEqual([]);
    });

    it("a section the client only adds to (hydration adds links, carousel slides) is not deferred", () => {
      const grown = section({ final: content(430, 120, 6, 1), server: content(400, 99, 1, 1) });
      const r = run(probe([section()]), probe([grown]));
      expect(r.status).toBe("pass");
    });

    it("a section empty in the final render too is not judged (that is another check's question)", () => {
      const empty = section({ final: content(0), server: content(0) });
      const r = run(probe([empty, hero()]), probe([empty, hero()]));
      expect(r.status).toBe("pass");
    });

    it("(5b) prod defers and cand server-renders -> only an informational note", () => {
      const r = run(probe([deferred(), hero()]), probe([section(), hero()]));
      expect(r.status).toBe("pass");
      const n = ids(r, "first-viewport:prod-deferred:")[0];
      expect(n?.inconclusive).toBe(true);
      expect(n?.severity).toBe("low");
      expect(r).toMatchObject({ compared: 1, passed: 1, inconclusive: 0 });
    });

    it("(6) identity: pairs by the inner key across stacks whose wrappers differ, no 'missing section'", () => {
      // The probe drops a wrapper's own key when it wraps a keyed section, so the recorded keys
      // are the header's on both sides although the lazy wrappers are named differently.
      const prodHeader = section({ keys: ["site/sections/Header.tsx"], landmark: null });
      const candHeader = deferred({ keys: ["site/sections/Header.tsx"], landmark: null });
      const r = run(probe([prodHeader, hero()]), probe([candHeader, hero()]));
      expect(ids(r, "first-viewport:regression:")).toHaveLength(1);
      expect(r.issues.some((i) => i.summary.includes("no prod counterpart"))).toBe(false);
    });

    it("(6b) identity: different keys on the two stacks still pair on the landmark", () => {
      const prodHeader = section({ keys: ["site/sections/Header.tsx"] });
      const candHeader = section({ keys: ["layout/Header/Header.tsx"], name: "Header" });
      const r = run(probe([prodHeader, hero()]), probe([candHeader, hero()]));
      expect(r.status).toBe("pass");
    });
  });

  describe("localhost dev candidate", () => {
    const dev = "http://localhost:3000/";

    it("every judged section deferred (page rendered client-side as a whole) -> inconclusive with the caveat", () => {
      const r = run(probe([section(), hero()]), probe([deferred(), deferredHero()]), {
        candUrl: dev,
      });
      const reg = ids(r, "first-viewport:regression:");
      expect(reg).toHaveLength(2);
      expect(reg.every((i) => i.inconclusive)).toBe(true);
      expect(reg[0]?.details).toContain("local dev server");
      expect(r.status).toBe("pass");
      expect(r).toMatchObject({ compared: 0, inconclusive: 1 });
    });

    it("a selective deferral on localhost (the hero is server-rendered) stays a live finding", () => {
      const r = run(probe([section(), hero()]), probe([deferred(), hero()]), { candUrl: dev });
      const i = ids(r, "first-viewport:regression:")[0];
      expect(i?.inconclusive).toBeUndefined();
      expect(i?.severity).toBe("high");
      expect(r.status).toBe("fail");
    });
  });

  describe("cannot judge", () => {
    it("no probe on a side -> inconclusive for the pair, and zero judged pairs is skipped, never pass", () => {
      for (const [prod, cand] of [
        [undefined, probe([section()])],
        [probe([section()]), undefined],
        [undefined, undefined],
      ] as const) {
        const r = run(prod, cand);
        expect(r.status).toBe("skipped");
        expect(r.summary).toContain("nothing compared");
        expect(r.issues[0]).toMatchObject({ inconclusive: true });
        expect(r).toMatchObject({ compared: 0, passed: 0, inconclusive: 1 });
      }
    });

    it("no server HTML recorded (serverChars 0) -> inconclusive", () => {
      const r = run(probe([section()]), probe([deferred()], { serverChars: 0 }));
      expect(r.status).toBe("skipped");
    });

    it("cand has no judgeable first-viewport section -> inconclusive, not pass", () => {
      const r = run(probe([section()]), probe([section({ share: 0.01 })]));
      expect(r.status).toBe("skipped");
      expect(r.issues[0]?.summary).toContain("no judgeable section");
    });

    it("no page pairs at all -> skipped", () => {
      const r = firstViewportSsr(makeContext());
      expect(r.status).toBe("skipped");
      expect(r.summary).toContain("no prod x cand page pairs");
    });

    it("a page that never answered (status 0) is withheld by the registered guard", async () => {
      const { prod, cand } = makePairedPages({
        prodOver: { firstViewport: probe([section()]) },
        candOver: { status: 0 },
      });
      const r = await ALL_CHECKS_BY_NAME["first-viewport-ssr"]?.(
        makeContext({ prodPages: [prod], candPages: [cand] }),
      );
      expect(r?.status).not.toBe("pass");
      expect(r?.issues[0]).toMatchObject({ inconclusive: true });
    });
  });

  describe("scoring and grouping", () => {
    const both = () => run(probe([deferred(), hero()]), probe([deferred(), hero()]));

    it("the shared-flaw finding never caps the score and is not critical", () => {
      const r = both();
      expect(r.issues.every((i) => i.severity !== "critical")).toBe(true);
      expect(capTriggers([r], r.issues)).toEqual([]);
      // a medium weighs 3 per page: 1 page -> 100 * e^(-3/35)
      expect(computeScore(r.issues, { pagesAnalyzed: 1 }).score).toBe(92);
    });

    it("the same section on two viewports and two pages is ONE issue group", () => {
      const mk = (url: string, viewport: Viewport) =>
        run(probe([deferred(), hero()]), probe([deferred(), hero()]), { url, viewport });
      const issues = [
        ...mk("https://example.com/", "mobile").issues,
        ...mk("https://example.com/", "desktop").issues,
        ...mk("https://example.com/c/shoes", "mobile").issues,
      ];
      const groups = groupIssues(issues);
      expect(groups).toHaveLength(1);
      expect(groups[0]?.count).toBe(3);
      expect(groups[0]?.pages).toHaveLength(3);
    });

    it("two deferred sections on a page are two findings with distinct ids", () => {
      const r = run(probe([deferred(), deferredHero()]), probe([deferred(), deferredHero()]));
      expect(new Set(r.issues.map((i) => i.id)).size).toBe(2);
    });
  });
});
