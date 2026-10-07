import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { VIEWPORT_PRESETS } from "../../src/engine/browser.js";

// The cockpit is a separate browser bundle and cannot import playwright's
// device table, so it restates the sizes. This keeps the restatement honest:
// a note is reported at the cockpit's width and verified at parity's.
describe("cockpit device frames match parity's viewport presets", () => {
  const src = readFileSync(
    resolve(__dirname, "../../../cockpit/src/components/compare-panes.tsx"),
    "utf8",
  );
  const frames = [...src.matchAll(/(mobile|tablet|desktop):\s*\{\s*w:\s*(\d+),\s*h:\s*(\d+)/g)];

  it("finds the three frames", () => {
    expect(frames.map((f) => f[1]).sort()).toEqual(["desktop", "mobile", "tablet"]);
  });

  it.each(["mobile", "tablet", "desktop"] as const)("%s has the preset's size", (name) => {
    const frame = frames.find((f) => f[1] === name);
    expect(frame, name).toBeTruthy();
    const preset = VIEWPORT_PRESETS[name].viewport;
    expect([Number(frame?.[2]), Number(frame?.[3])]).toEqual([preset?.width, preset?.height]);
  });
});
