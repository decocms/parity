import { describe, expect, it } from "vitest";
import type { CellState, ScenarioCell } from "../../../cockpit/src/lib/hub.ts";
import { plainReason, testOneAsk, verdictOf } from "../../../cockpit/src/lib/scenario-verdict.ts";

const cell = (state: CellState, reason?: string): ScenarioCell => ({
  state,
  findings: [],
  ...(reason ? { reason } : {}),
});

describe("the Cenários screen's four states", () => {
  it("says igual only for a cell judged clean; every hole is não deu para julgar; unasked is não rodado", () => {
    const states: CellState[] = ["pass", "fail", "warn", "inconclusive", "not-measured"];
    expect(states.map((s) => verdictOf(true, cell(s)))).toEqual([
      "same",
      "different",
      "different",
      "unjudged",
      "unjudged",
    ]);
    // False positives: a green cell of a scenario the pass did not ask for, or no cell at all, is never igual.
    expect(verdictOf(false, cell("pass"))).toBe("not-run");
    expect(verdictOf(true, undefined)).toBe("unjudged");
  });

  it("says the checks' English reasons plainly, and an unknown one as unreadable, never as fine", () => {
    expect(plainReason("returning-visit: cand stored nothing on the first visit")).toMatch(
      /primeira visita/,
    );
    expect(plainReason("scenario not applied: CDP")).toMatch(/condição do cenário/);
    expect(plainReason("page never answered")).toBe("a página não respondeu");
    expect(plainReason("page.goto: Timeout 120000ms exceeded")).toMatch(/tempo limite/);
    expect(plainReason("não capturado na prod")).toBe("não capturado na prod");
    expect(plainReason("só a abertura da página foi verificada: x")).toBe(
      "só a abertura da página foi verificada: x",
    );
    expect(plainReason("something new")).toBe("o resultado não pôde ser lido");
    expect(plainReason(undefined)).toBe("");
  });
});

describe("Testar só este", () => {
  it("asks for the page on screen, and for the milestone only when no page is shown", () => {
    expect(testOneAsk("slow-3g", "/p/x::mobile")).toEqual({
      ...{ kind: "scenarios", scope: "page", page: "/p/x" },
      scenarios: ["slow-3g"],
    });
    // A path with no viewport suffix is the path itself.
    expect(testOneAsk("slow-3g", "/")).toMatchObject({ scope: "page", page: "/" });
    expect(testOneAsk("slow-3g", null)).toEqual({
      ...{ kind: "scenarios", scope: "milestone" },
      scenarios: ["slow-3g"],
    });
  });
});
