import { describe, expect, it } from "vitest";
import { sweepFlows } from "../../src/checks/sweep-flows.ts";
import type { ProbeDetail } from "../../src/engine/flows/sweep-probe.ts";
import type { FlowCapture, FlowName, StepCapture } from "../../src/types/schema.ts";
import { makeContext } from "../helpers/make-context.ts";

function step(name: string, detail: ProbeDetail, over: Partial<StepCapture> = {}): StepCapture {
  return {
    step: 1,
    name,
    side: "cand",
    viewport: "desktop",
    status: detail.verdict === "bug" ? "failed" : detail.verdict === "ok" ? "ok" : "skipped",
    durationMs: 10,
    screenshotPath: detail.verdict === "bug" ? "/out/shot.png" : "",
    note: `${name} summary`,
    url: "https://shop.example/vestidos?page=9999",
    detail: detail as unknown as Record<string, unknown>,
    ...over,
  };
}

function flow(name: FlowName, steps: StepCapture[]): FlowCapture {
  return { flow: name, side: "cand", viewport: "desktop", pages: [], steps, totalDurationMs: 1 };
}

describe("sweepFlows", () => {
  it("skips when no sweep flow ran", () => {
    expect(sweepFlows(makeContext()).status).toBe("skipped");
  });

  it("turns bug probes into issues with the probe's severity, reproduction and evidence; ok probes file nothing", () => {
    const r = sweepFlows(
      makeContext({
        candFlows: [
          flow("adversarial", [
            step("plp-page-overflow", {
              verdict: "bug",
              severity: "high",
              expected: "empty state",
              actual: "HTTP 500",
              reproduction: ["Abrir a URL"],
              suggestedFix: "clamp page",
              pageErrors: ["TypeError: x"],
            }),
            step("search-long", { verdict: "ok" }),
          ]),
        ],
      }),
    );
    expect(r.status).toBe("fail");
    expect(r.issues).toHaveLength(1);
    const i = r.issues[0]!;
    expect(i).toMatchObject({
      id: "sweep:adversarial:plp-page-overflow:/vestidos?page=9999",
      severity: "high",
      check: "sweep-flows",
      page: "/vestidos?page=9999",
      suggestedFix: "clamp page",
      reproduction: "1. Abrir a URL",
    });
    expect(i.details).toContain("HTTP 500");
    expect(i.details).toContain("TypeError: x");
    expect(i.evidence?.[0]?.path).toBe("/out/shot.png");
  });

  it("a flow where every probe was inconclusive is a warn with the gaps named — never a pass", () => {
    const r = sweepFlows(
      makeContext({
        candFlows: [
          flow("checkout", [
            step("seed-cart", { verdict: "inconclusive" }),
            step("reach-checkout", { verdict: "inconclusive" }),
          ]),
        ],
      }),
    );
    expect(r.status).toBe("warn");
    expect(r.issues).toEqual([]);
    expect(r.summary).toContain("2 não verificada(s)");
    expect(r.summary).toContain("checkout/seed-cart");
  });

  it("ignores steps without a probe detail (a flow-error step, a plain capture) instead of guessing", () => {
    const r = sweepFlows(
      makeContext({
        candFlows: [
          flow("account-area", [
            { ...step("visit-home", { verdict: "ok" }), detail: undefined, status: "failed" },
          ]),
        ],
      }),
    );
    expect(r.status).toBe("pass");
    expect(r.summary).toContain("0 sonda(s)");
  });
});
