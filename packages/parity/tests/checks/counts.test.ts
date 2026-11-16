import { describe, expect, it } from "vitest";
import { cacheCoverage } from "../../src/checks/cache-coverage.ts";
import { httpStatusParity } from "../../src/checks/http-status.ts";
import { htmlStructuralDiff } from "../../src/checks/html-structural.ts";
import { withHtmlSnapshot } from "../../src/checks/lib/html-snapshot.ts";
import { PJ_STEP_LABELS } from "../../src/checks/lib/step-names.ts";
import { lighthouseScores } from "../../src/checks/lighthouse-scores.ts";
import { networkSummaryDelta } from "../../src/checks/network-summary.ts";
import { purchaseJourneyFlow } from "../../src/checks/purchase-journey-flow.ts";
import type { FlowCapture, StepCapture } from "../../src/types/schema.ts";
import { makeContext } from "../helpers/make-context.ts";
import { makePageCapture } from "../helpers/make-page-capture.ts";

const page = (path: string, side: "prod" | "cand", html: string, over = {}) =>
  makePageCapture({ url: `https://x.com${path}`, side, html, ...over });
const doc = (body = "") =>
  `<!doctype html><html><head><title>X</title></head><body>${body}</body></html>`;
const links = (n: number) => "<a href='/a'>a</a>".repeat(n);

describe("html-structural-diff counts", () => {
  it("counts clean and failing page pairs", () => {
    const r = htmlStructuralDiff(
      makeContext({
        prodPages: [page("/", "prod", doc(links(15))), page("/b", "prod", doc(links(3)))],
        candPages: [page("/", "cand", doc()), page("/b", "cand", doc(links(3)))],
      }),
    );
    expect(r).toMatchObject({ unit: "page-pair", compared: 2, passed: 1, inconclusive: 0 });
  });

  it("FALSE POSITIVE: a render-strategy img delta the check demotes still counts as passed", () => {
    // prod defers (Lazy) and cand SSRs: 60 vs 20 <img>. The check files this as an informational
    // inconclusive issue and does not fail — the page was judged and is clean.
    const r = htmlStructuralDiff(
      makeContext({
        prodPages: [page("/", "prod", doc("<img src='/a.jpg'/>".repeat(60)))],
        candPages: [page("/", "cand", doc("<img src='/a.jpg'/>".repeat(20)))],
      }),
    );
    expect(r.issues.some((i) => i.inconclusive)).toBe(true);
    expect(r).toMatchObject({ compared: 1, passed: 1, inconclusive: 0 });
  });

  it("reports nothing compared, not 0/0 passed, when there are no pairs", () => {
    const r = htmlStructuralDiff(makeContext({ prodPages: [page("/", "prod", doc())] }));
    expect(r).toMatchObject({ compared: 0, passed: 0 });
  });
});

describe("guards feed `inconclusive`", () => {
  it("a page withheld by withHtmlSnapshot is inconclusive, not compared, not passed", () => {
    const guarded = withHtmlSnapshot(htmlStructuralDiff);
    const unread = { htmlSnapshotFailed: true };
    return Promise.resolve(
      guarded(
        makeContext({
          prodPages: [page("/", "prod", doc()), page("/b", "prod", doc())],
          candPages: [page("/", "cand", doc()), page("/b", "cand", "", unread)],
        }),
      ),
    ).then((r) => {
      expect(r).toMatchObject({ compared: 1, passed: 1, inconclusive: 1 });
    });
  });

  it("an unread orphan (no counterpart) is not a unit and does not inflate inconclusive", async () => {
    const guarded = withHtmlSnapshot(htmlStructuralDiff);
    const r = await guarded(
      makeContext({
        prodPages: [page("/", "prod", doc())],
        candPages: [
          page("/", "cand", doc()),
          page("/only-cand", "cand", "", { htmlSnapshotFailed: true }),
        ],
      }),
    );
    expect(r).toMatchObject({ compared: 1, inconclusive: 0 });
  });
});

describe("network-summary-delta counts", () => {
  it("counts every pair as compared", () => {
    const r = networkSummaryDelta(
      makeContext({
        prodPages: [page("/", "prod", doc()), page("/b", "prod", doc())],
        candPages: [page("/", "cand", doc()), page("/b", "cand", doc())],
      }),
    );
    expect(r).toMatchObject({ unit: "page-pair", compared: 2, passed: 2, inconclusive: 0 });
  });
});

describe("http-status-parity counts", () => {
  it("counts pairs only: an orphan is a finding, not a compared unit", () => {
    const r = httpStatusParity(
      makeContext({
        prodPages: [
          page("/", "prod", doc()),
          page("/b", "prod", doc()),
          page("/gone", "prod", doc()),
        ],
        candPages: [page("/", "cand", doc()), page("/b", "cand", doc(), { status: 500 })],
      }),
    );
    expect(r.issues.length).toBe(2); // status mismatch + missing-cand
    expect(r).toMatchObject({ unit: "page-pair", compared: 2, passed: 1 });
    expect(r.data?.pairs).toBe(2); // derivePagesAnalyzed reads this; unchanged
  });
});

describe("lighthouse-scores counts", () => {
  const scores = (p: number) => ({ performance: p, accessibility: 90, bestPractices: 90, seo: 90 });
  it("a pair missing scores on one side is unjudgeable, not clean", () => {
    const r = lighthouseScores(
      makeContext({
        prodPages: [
          page("/", "prod", doc(), { lhScores: scores(90) }),
          page("/b", "prod", doc(), { lhScores: scores(90) }),
        ],
        candPages: [page("/", "cand", doc(), { lhScores: scores(60) }), page("/b", "cand", doc())],
      }),
    );
    expect(r).toMatchObject({ compared: 1, passed: 0, inconclusive: 1 });
  });

  it("a skipped check (no scores at all) stays uncounted", () => {
    const r = lighthouseScores(
      makeContext({ prodPages: [page("/", "prod", doc())], candPages: [page("/", "cand", doc())] }),
    );
    expect(r.status).toBe("skipped");
    expect(r.compared).toBeUndefined();
  });
});

describe("checks with no natural unit leave the counts absent", () => {
  it("cache-coverage", () => {
    const r = cacheCoverage(makeContext({ candPages: [page("/", "cand", doc())] }));
    expect(r.compared).toBeUndefined();
    expect(r.unit).toBeUndefined();
  });
});

describe("purchase-journey-flow counts (flow-step)", () => {
  const step = (name: string, status: StepCapture["status"]): StepCapture => ({
    step: 1,
    name,
    side: "prod",
    viewport: "mobile",
    status,
    durationMs: 1,
    screenshotPath: "",
  });
  const flow = (side: "prod" | "cand", steps: StepCapture[]): FlowCapture => ({
    flow: "purchase-journey",
    side,
    viewport: "mobile",
    pages: [],
    steps: steps.map((s) => ({ ...s, side })),
    totalDurationMs: 1,
  });
  const names = Object.keys(PJ_STEP_LABELS);
  const journey = (over: Record<string, StepCapture["status"]> = {}) =>
    names.map((n) => step(n, over[n] ?? "ok"));

  it("a clean journey passes every step", () => {
    const r = purchaseJourneyFlow(
      makeContext({ prodFlows: [flow("prod", journey())], candFlows: [flow("cand", journey())] }),
    );
    expect(r).toMatchObject({ unit: "flow-step", compared: names.length, passed: names.length });
  });

  it("a step failing in cand only fails that unit", () => {
    const r = purchaseJourneyFlow(
      makeContext({
        prodFlows: [flow("prod", journey())],
        candFlows: [flow("cand", journey({ "add-to-cart": "failed" }))],
      }),
    );
    expect(r).toMatchObject({ compared: names.length, passed: names.length - 1 });
  });

  it("a step prod did not complete is unjudgeable, not passed", () => {
    const r = purchaseJourneyFlow(
      makeContext({
        prodFlows: [flow("prod", journey({ "add-to-cart": "failed" }))],
        candFlows: [flow("cand", journey())],
      }),
    );
    expect(r.inconclusive).toBeGreaterThanOrEqual(1);
    expect(r.compared! + r.inconclusive!).toBeLessThanOrEqual(names.length);
  });

  it("a viewport with no capture on a side drops the counts instead of reading clean", () => {
    const r = purchaseJourneyFlow(
      makeContext({ prodFlows: [flow("prod", journey())], candFlows: [] }),
    );
    expect(r.status).toBe("fail");
    expect(r.compared).toBeUndefined();
  });
});
