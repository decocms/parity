import { describe, expect, it } from "vitest";
import {
  classifyOrderChange,
  pickSortOption,
  priceDirection,
  priceInversions,
  readFilter,
  readSort,
} from "../../../src/checks/lib/plp-controls.ts";
import type { StepCapture } from "../../../src/types/schema.ts";

const step = (over: Partial<StepCapture>): StepCapture => ({
  step: 5,
  name: "x",
  side: "cand",
  viewport: "mobile",
  status: "ok",
  durationMs: 1,
  screenshotPath: "",
  ...over,
});

describe("priceDirection", () => {
  it.each([
    ["Menor preço", undefined, "asc"],
    ["Maior preço", undefined, "desc"],
    ["Preço: Menor → Maior", undefined, "asc"],
    ["Preço: Maior → Menor", undefined, "desc"],
    ["Preço decrescente", undefined, "desc"],
    ["Preço crescente", undefined, "asc"],
    ["Price: Low to High", undefined, "asc"],
    ["Price: High to Low", undefined, "desc"],
    ["Price", "price:asc", "asc"],
    ["Price", "price:desc", "desc"],
    ["Relevância", undefined, null],
    ["Lançamentos", "release:desc", null],
    ["Mais vendidos", undefined, null],
  ] as const)("%s %s -> %s", (label, value, want) => {
    expect(priceDirection({ label, value })).toBe(want);
  });
});

describe("pickSortOption", () => {
  it("never picks the current option and prefers ascending price", () => {
    const pick = pickSortOption([
      { label: "Relevância", selected: true },
      { label: "Maior preço" },
      { label: "Menor preço" },
    ]);
    expect(pick).toEqual({ index: 2, direction: "asc", isPrice: true });
  });
  it("falls back to descending price, then to any other option", () => {
    expect(
      pickSortOption([{ label: "Relevância", selected: true }, { label: "Maior preço" }]),
    ).toEqual({
      index: 1,
      direction: "desc",
      isPrice: true,
    });
    expect(pickSortOption([{ label: "Relevância", selected: true }, { label: "A-Z" }])).toEqual({
      index: 1,
      direction: null,
      isPrice: false,
    });
  });
  it("skips the empty-value placeholder and returns null when nothing else exists", () => {
    expect(
      pickSortOption([
        { label: "Ordenar por", value: "" },
        { label: "Relevância", selected: true },
      ]),
    ).toBeNull();
    expect(pickSortOption([])).toBeNull();
  });
});

describe("classifyOrderChange", () => {
  const a = ["a", "b", "c", "d", "e", "f", "g", "h"];
  it("is unknown under 2 products on a side (a one-product sort shows nothing)", () => {
    expect(classifyOrderChange(["a"], ["a"])).toBe("unknown");
    expect(classifyOrderChange(a, [])).toBe("unknown");
  });
  it("is unchanged when the lists are identical", () => {
    expect(classifyOrderChange(a, [...a])).toBe("unchanged");
  });
  it("is reordered when the shared products swap order", () => {
    expect(classifyOrderChange(a, [...a].reverse())).toBe("reordered");
  });
  it("is reordered when the first N are replaced wholesale (a price sort over a long catalogue)", () => {
    expect(classifyOrderChange(a, ["x1", "x2", "x3", "x4", "x5", "x6", "x7", "a"])).toBe(
      "reordered",
    );
  });
  it("is shifted, not a verdict, when a list slid but the shared products kept their order", () => {
    expect(classifyOrderChange(a, ["x", "a", "b", "c", "d", "e", "f", "g"])).toBe("shifted");
    expect(classifyOrderChange(a, ["c", "d", "e", "f", "g", "h", "i", "j"])).toBe("shifted");
  });
});

describe("priceInversions", () => {
  it("counts adjacent pairs against the direction and drops unreadable prices", () => {
    expect(priceInversions([10, 20, null, 30], "asc")).toEqual({ judged: 3, inversions: 0 });
    expect(priceInversions([10, 30, 20, 40], "asc")).toEqual({ judged: 4, inversions: 1 });
    expect(priceInversions([40, 30, 35, 10], "desc")).toEqual({ judged: 4, inversions: 1 });
    expect(priceInversions([], "asc")).toEqual({ judged: 0, inversions: 0 });
  });
});

describe("readFilter", () => {
  it("separates visible, opens, dead, blocked, missing and unknown", () => {
    expect(readFilter(step({ detail: { alreadyVisible: true } })).state).toBe("visible");
    expect(
      readFilter(step({ detail: { triggerFound: true, opened: true, openedKind: "dialog" } }))
        .state,
    ).toBe("opens");
    expect(
      readFilter(step({ detail: { triggerFound: true, opened: false, obscured: false } })).state,
    ).toBe("dead");
    expect(
      readFilter(
        step({ detail: { triggerFound: true, opened: false, obscured: true, hit: "div#consent" } }),
      ).state,
    ).toBe("blocked");
    expect(
      readFilter(step({ status: "skipped", detail: { triggerFound: false, reason: "no-trigger" } }))
        .state,
    ).toBe("missing");
    expect(
      readFilter(step({ status: "skipped", detail: { reason: "listing-not-reached" } })).state,
    ).toBe("unknown");
    expect(readFilter(undefined).state).toBe("unknown");
  });
});

describe("readSort", () => {
  const ids = ["a", "b", "c"];
  it("reads an unchanged list as unchanged when the URL or label moved, dead when nothing did", () => {
    const base = { controlFound: true, before: ids, after: ids };
    expect(readSort(step({ detail: { ...base, urlChanged: true } })).state).toBe("unchanged");
    expect(readSort(step({ detail: { ...base, labelChanged: true } })).state).toBe("unchanged");
    expect(readSort(step({ detail: base })).state).toBe("dead");
  });
  it("reads a missing control only from the explicit no-control reason", () => {
    expect(
      readSort(step({ status: "skipped", detail: { controlFound: false, reason: "no-control" } }))
        .state,
    ).toBe("missing");
    expect(readSort(step({ status: "skipped", detail: { reason: "page-error" } })).state).toBe(
      "unknown",
    );
  });
});
