import { describe, expect, it } from "vitest";
import { type FrameStat, analyzeFrames } from "../../src/commands/rerender.ts";

const f = (t: number, white: number, changed: number): FrameStat => ({ t, white, changed });

describe("analyzeFrames", () => {
  it("a page that loses its content mid-interaction is a white flash; settle time is the last real change", () => {
    const r = analyzeFrames({ white: 63 }, [
      f(80, 63, 1.4), // skeletons on title/price
      f(200, 98.7, 25), // blank page + spinner
      f(226, 98.5, 25),
      f(252, 70, 4), // content back
      f(380, 63, 0.1), // final
      f(900, 63, 0.1),
    ]);
    expect(r.flashes).toEqual([{ from: 200, to: 226, peakWhite: 98.7 }]);
    expect(r.settledAt).toBe(380);
  });

  it("a mostly white store that stays mostly white is not flashing — the threshold is relative", () => {
    const r = analyzeFrames({ white: 90 }, [f(50, 91, 1), f(120, 92, 1.2), f(300, 90, 1)]);
    expect(r.flashes).toEqual([]);
  });

  it("an interaction that changes nothing on screen has no flash and settles at once", () => {
    expect(analyzeFrames({ white: 60 }, [f(40, 60, 0.2), f(400, 60, 0.2)])).toEqual({
      flashes: [],
      settledAt: 0,
    });
  });
});
