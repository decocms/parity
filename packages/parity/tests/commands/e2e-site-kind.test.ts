import { describe, expect, it } from "vitest";
import { DEFAULT_E2E_FLOWS, e2eFlowsForKind } from "../../src/commands/e2e.ts";
import { STORE_PROBES } from "../../src/engine/flows/adversarial.ts";
import type { SiteKindRecord } from "../../src/types/schema.ts";

const CONTENT: SiteKindRecord = {
  kind: "content",
  source: "parityrc",
  evidence: ".parityrc.json profile: content",
};
const STORE: SiteKindRecord = { kind: "commerce", source: "default", evidence: "home unreadable" };

describe("e2e has a site kind", () => {
  it("content: the default flows lose the store flows, each listed with the deciding source", () => {
    expect(DEFAULT_E2E_FLOWS.length).toBeGreaterThanOrEqual(5);
    const r = e2eFlowsForKind(DEFAULT_E2E_FLOWS, { sweep: false }, CONTENT);
    for (const f of ["plp", "pdp", "purchase-journey", "search", "cart-interactions"]) {
      expect(r.flows).not.toContain(f);
      expect(r.skipped.find((s) => s.flow === f)?.reason).toMatch(/parityrc/);
    }
    expect(r.flows).toEqual(["homepage", "spa-navigation"]);
    expect(r.flows.length + r.skipped.length).toBe(DEFAULT_E2E_FLOWS.length);
  });

  it("a flow capabilities.json turned on stays on a content site", () => {
    const r = e2eFlowsForKind(DEFAULT_E2E_FLOWS, { sweep: false, turnedOn: new Set(["plp", "pdp"]) }, CONTENT);
    expect(r.flows).toEqual(["homepage", "plp", "pdp", "spa-navigation"]);
  });

  it("an explicit --flows runs as given, and a sweep's planned list is not re-trimmed", () => {
    expect(
      e2eFlowsForKind(
        ["purchase-journey"],
        { explicit: "purchase-journey", sweep: false },
        CONTENT,
      ),
    ).toEqual({
      flows: ["purchase-journey"],
      skipped: [],
    });
    expect(e2eFlowsForKind(["homepage", "plp"], { sweep: true }, CONTENT).flows).toEqual([
      "homepage",
      "plp",
    ]);
  });

  it("FALSE POSITIVE: a DETECTED content kind is a suggestion in e2e and cuts no flow", () => {
    const detected: SiteKindRecord = { kind: "content", source: "detected", evidence: "no signal" };
    expect(e2eFlowsForKind(DEFAULT_E2E_FLOWS, { sweep: false }, detected)).toEqual({
      flows: DEFAULT_E2E_FLOWS,
      skipped: [],
    });
  });

  it("explicit --flows with adversarial on an answered content site: the store probes it drops are listed", () => {
    expect(STORE_PROBES.size).toBeGreaterThan(5);
    const r = e2eFlowsForKind(
      ["homepage", "adversarial"],
      { explicit: "homepage,adversarial", sweep: false },
      CONTENT,
    );
    expect(r.flows).toEqual(["homepage", "adversarial"]);
    expect(r.skipped.map((s) => s.flow).sort()).toEqual(
      [...STORE_PROBES].map((p) => `adversarial/${p}`).sort(),
    );
  });

  it("FALSE POSITIVE: a store (even one only assumed, home unreadable) keeps every default flow", () => {
    expect(e2eFlowsForKind(DEFAULT_E2E_FLOWS, { sweep: false }, STORE)).toEqual({
      flows: DEFAULT_E2E_FLOWS,
      skipped: [],
    });
  });
});
