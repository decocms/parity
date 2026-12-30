import { describe, expect, it } from "vitest";
import { serverFnHoverFlood } from "../../src/checks/serverfn-hover-flood.ts";
import type { FlowCapture, PageCapture, StepCapture } from "../../src/types/schema.ts";
import { makeContext } from "../helpers/make-context.ts";
import { makePageCapture } from "../helpers/make-page-capture.ts";

function hoverStep(
  side: "prod" | "cand",
  status: StepCapture["status"],
  serverFnRequestCount?: number,
): StepCapture {
  return {
    step: 4,
    name: "hover-preload-budget",
    side,
    viewport: "mobile",
    status,
    durationMs: 100,
    screenshotPath: "",
    detail:
      serverFnRequestCount !== undefined
        ? { hoveredCount: 8, serverFnRequestCount, pattern: "_serverFn" }
        : undefined,
  };
}

function plpFlow(
  side: "prod" | "cand",
  steps: StepCapture[],
  pages: PageCapture[] = [],
): FlowCapture {
  return {
    flow: "plp",
    side,
    viewport: "mobile",
    pages,
    steps,
    totalDurationMs: 1000,
  };
}

describe("serverFnHoverFlood", () => {
  it("skips when the plp flow didn't run at all", () => {
    const r = serverFnHoverFlood(makeContext());
    expect(r.status).toBe("skipped");
  });

  it("skips (no crash) when the step never collected data (e.g. Fresh prod, no product cards)", () => {
    const r = serverFnHoverFlood(
      makeContext({
        prodFlows: [plpFlow("prod", [hoverStep("prod", "skipped")])],
      }),
    );
    expect(r.status).toBe("skipped");
  });

  it("passes when the server-fn count is within the default budget", () => {
    const r = serverFnHoverFlood(
      makeContext({
        candFlows: [plpFlow("cand", [hoverStep("cand", "ok", 4)])],
      }),
    );
    expect(r.status).toBe("pass");
    expect(r.issues.length).toBe(0);
  });

  it("skips on a site where the pattern never matches (count=0): zero of nothing is not a pass", () => {
    const r = serverFnHoverFlood(
      makeContext({
        prodFlows: [
          plpFlow(
            "prod",
            [hoverStep("prod", "ok", 0)],
            [makePageCapture({ variant: { stack: "fresh", signals: [] } })],
          ),
        ],
      }),
    );
    expect(r.status).toBe("skipped");
    expect(r.summary).toMatch(/^nothing compared/);
    expect(r.issues.length).toBe(0);
  });

  const tanstack = makePageCapture({ variant: { stack: "tanstack", signals: [] } });

  it("false positive: zero on hover is a pass on a TanStack listing", () => {
    const r = serverFnHoverFlood(
      makeContext({
        prodFlows: [plpFlow("prod", [hoverStep("prod", "ok", 0)])],
        candFlows: [plpFlow("cand", [hoverStep("cand", "ok", 0)], [tanstack])],
      }),
    );
    expect(r.status).toBe("pass");
    expect(r.summary).toMatch(/1 of 2 hover step/);
  });

  it("false positive: zero on hover is a pass when the listing itself loaded with a matching call", () => {
    const network = [
      {
        url: "https://example.com/_serverFn/abc",
        method: "GET",
        status: 200,
        resourceType: "fetch",
        fromCache: false,
        bytes: 1,
        durationMs: 1,
        cacheControl: null,
        serverTiming: null,
        decoSection: null,
      },
    ];
    const r = serverFnHoverFlood(
      makeContext({
        candFlows: [plpFlow("cand", [hoverStep("cand", "ok", 0)], [makePageCapture({ network })])],
      }),
    );
    expect(r.status).toBe("pass");
  });

  it("a TanStack page says nothing about a custom pattern", () => {
    const step = hoverStep("cand", "ok", 0);
    step.detail = { ...step.detail, pattern: "/rpc/" };
    const r = serverFnHoverFlood(makeContext({ candFlows: [plpFlow("cand", [step], [tanstack])] }));
    expect(r.status).toBe("skipped");
  });

  it("warns (high severity) when the count exceeds the default budget", () => {
    const r = serverFnHoverFlood(
      makeContext({
        candFlows: [plpFlow("cand", [hoverStep("cand", "ok", 32)])],
      }),
    );
    expect(r.status).toBe("warn");
    expect(r.issues[0]?.severity).toBe("high");
  });

  it("respects a custom rc.serverFnFloodBudget", () => {
    const r = serverFnHoverFlood(
      makeContext({
        rc: { serverFnFloodBudget: 3 },
        candFlows: [plpFlow("cand", [hoverStep("cand", "ok", 4)])],
      }),
    );
    expect(r.status).toBe("warn");
  });
});
