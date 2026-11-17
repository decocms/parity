import { describe, expect, it } from "vitest";
import { visualRegressionKeyframes } from "../../src/checks/visual-regression.ts";
import {
  type RunOptions,
  applySelectionDefaults,
  resolveVisualPagesLimit,
} from "../../src/commands/run.ts";
import { makeContext } from "../helpers/make-context.ts";

/**
 * #480: the same trap one layer up. `--only e2e` selects no module that needs
 * the visual pass, and the selection defaults zeroed the visual-diff pass — the
 * only one that captures `--pages` — so the requested pages were never measured.
 */
describe("applySelectionDefaults + explicit --pages (#480)", () => {
  const base: RunOptions = {
    prod: "https://prod.example.com",
    cand: "https://cand.example.com",
    flows: "purchase-journey",
    viewports: "mobile",
    cep: "01310-100",
    runs: "1",
    output: "./parity-output",
    failOn: "critical",
    visualPages: 5,
    vitalsPages: 10,
  };

  it("still zeroes the visual pass for `--only e2e` without --pages", () => {
    const opts = { ...base };
    applySelectionDefaults(opts, ["e2e"]);
    expect(opts.visualPages).toBe(0);
    expect(opts.noVisualDiff).toBe(true);
  });

  it.each([{ pages: "/feminino,/masculino" }, { pagesFile: "./pages.txt" }])(
    "keeps the visual pass for `--only e2e` with %o",
    (extra) => {
      const opts = { ...base, ...extra };
      applySelectionDefaults(opts, ["e2e"]);
      expect(opts.visualPages).toBe(5);
      expect(opts.noVisualDiff).toBeUndefined();
    },
  );
});

/**
 * `--no-visual-diff` reaches run.ts as commander's `visualDiff: false`, and the
 * run only read `noVisualDiff` — so the flag did nothing and the visual pass
 * still ran.
 */
describe("--no-visual-diff", () => {
  const base: RunOptions = {
    prod: "https://prod.example.com",
    cand: "https://cand.example.com",
    flows: "homepage",
    viewports: "mobile",
    cep: "01310-100",
    runs: "1",
    output: "./parity-output",
    failOn: "critical",
    visualPages: 5,
  };

  it("turns the visual pass off when commander sets visualDiff: false", () => {
    expect(resolveVisualPagesLimit({ ...base, visualDiff: false }, null)).toBe(0);
    // Explicit --pages do not override an explicit opt-out.
    expect(resolveVisualPagesLimit({ ...base, visualDiff: false }, 3)).toBe(0);
  });

  it("leaves the pass on otherwise", () => {
    expect(resolveVisualPagesLimit({ ...base, visualDiff: true }, null)).toBe(5);
    expect(resolveVisualPagesLimit(base, 3)).toBe(3);
  });

  it("the visual module then reports skipped, not pass", async () => {
    // run.ts passes `visualProbes: undefined` when the limit is 0.
    const r = await visualRegressionKeyframes(makeContext({ visualProbes: undefined }));
    expect(r.status).toBe("skipped");
    expect(r.data?.visualDiff).toBeUndefined();
  });
});
