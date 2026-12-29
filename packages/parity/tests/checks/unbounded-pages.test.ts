import { describe, expect, it } from "vitest";
import { htmlStructuralDiff } from "../../src/checks/html-structural.ts";
import { imageLoadingHealth } from "../../src/checks/image-health.ts";
import { appendsOnScroll, pairIsUnbounded } from "../../src/checks/lib/unbounded.ts";
import { networkSummaryDelta } from "../../src/checks/network-summary.ts";
import type { NetworkEntry, PageCapture } from "../../src/types/schema.ts";
import { makeContext } from "../helpers/make-context.ts";
import { makePageCapture } from "../helpers/make-page-capture.ts";

/**
 * A storefront listing appends batches as it is scrolled; the capture stops it at a cap, but the
 * DOM, the request log and the srcset tally still carry however many batches landed. These pin,
 * per check, what an unbounded pair is allowed to say: counts that measure batches are
 * inconclusive, absolute facts and bounded pages are untouched.
 */
const grew = (stoppedBy: "end" | "cap" | "budget" = "cap"): PageCapture["scrollGrowth"] => ({
  grew: true,
  initialHeight: 900,
  finalHeight: 9000,
  steps: 20,
  growthEvents: 3,
  stoppedBy,
});
const calm: PageCapture["scrollGrowth"] = { ...(grew("end") as object), grew: false } as never;

const cards = (n: number) =>
  Array.from(
    { length: n },
    (_, i) =>
      `<a href="/p${i}"><img src="/i${i}.jpg" alt="p" srcset="/i${i}.jpg 1x, /i${i}b.jpg 2x"/><button>buy</button></a>`,
  ).join("");
const doc = (n: number) =>
  `<!doctype html><html><head><title>T</title></head><body><h1>x</h1>${cards(n)}</body></html>`;

function ctx(prod: Partial<PageCapture>, cand: Partial<PageCapture>) {
  return makeContext({
    prodPages: [makePageCapture({ url: "https://x.com/c", side: "prod", html: doc(40), ...prod })],
    candPages: [makePageCapture({ url: "https://x.com/c", side: "cand", html: doc(24), ...cand })],
  });
}
const pair = (p?: PageCapture["scrollGrowth"], c?: PageCapture["scrollGrowth"]) => ({
  prod: makePageCapture({ scrollGrowth: p }),
  cand: makePageCapture({ scrollGrowth: c }),
});

describe("lib/unbounded", () => {
  it("absence is not growth: older recordings and unscrolled pages are bounded", () => {
    expect(appendsOnScroll(makePageCapture())).toBe(false);
    expect(pairIsUnbounded(pair(undefined, undefined))).toBe(false);
    expect(pairIsUnbounded(pair(calm, calm))).toBe(false);
  });
  it("either side appending makes the pair unbounded", () => {
    expect(pairIsUnbounded(pair(undefined, grew()))).toBe(true);
    expect(pairIsUnbounded(pair(grew("end"), calm))).toBe(true);
  });
});

describe.each([
  ["both stopped at the cap", grew("cap"), grew("cap")],
  ["stopped differently", grew("cap"), grew("end")],
  ["only one side appends", undefined, grew("budget")],
])("html-structural-diff, unbounded pair (%s)", (_n, p, c) => {
  it("element counts are an inconclusive note, never a high finding", () => {
    const r = htmlStructuralDiff(ctx({ scrollGrowth: p }, { scrollGrowth: c }));
    expect(r.issues.some((i) => i.severity === "high")).toBe(false);
    const note = r.issues.find((i) => i.id.startsWith("html-structural:counts-unbounded:"));
    expect(note?.inconclusive).toBe(true);
    expect(note?.summary).toMatch(/links: 40→24/);
    expect(note?.summary).toMatch(/appends content as it is scrolled|acrescenta conteúdo ao rolar/);
    expect(r.status).toBe("warn");
    // not a pass: the pair is counted as unjudged
    expect([r.compared, r.passed, r.inconclusive]).toEqual([0, 0, 1]);
  });
});

describe("html-structural-diff false positives and what still applies", () => {
  it("bounded pages (no record, or grew:false) keep the high count finding", () => {
    for (const s of [undefined, calm]) {
      const r = htmlStructuralDiff(ctx({ scrollGrowth: s }, { scrollGrowth: s }));
      expect(r.issues.some((i) => i.severity === "high" && !i.inconclusive)).toBe(true);
    }
  });
  it("an unbounded pair with matching counts says nothing and passes", () => {
    const r = htmlStructuralDiff(
      ctx({ scrollGrowth: grew(), html: doc(30) }, { scrollGrowth: grew(), html: doc(30) }),
    );
    expect(r.issues).toEqual([]);
    expect(r.status).toBe("pass");
  });
  it("a deco section missing in cand stays live on an unbounded page", () => {
    const sec = '<section data-section="sections/Shelf.tsx"></section>';
    const r = htmlStructuralDiff(
      ctx(
        { scrollGrowth: grew(), html: doc(40).replace("<h1>", `${sec}<h1>`) },
        { scrollGrowth: grew() },
      ),
    );
    expect(r.issues.some((i) => i.id.startsWith("html-structural:deco-missing:"))).toBe(true);
  });
});

describe("image-loading-health, unbounded pair", () => {
  it.each([
    ["both capped", grew("cap"), grew("cap")],
    ["stopped differently", grew("cap"), grew("end")],
  ])("srcset loss prod=40 cand=24 is inconclusive (%s)", (_n, p, c) => {
    const r = imageLoadingHealth(ctx({ scrollGrowth: p }, { scrollGrowth: c }));
    expect(r.issues.some((i) => i.id.startsWith("images:srcset:"))).toBe(false);
    const note = r.issues.find((i) => i.id.startsWith("images:unbounded:"));
    expect(note?.inconclusive).toBe(true);
    expect([r.compared, r.passed, r.inconclusive]).toEqual([0, 0, 1]);
  });
  it("false positive: a bounded pair keeps the srcset finding", () => {
    const r = imageLoadingHealth(ctx({}, {}));
    expect(r.issues.some((i) => i.id.startsWith("images:srcset:"))).toBe(true);
  });
  it("failed image requests are absolute and stay a finding on an unbounded page", () => {
    const bad: NetworkEntry = {
      url: "https://x.com/i1.jpg",
      method: "GET",
      status: 404,
      resourceType: "image",
      fromCache: false,
      bytes: 0,
      durationMs: 1,
      cacheControl: null,
      serverTiming: null,
      decoSection: null,
    };
    const r = imageLoadingHealth(
      ctx(
        { scrollGrowth: grew(), html: doc(24) },
        { scrollGrowth: grew(), html: doc(24), network: [bad] },
      ),
    );
    expect(r.issues.map((i) => i.id)).toEqual([
      "images:failed:/c::mobile".replace("/c::mobile", r.issues[0]?.page ?? ""),
    ]);
  });
});

describe("network-summary-delta, unbounded pair", () => {
  const req = (n: number): NetworkEntry[] =>
    Array.from({ length: n }, (_, i) => ({
      url: `https://x.com/api/p${i}.json`,
      method: "GET",
      status: 200,
      resourceType: "fetch",
      fromCache: false,
      bytes: 1000,
      durationMs: 5,
      cacheControl: null,
      serverTiming: null,
      decoSection: null,
    }));
  it.each([
    ["both capped", grew("cap"), grew("cap")],
    ["stopped differently", grew("cap"), grew("end")],
  ])("a request-volume delta is inconclusive (%s)", (_n, p, c) => {
    const r = networkSummaryDelta(
      ctx({ scrollGrowth: p, network: req(100) }, { scrollGrowth: c, network: req(40) }),
    );
    const v = r.issues.find((i) => i.id.startsWith("network:volume:"));
    expect(v?.inconclusive).toBe(true);
    expect(v?.severity).toBe("low");
    expect(v?.details).toMatch(/appends content as it is scrolled/);
    expect([r.compared, r.passed, r.inconclusive]).toEqual([0, 0, 1]);
  });
  it("false positive: the same delta on a bounded pair is still a (medium) finding", () => {
    // An increase: a candidate making fewer requests is a note on any pair (network-summary.ts).
    const r = networkSummaryDelta(ctx({ network: req(40) }, { network: req(100) }));
    const v = r.issues.find((i) => i.id.startsWith("network:volume:"));
    expect(v?.inconclusive).toBeUndefined();
    expect(v?.severity).toBe("medium");
  });
});
