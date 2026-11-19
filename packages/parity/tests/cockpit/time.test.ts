import { describe, expect, it } from "vitest";
import { capacityText, estimateText, fmtDur, timelineSegments } from "../../../cockpit/src/lib/time.ts";

const MIN = 60_000;
describe("time panel helpers", () => {
  it("cuts the window into active and halted stretches that sum to 100", () => {
    const segs = timelineSegments({ from: 0, to: 100 * MIN }, [
      { from: 20 * MIN, to: 50 * MIN, reason: "usage-limit" },
      { from: 90 * MIN, to: 120 * MIN, reason: "auth" }, // runs past the window: clipped
    ]);
    expect(segs.map((s) => s.kind)).toEqual(["active", "halt", "active", "halt"]);
    expect(segs.reduce((a, s) => a + s.pct, 0)).toBeCloseTo(100);
    expect(segs[1]).toMatchObject({ pct: 30, label: "limite de uso · 30min" });
    expect(timelineSegments({ from: 5, to: 5 }, [])).toEqual([]);
  });
  it("formats durations and estimates, and prints words for no data", () => {
    expect(fmtDur(65 * MIN)).toBe("1h05");
    expect(fmtDur(Number.NaN)).toBe("<1min");
    expect(estimateText({ status: "none", reason: "sem dados suficientes: 2 de 10", timedRuns: 2 })).toMatch(/^sem dados suficientes/);
    expect(estimateText({ status: "range", lowMs: 60 * MIN, highMs: 150 * MIN, slots: 2, batches: 3, timedRuns: 12, pooled: [] })).toBe("1h00 a 2h30");
  });
  it("says what limits the machine", () => {
    expect(capacityText({ slots: 3, limitedBy: "memory", unknown: [] })).toBe("esta máquina aguenta 3 agentes em paralelo (limitado por RAM)");
  });
});
