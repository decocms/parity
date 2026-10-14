import { describe, expect, it } from "vitest";
import { type ContentSnapshot, isContentReady } from "../../src/engine/benchmark.ts";

const painted: ContentSnapshot = {
  mainVisible: true,
  textChars: 800,
  heroImage: { loaded: true },
  busy: false,
  signature: "800:42",
};

describe("isContentReady (#259)", () => {
  it("is ready when main content and its hero image are painted", () => {
    expect(isContentReady(painted)).toBe(true);
    expect(isContentReady(painted, "1200:7")).toBe(true);
  });

  it("is ready on a text-only page with no hero image", () => {
    expect(isContentReady({ ...painted, heroImage: null })).toBe(true);
  });

  it("false positive: a page with a spinner still showing is NOT ready", () => {
    expect(isContentReady({ ...painted, busy: true })).toBe(false);
  });

  it("is not ready while the hero image has not decoded", () => {
    expect(isContentReady({ ...painted, heroImage: { loaded: false } })).toBe(false);
  });

  it("is not ready on an empty shell or a hidden main", () => {
    expect(isContentReady({ ...painted, heroImage: null, textChars: 0 })).toBe(false);
    expect(isContentReady({ ...painted, mainVisible: false })).toBe(false);
  });

  it("is not ready while a SPA still shows the page the click left", () => {
    expect(isContentReady(painted, painted.signature)).toBe(false);
  });
});
