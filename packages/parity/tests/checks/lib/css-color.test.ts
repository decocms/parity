import { describe, expect, it } from "vitest";
import { channelDistance, parseCssColor } from "../../../src/checks/lib/css-color.ts";

describe("parseCssColor", () => {
  it.each([
    ["rgb(255, 255, 255)", 1],
    ["rgba(255, 255, 255, 0.08)", 0.08],
    ["rgb(255 255 255 / 0.08)", 0.08],
    ["rgb(255 255 255 / 8%)", 0.08],
    ["color(srgb 1 1 1 / 0.08)", 0.08],
    ["oklch(1 0 0 / 0.08)", 0.08],
    ["oklab(1 0 0 / 0.08)", 0.08],
    ["transparent", 0],
    ["rgba(0, 0, 0, 0)", 0],
  ])("%s has alpha %s", (css, alpha) => {
    expect(parseCssColor(css)?.alpha).toBeCloseTo(alpha, 5);
  });

  it("converts oklab/oklch to sRGB close to the rgb() serialisation of the same colour", () => {
    const white = parseCssColor("rgb(255, 255, 255)")!;
    expect(channelDistance(white, parseCssColor("oklch(1 0 0)")!)).toBeLessThan(0.01);
    expect(channelDistance(white, parseCssColor("oklab(1 0 0)")!)).toBeLessThan(0.01);
    // Tailwind's neutral-100 (#f5f5f5) in v4's oklch.
    expect(
      channelDistance(parseCssColor("rgb(245, 245, 245)")!, parseCssColor("oklch(0.9702 0 0)")!),
    ).toBeLessThan(0.01);
    // A saturated colour: red.
    expect(
      channelDistance(
        parseCssColor("rgb(255, 0, 0)")!,
        parseCssColor("oklch(0.628 0.2577 29.23)")!,
      ),
    ).toBeLessThan(0.02);
    expect(channelDistance(white, parseCssColor("rgb(0, 0, 0)")!)).toBe(1);
  });

  it("returns null (or no channels) for what it cannot read, never a guess", () => {
    expect(parseCssColor("color-mix(in oklab, white 8%, transparent)")).toBeNull();
    expect(parseCssColor("")).toBeNull();
    expect(parseCssColor("currentcolor")).toBeNull();
    expect(parseCssColor("color(display-p3 1 1 1)")?.rgb).toBeNull();
    expect(channelDistance(parseCssColor("lab(50 0 0)")!, parseCssColor("rgb(0,0,0)")!)).toBeNull();
  });
});
