import { describe, expect, it } from "vitest";
import { fixedStyleParity } from "../../src/checks/fixed-style-parity.ts";
import { ALL_CHECKS_BY_NAME } from "../../src/checks/index.ts";
import { MODULES, moduleOfCheck } from "../../src/checks/modules.ts";
import type { FixedElement, FixedElementsProbe, PageCapture } from "../../src/types/schema.ts";
import { makeContext } from "../helpers/make-context.ts";
import { makeFixedElement as el, makeFixedProbe as probe } from "../helpers/make-fixed-element.ts";
import { makePairedPages } from "../helpers/make-page-capture.ts";

function run(prod: FixedElementsProbe | undefined, cand: FixedElementsProbe | undefined) {
  const { prod: p, cand: c } = makePairedPages({
    prodOver: { fixedElements: prod },
    candOver: { fixedElements: cand },
  });
  return fixedStyleParity(makeContext({ prodPages: [p], candPages: [c] }));
}

describe("fixed-style-parity", () => {
  it("is registered and belongs to exactly the visual module", () => {
    expect(ALL_CHECKS_BY_NAME["fixed-style-parity"]).toBeTypeOf("function");
    expect(moduleOfCheck("fixed-style-parity")).toBe("visual");
    expect(MODULES.visual.checks).toContain("fixed-style-parity");
  });

  describe("true positives", () => {
    // The motivating pair: invisible at load on both sides, so no pixel check can see it.
    const prod = el({
      opacity: 0,
      backgroundColor: "rgba(255, 255, 255, 0.08)",
      backdropFilter: "blur(6px)",
    });
    const cand = el({ opacity: 0, backgroundColor: "rgb(255, 255, 255)", backdropFilter: "none" });

    it("translucent + blur on prod vs opaque + none on cand -> one medium finding naming both values", () => {
      const r = run(probe(prod), probe(cand));
      expect(r.status).toBe("warn");
      expect(r.issues).toHaveLength(1);
      const i = r.issues[0];
      expect(i?.severity).toBe("medium");
      expect(i?.summary).toContain('header "Acme Store"');
      expect(i?.summary).toContain("backdrop-filter: prod blur(6px) -> cand none");
      expect(i?.summary).toContain("rgba(255, 255, 255, 0.08)");
      expect(i?.details).toContain("rgb(255, 255, 255)");
      expect(r).toMatchObject({ compared: 1, passed: 0, inconclusive: 0, unit: "page-pair" });
    });

    it("backdrop-filter alone (same colours) is medium", () => {
      const r = run(probe(el({ backdropFilter: "blur(6px)" })), probe(el()));
      expect(r.issues[0]?.severity).toBe("medium");
    });

    it("alpha alone (0.08 vs 1, same blur) is medium", () => {
      const r = run(
        probe(el({ backgroundColor: "rgba(255,255,255,0.08)", backdropFilter: "blur(6px)" })),
        probe(el({ backdropFilter: "blur(6px)" })),
      );
      expect(r.issues[0]?.severity).toBe("medium");
    });

    it("blur radius 4px vs 8px, nothing else -> low", () => {
      const r = run(
        probe(el({ backdropFilter: "blur(4px)" })),
        probe(el({ backdropFilter: "blur(8px)" })),
      );
      expect(r.issues[0]?.severity).toBe("low");
      expect(r.issues[0]?.summary).toContain("blur: prod 4px -> cand 8px");
    });

    it("a different bottom border colour -> low", () => {
      const b = { borderBottomWidth: 1 };
      const r = run(
        probe(el({ ...b, borderBottomColor: "rgb(0, 0, 0)" })),
        probe(el({ ...b, borderBottomColor: "rgb(200, 200, 200)" })),
      );
      expect(r.issues[0]?.severity).toBe("low");
    });

    it("two different opaque colours (white vs black) -> medium; a mild shade -> low", () => {
      expect(
        run(probe(el()), probe(el({ backgroundColor: "rgb(0, 0, 0)" }))).issues[0]?.severity,
      ).toBe("medium");
      expect(
        run(probe(el()), probe(el({ backgroundColor: "rgb(215, 215, 215)" }))).issues[0]?.severity,
      ).toBe("low");
    });

    it("several differing properties are ONE issue, at the worst severity", () => {
      const r = run(probe(el({ backdropFilter: "blur(6px)", hasBoxShadow: true })), probe(el()));
      expect(r.issues).toHaveLength(1);
      expect(r.issues[0]?.severity).toBe("medium");
      expect(r.issues[0]?.summary).toContain("(+1 smaller)");
    });
  });

  it("identical stacked backdrops with the same difference are ONE issue with a count", () => {
    const backdrop = (blur: string) =>
      el({
        rect: { x: 0, y: 0, width: 1200, height: 800 },
        opacity: 0,
        backgroundColor: "rgba(0, 0, 0, 0.5)",
        backdropFilter: blur,
        landmark: { tag: "div", role: "", label: "" },
      });
    const r = run(
      probe(backdrop("blur(4px)"), backdrop("blur(4px)"), backdrop("blur(4px)")),
      probe(backdrop("blur(8px)"), backdrop("blur(8px)"), backdrop("blur(8px)")),
    );
    expect(r.issues).toHaveLength(1);
    expect(r.issues[0]?.severity).toBe("low");
    expect(r.issues[0]?.summary).toContain("3x div");
  });

  describe("false-positive fixtures", () => {
    it("same box, different colour serialisations (rgb / oklch / oklab / color(srgb)) -> silent", () => {
      for (const cand of [
        "rgb(255 255 255 / 0.08)",
        "color(srgb 1 1 1 / 0.08)",
        "oklch(1 0 0 / 0.08)",
        "oklab(1 0 0 / 0.08)",
        "rgba(255, 255, 255, 0.08)",
      ]) {
        const r = run(
          probe(el({ backgroundColor: "rgba(255, 255, 255, 0.08)", backdropFilter: "blur(6px)" })),
          probe(el({ backgroundColor: cand, backdropFilter: "blur(6px)" })),
        );
        expect(r.issues, cand).toEqual([]);
        expect(r.status, cand).toBe("pass");
      }
    });

    it("a Tailwind v4 oklch grey equals the v3 rgb grey it was converted from", () => {
      // oklch(0.9702 0 0) is #f5f5f5 (rgb 245).
      const r = run(
        probe(el({ backgroundColor: "rgb(245, 245, 245)" })),
        probe(el({ backgroundColor: "oklch(0.9702 0 0)" })),
      );
      expect(r.issues).toEqual([]);
    });

    it("an unparseable colour is not judged (color-mix, display-p3)", () => {
      const r = run(
        probe(el({ backgroundColor: "color-mix(in oklab, white 8%, transparent)" })),
        probe(el({ backgroundColor: "rgb(0, 0, 0)" })),
      );
      expect(r.issues).toEqual([]);
      const r2 = run(
        probe(el({ backgroundColor: "color(display-p3 1 1 1)" })),
        probe(el({ backgroundColor: "rgb(0, 0, 0)" })),
      );
      expect(r2.issues).toEqual([]);
    });

    it("no class names are involved: identical boxes with unrelated landmarks' classes pair fine", () => {
      // The probe records no class or selector at all; pairing is by geometry + landmark.
      const r = run(probe(el()), probe(el({ rect: { x: 0, y: 2, width: 1198, height: 82 } })));
      expect(r.status).toBe("pass");
      expect(r.compared).toBe(1);
    });

    it("a consent banner on ONE side only is no style finding (the header still pairs and is clean)", () => {
      const banner = el({
        rect: { x: 0, y: 720, width: 1200, height: 80 },
        top: "auto",
        bottom: "0px",
        backgroundColor: "rgb(20, 20, 20)",
        landmark: { tag: "div", role: "dialog", label: "We use cookies" },
      });
      const r = run(probe(el(), banner), probe(el()));
      expect(r.issues).toEqual([]);
      expect(r.status).toBe("pass");
      expect(r.compared).toBe(1);
    });

    it("only a one-sided banner on a page -> inconclusive (nothing pairs), never pass", () => {
      const banner = el({
        rect: { x: 0, y: 720, width: 1200, height: 80 },
        landmark: { tag: "div", role: "dialog", label: "We use cookies" },
      });
      const r = run(probe(banner), probe());
      expect(r.status).toBe("skipped");
      expect(r.issues).toHaveLength(1);
      expect(r.issues[0]).toMatchObject({
        inconclusive: true,
        id: expect.stringContaining("no-pair"),
      });
      expect(r).toMatchObject({ compared: 0, inconclusive: 1 });
    });

    it("zero-sized fixed elements on both sides are ignored, whatever their styles", () => {
      const ghost = el({ rect: { x: 0, y: 0, width: 0, height: 0 }, backdropFilter: "blur(9px)" });
      const ghost2 = el({
        rect: { x: 0, y: 0, width: 1200, height: 0 },
        backgroundColor: "rgb(0,0,0)",
      });
      const r = run(probe(ghost), probe(ghost2));
      expect(r.issues).toEqual([]);
      expect(r.status).toBe("skipped");
      expect(r.summary).toContain("no fixed/sticky elements on either side");
    });

    it("different z-index only is silent (stacking is only meaningful against unrecorded siblings)", () => {
      const r = run(probe(el({ zIndex: "50" })), probe(el({ zIndex: "9999" })));
      expect(r.issues).toEqual([]);
      expect(r.status).toBe("pass");
    });

    it("two nearly transparent backgrounds with different channels paint nothing -> silent", () => {
      const r = run(
        probe(el({ backgroundColor: "rgba(0, 0, 0, 0)" })),
        probe(el({ backgroundColor: "rgba(255, 255, 255, 0)" })),
      );
      expect(r.issues).toEqual([]);
    });

    it("a sticky bar does not pair with a fixed one at the same rect", () => {
      const r = run(
        probe(el({ position: "sticky" })),
        probe(el({ position: "fixed", backdropFilter: "blur(6px)" })),
      );
      expect(r.status).toBe("skipped");
    });
  });

  describe("nothing to compare is never a pass", () => {
    it("no fixed/sticky elements on either side of the only page -> skipped, 'nothing compared'", () => {
      const r = run(probe(), probe());
      expect(r.status).toBe("skipped");
      expect(r.compared).toBe(0);
      expect(r.summary).toContain("nothing compared");
    });

    it("a side with no probe (older recording) -> inconclusive, skipped", () => {
      const r = run(undefined, probe(el()));
      expect(r.status).toBe("skipped");
      expect(r.issues[0]?.summary).toContain("no probe on prod");
      expect(r.inconclusive).toBe(1);
    });

    it("no page pairs at all -> skipped", () => {
      expect(fixedStyleParity(makeContext()).status).toBe("skipped");
    });
  });

  it("a clean pair counts N of N", () => {
    const r = run(probe(el()), probe(el()));
    expect(r).toMatchObject({ status: "pass", compared: 1, passed: 1, inconclusive: 0 });
  });

  describe("site-wide escalation", () => {
    const runPages = (n: number, defectOn: number, prod: FixedElement, cand: FixedElement) => {
      const pp: PageCapture[] = [];
      const cp: PageCapture[] = [];
      for (let i = 0; i < n; i++) {
        const same = i >= defectOn;
        const { prod: p, cand: c } = makePairedPages({
          url: `https://example.com/page-${i}`,
          prodOver: { fixedElements: probe(prod) },
          candOver: { fixedElements: probe(same ? prod : cand) },
        });
        pp.push(p);
        cp.push(c);
      }
      return fixedStyleParity(makeContext({ prodPages: pp, candPages: cp }));
    };
    const prodHeader = el({
      backgroundColor: "rgba(255, 255, 255, 0.08)",
      backdropFilter: "blur(6px)",
    });
    const candHeader = el({ backgroundColor: "rgb(255, 255, 255)", backdropFilter: "none" });

    it("the same medium defect on 4 of 4 pages is high, with one rootCause and a site-wide summary", () => {
      const r = runPages(4, 4, prodHeader, candHeader);
      expect(r.issues).toHaveLength(4);
      for (const i of r.issues) {
        expect(i.severity).toBe("high");
        expect(i.summary).toContain("site-wide: on 4 of 4 pages");
      }
      expect(new Set(r.issues.map((i) => i.rootCause)).size).toBe(1);
      expect(r.issues[0]?.rootCause).toMatch(/^fixed-style:/);
      expect(r.status).toBe("fail");
      expect(r.summary).toContain("site-wide");
    });

    it("the same defect on 1 of 4 pages stays medium", () => {
      const r = runPages(4, 1, prodHeader, candHeader);
      expect(r.issues).toHaveLength(1);
      expect(r.issues[0]?.severity).toBe("medium");
      expect(r.issues[0]?.rootCause).toBeUndefined();
      expect(r.summary).not.toContain("site-wide");
    });

    it("drawer backdrops blur 4px -> 8px (low) on every page stay low", () => {
      const backdrop = (blur: string) =>
        el({
          rect: { x: 0, y: 0, width: 1200, height: 800 },
          opacity: 0,
          backgroundColor: "rgba(0, 0, 0, 0.5)",
          backdropFilter: blur,
          landmark: { tag: "div", role: "", label: "" },
        });
      const r = runPages(4, 4, backdrop("blur(4px)"), backdrop("blur(8px)"));
      expect(r.issues).toHaveLength(4);
      for (const i of r.issues) {
        expect(i.severity).toBe("low");
        expect(i.rootCause).toBeUndefined();
      }
      expect(r.status).toBe("warn");
    });
  });
});
