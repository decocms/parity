import { describe, expect, it } from "vitest";
import { type ProfiledCapture, formatCaptureProfile } from "../../src/util/timing.ts";
import { CaptureTimings, PageCapture } from "../../src/types/schema.ts";
import { makePageCapture } from "../helpers/make-page-capture.ts";

const cap = (over: Partial<ProfiledCapture> = {}): ProfiledCapture => ({
  url: "https://shop.example/a?x=1",
  side: "cand",
  viewport: "mobile",
  durationMs: 40_000,
  ...over,
});

describe("formatCaptureProfile (parity run --timings)", () => {
  it("names each capture's stages, the skeleton wait, the stage totals and the concurrency", () => {
    const out = formatCaptureProfile([
      cap({
        pass: "visual",
        timings: {
          stages: { goto: 500, scroll: 30_000, screenshot: 2_000, probes: 50 },
          scroll: { steps: 15, skeletonWaitMs: 22_000, skeletonCapHits: 14 },
          concurrentAtStart: 2,
        },
      }),
      cap({
        viewport: "desktop",
        timings: { stages: { goto: 400, scroll: 10_000 }, concurrentAtStart: 3 },
      }),
    ]);
    expect(out).toContain("visual mobile  cand");
    expect(out).toContain("/a?x=1");
    expect(out).toContain("scroll 30.0s");
    expect(out).not.toContain("probes 0.1s"); // under 100 ms: noise, left out of the row
    expect(out).toContain("skeleton wait 22.0s (14 at cap)");
    expect(out).toMatch(/stage totals/);
    expect(out).toMatch(/scroll\s+40\.0s/);
    expect(out).toContain("peak captures in flight at a capture's start: 3");
  });

  it("a capture recorded before timings existed shows its duration and nothing invented", () => {
    const out = formatCaptureProfile([cap()]);
    expect(out).toContain("40.0s");
    expect(out).not.toContain("stage totals");
    expect(out).not.toContain("peak captures");
  });

  it("an empty run says nothing was profiled, not a table of zeros", () => {
    expect(formatCaptureProfile([])).toContain("no captures to profile");
  });

  it("lists the slowest checks and flow steps, and skips the quick ones", () => {
    const out = formatCaptureProfile(
      [cap()],
      [
        { name: "slow-check", durationMs: 9_000 },
        { name: "fast-check", durationMs: 0 },
      ],
      [
        {
          flow: "purchase-journey",
          side: "cand",
          viewport: "desktop",
          steps: [
            { name: "add-to-cart", status: "failed", durationMs: 12_000 },
            { name: "visit-home", status: "ok", durationMs: 500 },
          ],
        },
      ],
    );
    expect(out).toContain("slow-check");
    expect(out).not.toContain("fast-check");
    expect(out).toContain("add-to-cart");
    expect(out).not.toContain("visit-home");
  });
});

describe("PageCapture.timings is additive", () => {
  it("a capture without it still parses, and one with it round-trips", () => {
    const base = makePageCapture();
    expect(PageCapture.safeParse(base).success).toBe(true);
    const timings = {
      stages: { goto: 10, scroll: 200 },
      scroll: {
        steps: 3,
        durationMs: 200,
        skeletonWaitMs: 0,
        skeletonWaitSteps: 0,
        skeletonCapHits: 0,
      },
      concurrentAtStart: 1,
    };
    expect(CaptureTimings.parse(timings)).toEqual(timings);
    expect(PageCapture.parse({ ...base, timings }).timings).toEqual(timings);
  });
});

describe("Run.timings.captures is additive", () => {
  it("the old shape (phases only) and the new one (with per-capture rows) both parse", async () => {
    const { Run } = await import("../../src/types/schema.ts");
    const shape = Run.shape.timings.unwrap();
    const old = { totalMs: 10, phases: [{ phase: "collect", durationMs: 10 }] };
    expect(shape.safeParse(old).success).toBe(true);
    const row = {
      pass: "visual",
      side: "cand",
      viewport: "mobile",
      path: "/a?x=1",
      durationMs: 5,
      timings: { stages: { goto: 1 } },
    };
    expect(shape.parse({ ...old, captures: [row] }).captures).toEqual([row]);
    // A capture that never went through capturePage has no stages: still a valid row.
    expect(shape.safeParse({ ...old, captures: [{ ...row, timings: undefined }] }).success).toBe(
      true,
    );
  });
});
