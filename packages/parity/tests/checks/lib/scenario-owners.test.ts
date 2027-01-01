import { describe, expect, it } from "vitest";
import { ALL_CHECKS_BY_NAME } from "../../../src/checks/index.ts";
import { SCENARIO_OWNERS, isJudged, ownedBy } from "../../../src/checks/lib/scenario-owners.ts";
import { SCENARIOS } from "../../../src/engine/scenarios.ts";
import { automatedScenarios } from "../../../src/hub/measure-now.ts";

describe("which check judges which scenario", () => {
  it("names registered checks only", () => {
    const owners = Object.keys(SCENARIO_OWNERS);
    expect(owners.length).toBeGreaterThanOrEqual(5);
    for (const name of owners) expect(ALL_CHECKS_BY_NAME[name], name).toBeDefined();
  });

  it("leaves exactly the scenarios no check answers out of the default ask", () => {
    const automated = SCENARIOS.filter((s) => !s.manualOnly);
    expect(automated.length).toBeGreaterThan(10);
    expect(automated.filter((s) => !isJudged(s)).map((s) => s.id)).toEqual([
      "keyboard",
      "a11y-tree",
    ]);
    expect(automatedScenarios()).toEqual(automated.filter((s) => isJudged(s)).map((s) => s.id));
  });

  it("a new check that claims a scenario brings it back, with no list to edit", () => {
    const withKeyboard = { ...SCENARIO_OWNERS, "keyboard-focus": ownedByA11y("keyboard") };
    expect(automatedScenarios()).not.toContain("keyboard");
    expect(automatedScenarios(withKeyboard)).toContain("keyboard");
    expect(automatedScenarios(withKeyboard)).not.toContain("a11y-tree");
  });

  it("an unknown check selects no pair", () => {
    expect(SCENARIOS.filter(ownedBy("nope"))).toEqual([]);
  });
});

const ownedByA11y = (kind: "keyboard" | "tree") => (s: (typeof SCENARIOS)[number]) =>
  s.a11y === kind;
