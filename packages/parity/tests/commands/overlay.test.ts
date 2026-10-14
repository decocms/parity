import { describe, expect, it } from "vitest";
import { type OverlayFrame, judgeOverlay } from "../../src/commands/overlay.ts";

const frame = (layoutWidth: number, anchorX: number | null, innerWidth = 1440): OverlayFrame => ({
  layoutWidth,
  innerWidth,
  anchorX,
});

describe("judgeOverlay", () => {
  it("false positive: gutter kept, nothing moves → clean", () => {
    const rest = frame(1425, 412);
    expect(judgeOverlay(rest, frame(1425, 412), frame(1425, 412))).toEqual({
      status: "clean",
      shifts: [],
    });
  });

  it("false positive: sub-pixel anchor rounding (≤0.5px) → clean", () => {
    const r = judgeOverlay(frame(1425, 412.5), frame(1425, 412.1), frame(1425, 412.9));
    expect(r.status).toBe("clean");
  });

  it("scroll lock without compensation → shift naming phase, metric and px", () => {
    const r = judgeOverlay(frame(1425, 412.5), frame(1440, 420), frame(1425, 412.5));
    expect(r.status).toBe("shift");
    expect(r.shifts).toEqual([
      { phase: "open", metric: "layoutWidth", from: 1425, to: 1440 },
      { phase: "open", metric: "anchorX", from: 412.5, to: 420 },
    ]);
  });

  it("a shift left behind after closing is a defect too", () => {
    const r = judgeOverlay(frame(1425, 400), frame(1425, 400), frame(1425, 385));
    expect(r.shifts).toEqual([{ phase: "closed", metric: "anchorX", from: 400, to: 385 }]);
  });

  it("missing anchor still judges width", () => {
    expect(judgeOverlay(frame(1425, null), frame(1440, null), frame(1425, null)).status).toBe(
      "shift",
    );
  });

  it("no scrollbar at rest is inconclusive, not clean — nothing could shift", () => {
    const r = judgeOverlay(frame(1440, 400), frame(1440, 400), frame(1440, 400));
    expect(r.status).toBe("inconclusive");
    // Mobile UA without <meta viewport>: innerWidth 981 vs a 980 layout.
    expect(judgeOverlay(frame(980, 10, 981), frame(980, 10, 981), frame(980, 10, 981)).status).toBe(
      "inconclusive",
    );
  });

  it("stable open but never closed is inconclusive, not clean", () => {
    const r = judgeOverlay(frame(1425, 400), frame(1425, 400), null);
    expect(r.status).toBe("inconclusive");
    expect(r.reason).toMatch(/--close/);
  });

  it("a shift on open is reported even if the overlay never closed", () => {
    expect(judgeOverlay(frame(1425, 400), frame(1440, 407), null).status).toBe("shift");
  });
});
