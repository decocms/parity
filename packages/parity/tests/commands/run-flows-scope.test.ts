import { describe, expect, it } from "vitest";
import { resolveScopedFlows } from "../../src/commands/run.ts";
import type { FlowName } from "../../src/types/schema.ts";

/**
 * Issue #350: `parity run --profile commerce --flows plp` reported all eight flows and timed out in
 * the launch phase. An explicit `--flows` was UNIONED with everything the selected modules need
 * instead of scoping the run.
 *
 * The forensic detail worth keeping: the reported order was
 * `plp, purchase-journey, search, cart-interactions, login, pdp, spa-navigation, homepage` — the
 * explicit flow first, then MODULES declaration order. That is the fingerprint of the union.
 */
describe("resolveScopedFlows (#350)", () => {
  /** What `--only e2e` (plus any other module) resolves to — e2e alone needs 7. */
  const ALL_EIGHT: FlowName[] = [
    "purchase-journey",
    "search",
    "cart-interactions",
    "login",
    "plp",
    "pdp",
    "spa-navigation",
    "homepage",
  ];

  it("an explicit --flows wins over the modules' needs, instead of being unioned into them", () => {
    const { flows } = resolveScopedFlows({
      explicitFlows: ["plp"],
      selectionFlows: new Set(ALL_EIGHT),
    });
    expect(flows).toEqual(["plp"]);
  });

  it("falls back to the modules' needs when the user did not set --flows", () => {
    const { flows } = resolveScopedFlows({
      explicitFlows: [],
      selectionFlows: new Set<FlowName>(["homepage", "plp"]),
    });
    expect(flows).toEqual(["homepage", "plp"]);
  });

  it("reports the flows the explicit scope starves, so narrowing is not silent either", () => {
    const { starved } = resolveScopedFlows({
      explicitFlows: ["plp"],
      selectionFlows: new Set<FlowName>(["homepage", "plp", "search"]),
    });
    expect(starved).toEqual(["homepage", "search"]);
  });

  it("starves nothing when the explicit scope already covers what the modules need", () => {
    const { starved } = resolveScopedFlows({
      explicitFlows: ["homepage", "plp"],
      selectionFlows: new Set<FlowName>(["homepage"]),
    });
    expect(starved).toEqual([]);
  });

  it("dedupes a repeated --flows value", () => {
    const { flows } = resolveScopedFlows({
      explicitFlows: ["plp", "plp"],
      selectionFlows: new Set<FlowName>([]),
    });
    expect(flows).toEqual(["plp"]);
  });

  /**
   * The non-obvious path into the bug: the user passes no `--only` at all, but the interactive
   * prompt writes `opts.only` the moment any module is unchecked — and unchecking one module does
   * not shrink the flow set, because `e2e` alone needs 7 and everything else needs `homepage`.
   */
  it("still honours --flows when module selection came from the interactive prompt, not the CLI", () => {
    const { flows } = resolveScopedFlows({
      explicitFlows: ["plp"],
      selectionFlows: new Set(ALL_EIGHT.filter((f) => f !== "spa-navigation")),
    });
    expect(flows).toEqual(["plp"]);
  });
});

describe("--flows none: skip every flow on purpose", () => {
  it("is explicit: only the word none, and an empty list is not it", async () => {
    const { parseFlowsOption } = await import("../../src/commands/run.ts");
    expect(parseFlowsOption("none")).toEqual({ flows: [], none: true });
    expect(parseFlowsOption(" None ")).toEqual({ flows: [], none: true });
    // A typo (empty) must not silently drop the checkout from a run meant to cover it.
    expect(parseFlowsOption("")).toEqual({ flows: [], none: false });
    expect(parseFlowsOption("homepage,plp")).toEqual({ flows: ["homepage", "plp"], none: false });
    // "none" next to a real flow is a mistake, not a request: the real flow stays.
    expect(parseFlowsOption("none,plp").none).toBe(false);
  });
});
