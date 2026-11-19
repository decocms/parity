import { describe, expect, it } from "vitest";
import { candDecoMajor, detectDecoMajorFromPage } from "../../src/checks/lib/deco-major.ts";

describe("detectDecoMajorFromPage / candDecoMajor", () => {
  const v8 = '<head><meta name="deco:page" content="/p" data-deco-page=""></head>';
  it("recognises the v8 page marker and nothing else", () => {
    expect(detectDecoMajorFromPage(v8)).toBe(8);
    expect(
      detectDecoMajorFromPage('<section id="a" data-manifest-key="Hero"></section>'),
    ).toBeUndefined();
    expect(detectDecoMajorFromPage("")).toBeUndefined();
    expect(detectDecoMajorFromPage(undefined)).toBeUndefined();
  });
  it("rc.candMajor wins; otherwise any cand page with the marker", () => {
    expect(candDecoMajor({ candMajor: 7 }, [{ html: v8 }])).toBe(7);
    expect(candDecoMajor({}, [{ html: "<p/>" }, { html: v8 }])).toBe(8);
    expect(candDecoMajor({}, [{ html: "<p/>" }])).toBeUndefined();
  });
});
