import { describe, expect, it } from "vitest";
import { clickBlockerParity } from "../../src/checks/click-blocker-parity.ts";
import { ALL_CHECKS_BY_NAME } from "../../src/checks/index.ts";
import { makeContext } from "../helpers/make-context.ts";
import { contentPoint, makeClickProbe, overlayPoint } from "../helpers/make-click-probe.ts";
import { makePairedPages } from "../helpers/make-page-capture.ts";
import type { ClickProbe } from "../../src/types/schema.ts";

function run(prod: ClickProbe | undefined, cand: ClickProbe | undefined) {
  const { prod: p, cand: c } = makePairedPages({
    prodOver: { clickProbe: prod },
    candOver: { clickProbe: cand },
  });
  return clickBlockerParity(makeContext({ prodPages: [p], candPages: [c] }));
}

const clean = () => makeClickProbe(0, contentPoint);
const blockedBy = (n: number, o: Parameters<typeof overlayPoint>[0] = {}) =>
  makeClickProbe(n, () => overlayPoint(o));

describe("click-blocker-parity", () => {
  describe("true positives", () => {
    it("transparent full-viewport fixed div on cand only -> high, names the overlay and what is beneath", () => {
      const r = run(clean(), blockedBy(25, { selector: "div#cookie-layer" }));
      expect(r.status).toBe("fail");
      const i = r.issues.find((x) => x.id.startsWith("click-blocker:invisible:"));
      expect(i?.severity).toBe("high");
      expect(i?.summary).toContain("div#cookie-layer");
      expect(i?.summary).toContain("100%");
      expect(i?.details).toContain('a[href] "Shoes"');
      expect(r).toMatchObject({ compared: 1, passed: 0, inconclusive: 0, unit: "page-pair" });
    });

    it("empty dialog[open] on cand only -> high", () => {
      const r = run(clean(), blockedBy(25, { selector: "dialog", kind: "dialog" }));
      expect(r.status).toBe("fail");
      expect(r.issues[0]?.summary).toContain("dialog");
    });

    it("a full-viewport visible backdrop on cand only -> high and fail", () => {
      const r = run(clean(), blockedBy(25, { paints: true, selector: "div.drawer-scrim" }));
      expect(r.status).toBe("fail");
      const i = r.issues[0];
      expect(i?.id.startsWith("click-blocker:overlay-cand-only:")).toBe(true);
      expect(i?.severity).toBe("high");
      expect(i?.details).not.toContain("can act on it");
    });

    it("a visible layer blocking 6 of 25 points on cand only -> medium and warn", () => {
      const r = run(clean(), blockedBy(6, { paints: true }));
      expect(r.status).toBe("warn");
      expect(r.issues[0]?.severity).toBe("medium");
    });

    it("visible-overlay boundary: 12 of 25 stays medium, 13 of 25 (a majority) is high", () => {
      // 0.5 * 25 = 12.5, so the share first reaches the tolerance at 13 points.
      expect(run(clean(), blockedBy(12, { paints: true })).issues[0]?.severity).toBe("medium");
      expect(run(clean(), blockedBy(13, { paints: true })).issues[0]?.severity).toBe("high");
    });

    it("the visible-high share is exactly the tolerance (>=): 50% of a 2-point grid is high", () => {
      const two = (k: number): ClickProbe => ({
        ...clean(),
        points: [0, 1].map((i) => (i < k ? overlayPoint({ paints: true }) : contentPoint())),
      });
      const cleanTwo: ClickProbe = { ...clean(), points: [contentPoint(), contentPoint()] };
      // 1 of 2 = 0.5 >= visibleBlockHighShare
      expect(run(cleanTwo, two(1)).issues[0]?.severity).toBe("high");
    });

    it("blocks at least the tolerance share: 5 of 25 files, 4 of 25 does not", () => {
      expect(run(clean(), blockedBy(5)).status).toBe("fail");
      expect(run(clean(), blockedBy(4)).status).toBe("pass");
    });
  });

  describe("false-positive fixtures", () => {
    it("(a) the same blocking modal on both sides -> pass", () => {
      const r = run(blockedBy(25, { paints: true }), blockedBy(25, { paints: true }));
      expect(r.issues).toEqual([]);
      expect(r).toMatchObject({ status: "pass", compared: 1, passed: 1 });
    });

    it("(a') the same INVISIBLE layer on both sides is a port faithful to prod -> pass", () => {
      expect(run(blockedBy(25), blockedBy(25)).status).toBe("pass");
    });

    it("(b) a small non-modal consent bar on both sides -> pass", () => {
      const bar = () => makeClickProbe(5, () => overlayPoint({ coverage: 0.1, paints: true }));
      expect(run(bar(), bar()).status).toBe("pass");
    });

    it("(c) sticky header / chat button / back-to-top on cand only (small, visible) -> not a blocker", () => {
      for (const coverage of [0.08, 0.01, 0.004]) {
        const cand = makeClickProbe(25, () => overlayPoint({ coverage, paints: true }));
        const r = run(clean(), cand);
        expect(r.issues, `coverage ${coverage}`).toEqual([]);
        expect(r.status).toBe("pass");
      }
      // Below the coverage line even when the small thing paints nothing (an invisible tap area).
      expect(run(clean(), makeClickProbe(25, () => overlayPoint({ coverage: 0.2 }))).status).toBe(
        "pass",
      );
    });

    it("(d) a fixed full-viewport element with pointer-events none -> not a blocker", () => {
      const cand = makeClickProbe(25, () => overlayPoint({ pointerEvents: "none" }));
      expect(run(clean(), cand).status).toBe("pass");
    });

    it("a full-viewport wrapper with nothing beneath it (fixed app shell) -> not a blocker", () => {
      const cand = makeClickProbe(25, () => ({ ...overlayPoint(), under: null }));
      expect(run(clean(), cand).status).toBe("pass");
    });

    it("(e) prod has the overlay, cand does not -> informational, never a failure, pair still compared", () => {
      const r = run(blockedBy(25, { paints: true }), clean());
      expect(r.status).toBe("pass");
      const i = r.issues[0];
      expect(i?.id.startsWith("click-blocker:prod-only:")).toBe(true);
      expect(i?.inconclusive).toBe(true);
      expect(r).toMatchObject({ compared: 1, passed: 1, inconclusive: 0 });
    });

    it("a difference under the tolerance share -> no finding", () => {
      expect(run(blockedBy(10), blockedBy(12)).status).toBe("pass");
    });

    it("only the points prod does NOT block count: overlapping blocked points cancel out", () => {
      // cand blocks 25, prod blocks 21 of the same grid: 4 new points < 5.
      expect(run(blockedBy(21), blockedBy(25)).status).toBe("pass");
      expect(run(blockedBy(20), blockedBy(25)).status).toBe("fail");
    });
  });

  describe("one side unjudgeable -> inconclusive, never a guess", () => {
    // Floor: it.each over an empty list would generate zero tests and read as green.
    const cases: [string, ClickProbe | undefined, ClickProbe | undefined][] = [
      ["no probe on cand (older recording)", clean(), undefined],
      ["no probe on prod (--golden from before the field)", undefined, clean()],
      ["no probe on either side", undefined, undefined],
      ["an empty grid", { ...clean(), points: [] }, clean()],
      ["grids of different size", { ...clean(), points: clean().points.slice(0, 9) }, clean()],
    ];
    expect(cases.length).toBe(5);
    for (const [name, prod, cand] of cases) {
      it(name, () => {
        const r = run(prod, cand);
        expect(r.status).toBe("skipped");
        expect(r).toMatchObject({ compared: 0, passed: 0, inconclusive: 1 });
        expect(r.issues).toHaveLength(1);
        expect(r.issues[0]?.inconclusive).toBe(true);
        expect(r.summary).toContain("nothing compared");
      });
    }

    it("an unprobed cand next to a blocked one still reports the blocked pair", () => {
      const a = makePairedPages({
        url: "https://example.com/a",
        prodOver: { clickProbe: clean() },
        candOver: { clickProbe: blockedBy(25) },
      });
      const b = makePairedPages({ url: "https://example.com/b", prodOver: { clickProbe: clean() } });
      const r = clickBlockerParity(
        makeContext({ prodPages: [a.prod, b.prod], candPages: [a.cand, b.cand] }),
      );
      expect(r.status).toBe("fail");
      expect(r).toMatchObject({ compared: 1, passed: 0, inconclusive: 1 });
    });
  });

  describe("an empty result is never a pass", () => {
    it("no page pairs at all -> skipped, nothing compared", () => {
      const r = clickBlockerParity(makeContext());
      expect(r.status).toBe("skipped");
      expect(r.summary).toContain("nothing compared");
      expect(r).toMatchObject({ compared: 0, passed: 0 });
    });

    it("single-site run (prod only) -> skipped", () => {
      const { prod } = makePairedPages({ prodOver: { clickProbe: clean() } });
      expect(clickBlockerParity(makeContext({ prodPages: [prod] })).status).toBe("skipped");
    });

    it("a clean judged pair is a pass with a count the verdict depends on", () => {
      const r = run(clean(), clean());
      expect(r.status).toBe("pass");
      expect(r.compared).toBe(1);
    });
  });

  describe("registry", () => {
    it("is registered under its own name and a not-captured pair is withheld", async () => {
      const fn = ALL_CHECKS_BY_NAME["click-blocker-parity"];
      expect(fn).toBeDefined();
      const { prod, cand } = makePairedPages({
        prodOver: { clickProbe: clean() },
        candOver: { status: 0 },
      });
      const r = await fn?.(makeContext({ prodPages: [prod], candPages: [cand] }));
      expect(r?.name).toBe("click-blocker-parity");
      expect(r?.compared).toBe(0);
      expect(r?.inconclusive).toBe(1);
      expect(r?.status).not.toBe("pass");
    });
  });
});
