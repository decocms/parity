import { describe, expect, it } from "vitest";
import {
  DEFAULT_PROBE_OPTIONS as O,
  judgeClick,
  judgeConsole,
  judgeElement,
  judgeRequests,
  judgeSections,
  judgeSet,
  orderDiff,
  pairSections,
} from "../../src/diff/probe.ts";
import { blockedShare } from "../../src/engine/probe-read.ts";
import type { ElementRead, SectionRead } from "../../src/engine/probe-read.ts";
import { contentPoint, makeClickProbe, overlayPoint } from "../helpers/make-click-probe.ts";

const sec = (name: string, top: number, height: number, placeholder = false): SectionRead => ({ name, top, height, placeholder, links: 1, images: 0 });
const inv = (items: string[], scopeMatches = 1) => ({ items, scopeMatches });

describe("sections", () => {
  it("pairs by name and occurrence, with the per-section delta", () => {
    const p = pairSections([sec("Shelf", 0, 100), sec("Shelf", 100, 200), sec("Only", 300, 50)], [sec("Shelf", 0, 100), sec("Shelf", 100, 230)]);
    expect(p.map((x) => x.delta)).toEqual([0, 30, null]);
    expect(p[2]?.cand).toBeNull();
  });
  it("matches within tolerance, differs beyond it, and zero sections is inconclusive", () => {
    const a = { pageHeight: 300, sections: [sec("A", 0, 100), sec("B", 100, 200)] };
    expect(judgeSections(a, { pageHeight: 304, sections: [sec("A", 0, 104), sec("B", 104, 200)] }, O).verdict).toBe("match");
    expect(judgeSections(a, { pageHeight: 330, sections: [sec("A", 0, 130), sec("B", 130, 200)] }, O).verdict).toBe("differs");
    expect(judgeSections({ pageHeight: 10, sections: [] }, { pageHeight: 10, sections: [] }, O).verdict).toBe("inconclusive");
  });
  it("a placeholder on one side differs even at equal height", () => {
    const r = judgeSections({ pageHeight: 100, sections: [sec("A", 0, 100)] }, { pageHeight: 100, sections: [sec("A", 0, 100, true)] }, O);
    expect(r.verdict).toBe("differs");
  });
});

describe("sets", () => {
  it("zero items on both sides is not a match", () => {
    expect(judgeSet(inv([]), inv([]), O).verdict).toBe("inconclusive");
  });
  it("a scope that matched nothing is inconclusive", () => {
    expect(judgeSet(inv([], 0), inv(["/a"]), O, { within: ".x" }).verdict).toBe("inconclusive");
  });
  it("an empty diff over a page that appends on scroll is inconclusive; a diff keeps a caveat", () => {
    expect(judgeSet(inv(["/a"]), inv(["/a"]), O, { unbounded: true }).verdict).toBe("inconclusive");
    const d = judgeSet(inv(["/a"]), inv(["/b"]), O, { unbounded: true });
    expect(d.verdict).toBe("differs");
    expect(d.caveat).toBeTruthy();
  });
  it("one side only reads and says nothing was compared", () => {
    const r = judgeSet(undefined, inv(["/a"]), O);
    expect(r).toMatchObject({ verdict: "read", compared: false });
  });
  it("a match states what it read", () => {
    expect(judgeSet(inv(["/a", "/b"]), inv(["/b", "/a"]), O)).toMatchObject({ verdict: "match", read: { prod: 2, cand: 2 } });
  });
});

describe("console and requests", () => {
  const e = (text: string, type: "error" | "warning" = "error") => ({ type, text });
  it("filters by text and names what is new on cand", () => {
    const r = judgeConsole([e("Hydration failed: x")], [e("Hydration failed: x"), e("script tag in component", "warning"), e("unrelated")], O, "script tag|hydrat");
    expect(r.newOnCand.map((x) => x.text)).toEqual(["script tag in component"]);
    expect(r.verdict).toBe("differs");
    expect(r.cand?.entriesRead).toBe(3);
    expect(r.cand?.matched).toBe(2);
  });
  it("same messages on both sides match", () => {
    expect(judgeConsole([e("boom 12345")], [e("boom 67890")], O).verdict).toBe("match");
  });
  const n = (url: string, status = 200) => ({ url, method: "GET", status, resourceType: "fetch", fromCache: false, bytes: null, durationMs: null, cacheControl: null, serverTiming: null, decoSection: null });
  it("requests: match by pattern; none matching anywhere is inconclusive", () => {
    expect(judgeRequests([n("https://a.test/api/x?i=1")], [n("https://b.test/api/x?i=2")], O, "/api/").verdict).toBe("differs"); // hosts differ
    expect(judgeRequests([n("https://a.test/other")], [n("https://a.test/other")], O, "/api/").verdict).toBe("inconclusive");
  });
});

describe("element", () => {
  const el = (over: Partial<ElementRead> = {}): ElementRead => ({ tag: "div", rect: { x: 0, y: 100, w: 200, h: 50 }, visible: true, styles: { color: "red" }, text: "hi", links: [], ancestors: [], ...over });
  it("not found on a side is exit-2 material unless --allow-missing", () => {
    const hit = { found: 1, first: el() };
    const none = { found: 0, first: null };
    expect(judgeElement(hit, none, O, "x").verdict).toBe("inconclusive");
    expect(judgeElement(hit, none, { ...O, allowMissing: true }, "x").verdict).toBe("differs");
    expect(judgeElement(none, none, O, "x").verdict).toBe("inconclusive");
  });
  it("reports rect delta and style differences", () => {
    const r = judgeElement({ found: 1, first: el() }, { found: 1, first: el({ rect: { x: 0, y: 130, w: 200, h: 50 }, styles: { color: "blue" } }) }, O, "x");
    expect(r.verdict).toBe("differs");
    expect(r.delta?.y).toBe(30);
    expect(r.styleDiff).toEqual({ color: ["red", "blue"] });
  });
});

describe("click", () => {
  const click = (over = {}) => ({ point: { x: 1, y: 1 }, hit: "button", obscured: false, offscreen: false, urlBefore: "/", urlAfter: "/", navigated: false, dialogsBefore: 0, dialogsAfter: 0, overlayShare: 0, newErrors: [], ...over });
  it("an obscured target on one side is a difference; alone it is a finding", () => {
    expect(judgeClick(click(), click({ obscured: true, hit: "div.overlay" }), true).verdict).toBe("differs");
    expect(judgeClick(null, click({ obscured: true }), false).verdict).toBe("finding");
    expect(judgeClick(null, click(), false).verdict).toBe("read");
    expect(judgeClick(click(), null, true).verdict).toBe("inconclusive");
  });
  it("the overlay share reuses the click-blocker rule", () => {
    expect(blockedShare(undefined)).toBeNull();
    expect(blockedShare(makeClickProbe(0, () => contentPoint()))).toBe(0);
    expect(blockedShare(makeClickProbe(5, () => overlayPoint({ paints: true })))).toBeGreaterThan(0);
  });
});

describe("--ordered", () => {
  const ordered = { ordered: true };
  it("same products in a different order: the multiset matches, the order differs", () => {
    const prod = inv(["/a", "/b", "/c"]);
    const cand = inv(["/a", "/c", "/b"]);
    expect(judgeSet(prod, cand, O).verdict).toBe("match");
    const r = judgeSet(prod, cand, O, ordered);
    expect(r.verdict).toBe("differs");
    expect(r.order).toEqual({ firstDivergence: 1, prod: ["/b", "/c"], cand: ["/c", "/b"], totals: { prod: 3, cand: 3 } });
  });
  it("false positive: the same order has no divergence and stays a match", () => {
    const r = judgeSet(inv(["/a", "/b"]), inv(["/a", "/b"]), O, ordered);
    expect(r.verdict).toBe("match");
    expect(r.order).toBeUndefined();
    expect(orderDiff(["/a"], ["/a"], 5)).toBeNull();
  });
  it("a prefix with extra trailing items diverges at the end of the shorter one", () => {
    expect(orderDiff(["/a", "/b"], ["/a", "/b", "/c", "/d"], 5)).toEqual({
      firstDivergence: 2,
      prod: [],
      cand: ["/c", "/d"],
      totals: { prod: 2, cand: 4 },
    });
  });
  it("caps both sequences at the limit but reports the true totals", () => {
    const long = Array.from({ length: 50 }, (_, i) => `/p${i}`);
    const r = orderDiff(long, ["/x", ...long.slice(1)], 3);
    expect(r?.prod).toHaveLength(3);
    expect(r?.totals).toEqual({ prod: 50, cand: 50 });
  });
  it("without --ordered a reorder is still invisible (the documented default)", () => {
    expect(judgeSet(inv(["/a", "/b"]), inv(["/b", "/a"]), O).order).toBeUndefined();
  });
});
