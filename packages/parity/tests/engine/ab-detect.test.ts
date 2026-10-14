import { describe, expect, it } from "vitest";
import {
  type RawSession,
  type SessionRead,
  boxTreeSignature,
  extractSignals,
  groupVariants,
  isExperimentName,
  parseCookieFlags,
} from "../../src/engine/ab-detect.ts";
import type { BoxNode } from "../../src/engine/box-tree.ts";

const raw = (over: Partial<RawSession> = {}): RawSession => ({
  cookies: [],
  storage: [],
  headers: {},
  attrs: [],
  globals: [],
  ...over,
});

describe("isExperimentName", () => {
  it.each([
    "_abtest",
    "vtexAbTest",
    "ab_bucket",
    "split-test",
    "optimizely_data",
    "experiment_id",
    "x-variant",
  ])("flags %s", (n) => expect(isExperimentName(n)).toBe(true));
  // False positives: `ab` inside an ordinary word.
  it.each([
    "tab",
    "label",
    "cabinet",
    "_ga",
    "VtexIdclientAutCookie",
    "checkout.vtex.com",
    "table-state",
  ])("ignores %s", (n) => expect(isExperimentName(n)).toBe(false));
});

describe("extractSignals", () => {
  it("keeps experiment cookies/keys/headers with values and drops the rest", () => {
    const got = extractSignals(
      raw({
        cookies: [
          { name: "_abtest", value: "B" },
          { name: "_ga", value: "GA1.2.3" },
        ],
        storage: [
          { name: "optimizely_data", value: "{}" },
          { name: "cart", value: "1" },
        ],
        headers: { "x-experiment": "plp-card", "content-type": "text/html" },
        attrs: ["data-variant=B"],
        globals: ["optimizely"],
      }),
    );
    expect(got).toEqual([
      "attr:data-variant=B",
      "cookie:_abtest=B",
      "global:optimizely",
      "header:x-experiment=plp-card",
      "storage:optimizely_data={}",
    ]);
  });

  it("a plain session has no signals", () => {
    const got = extractSignals(
      raw({
        cookies: [{ name: "_ga", value: "1" }],
        storage: [{ name: "cart", value: "1" }],
        headers: { "cache-control": "x" },
      }),
    );
    expect(got).toEqual([]);
  });
});

describe("boxTreeSignature", () => {
  const node = (over: Partial<BoxNode> = {}): BoxNode => ({
    key: "div",
    tag: "div",
    depth: 0,
    label: null,
    rect: { x: 0, y: 0, width: 100, height: 50 },
    styles: { display: "flex", transform: "none", opacity: "1" },
    text: "Camiseta R$ 99",
    ...over,
  });

  it("ignores text, rect, transform and opacity (per-request content, carousel position)", () => {
    const a = boxTreeSignature([node()]);
    const b = boxTreeSignature([
      node({
        text: "Bermuda R$ 129",
        rect: { x: 0, y: 3, width: 100, height: 80 },
        styles: { display: "flex", transform: "translateX(-300px)", opacity: "0.4" },
      }),
    ]);
    expect(a).toBe(b);
  });

  it("changes when structure or layout styles change", () => {
    const a = boxTreeSignature([node()]);
    expect(boxTreeSignature([node(), node({ key: "div>button[0]", tag: "button" })])).not.toBe(a);
    expect(boxTreeSignature([node({ styles: { display: "block" } })])).not.toBe(a);
  });
});

describe("groupVariants", () => {
  const s = (index: number, signature: string | null, signals: string[] = []): SessionRead => ({
    index,
    signature,
    signals,
  });

  it("false positive: deterministic page with no signals → none, not a diff", () => {
    const r = groupVariants("https://x", null, [s(1, "aaa"), s(2, "aaa"), s(3, "aaa")]);
    expect(r.verdict).toBe("none");
    expect(r.variants).toHaveLength(1);
    expect(r.message).toMatch(/^no A\/B detected/);
    expect(r.message).not.toMatch(/signals/);
  });

  it("names the variants and the signals that set them apart", () => {
    const r = groupVariants("https://x", ".card", [
      s(1, "aaa", ["cookie:_abtest=A", "global:optimizely"]),
      s(2, "bbb", ["cookie:_abtest=B", "global:optimizely"]),
      s(3, "aaa", ["cookie:_abtest=A", "global:optimizely"]),
    ]);
    expect(r.verdict).toBe("ab-detected");
    expect(r.variants.map((v) => [v.id, v.sessions, v.signals])).toEqual([
      ["A", [1, 3], ["cookie:_abtest=A"]],
      ["B", [2], ["cookie:_abtest=B"]],
    ]);
    expect(r.message).toContain("prod is A/B-testing .card: variants seen = [A (sessions 1,3");
    expect(r.signals).toContain("global:optimizely");
  });

  it("only one session loaded → inconclusive, never none", () => {
    const r = groupVariants("https://x", ".card", [s(1, "aaa"), s(2, null), s(3, null)]);
    expect(r.verdict).toBe("inconclusive");
    expect(r.loaded).toBe(1);
  });

  it("same structure with identical signals → none, and lists them", () => {
    const r = groupVariants("https://x", null, [
      s(1, "aaa", ["cookie:_abtest=A", "global:optimizely"]),
      s(2, "aaa", ["cookie:_abtest=A", "global:optimizely"]),
    ]);
    expect(r.verdict).toBe("none");
    expect(r.message).toContain("cookie:_abtest=A");
  });

  it("same structure but differing signals → possible, never none (behaviour-only A/B)", () => {
    const r = groupVariants("https://x", ".card", [
      s(1, "aaa", ["cookie:_abtest=A", "global:optimizely"]),
      s(2, "aaa", ["cookie:_abtest=B", "global:optimizely"]),
      s(3, "aaa", ["cookie:_abtest=A", "global:optimizely"]),
    ]);
    expect(r.verdict).toBe("possible");
    expect(r.message).toMatch(
      /^possible A\/B on \.card: structure matches .* signals differ: cookie:_abtest=A, cookie:_abtest=B/,
    );
    expect(r.message).not.toContain("global:optimizely —");
  });
});

describe("parseCookieFlags", () => {
  it("pins on the prod host at path /, whatever the page path", () => {
    expect(
      parseCookieFlags(["_abtest=B", "tok=a=b"], "https://www.example.com/masculino/camisetas"),
    ).toEqual([
      { name: "_abtest", value: "B", domain: "www.example.com", path: "/" },
      { name: "tok", value: "a=b", domain: "www.example.com", path: "/" },
    ]);
  });
  it("no flags → no cookies", () => expect(parseCookieFlags(undefined, "https://x")).toEqual([]));
  it("rejects a value without a name", () =>
    expect(() => parseCookieFlags(["=B"], "https://x")).toThrow());
});
