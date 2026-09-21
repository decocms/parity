import { describe, expect, it } from "vitest";
import { computeWatchdogMs, formatWatchdogMessage } from "../../src/commands/e2e.ts";
import type { FlowName } from "../../src/types/schema.ts";

/**
 * Issue #412: `parity e2e` was killed by its own watchdog (SIGKILL, exit
 * 137) at a hardcoded 3-minute cap — indistinguishable from an OOM kill,
 * which sent the issue's triage down a memory-leak rabbit hole. The real
 * bug: the cap was smaller than a single flow's own deadline (plp/pdp alone
 * budget 240s each, see engine/flows/index.ts FLOW_DEADLINE_MS), so `e2e`
 * with its default 7 flows could never finish before being killed.
 */
describe("computeWatchdogMs (#412)", () => {
  const DEFAULT_E2E_FLOWS: FlowName[] = [
    "homepage",
    "plp",
    "pdp",
    "purchase-journey",
    "search",
    "cart-interactions",
    "spa-navigation",
  ];

  it("derives a cap larger than the old hardcoded 3-minute watchdog for the default flow set", () => {
    const OLD_HARDCODED_MS = 3 * 60 * 1_000;
    const ms = computeWatchdogMs(DEFAULT_E2E_FLOWS, 2);
    expect(ms).toBeGreaterThan(OLD_HARDCODED_MS);
  });

  it("exceeds the flow set's own worst-case deadline (a single flow's deadline alone beat the old cap)", () => {
    // purchase-journey alone budgets 420_000ms — larger than the old
    // hardcoded 3-minute (180_000ms) watchdog. The derived cap must clear it.
    const ms = computeWatchdogMs(["purchase-journey"], 1);
    expect(ms).toBeGreaterThan(420_000);
  });

  it("scales with viewport count, since flows run sequentially per viewport", () => {
    const oneViewport = computeWatchdogMs(["homepage"], 1);
    const twoViewports = computeWatchdogMs(["homepage"], 2);
    expect(twoViewports).toBeGreaterThan(oneViewport);
  });
});

/**
 * Before #412 the watchdog fired a bare `kill -9` — no message, no
 * distinction from an OOM kill. This is the fix for "say so": the process
 * must report the watchdog by name (and the cap that was hit) instead of
 * dying silently.
 */
describe("formatWatchdogMessage (#412)", () => {
  it("names the watchdog explicitly and reports the cap that was hit", () => {
    const msg = formatWatchdogMessage(5_000, 10_000);
    expect(msg).toMatch(/watchdog/i);
    expect(msg).toMatch(/5s/);
    expect(msg).toMatch(/SIGKILL/);
    expect(msg).toMatch(/10s/);
  });
});
