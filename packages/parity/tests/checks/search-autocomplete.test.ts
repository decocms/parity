import { describe, expect, it } from "vitest";
import { searchAutocomplete } from "../../src/checks/search-autocomplete.ts";
import type { FlowCapture, StepCapture } from "../../src/types/schema.ts";
import { makeContext } from "../helpers/make-context.ts";

function autocompleteStep(side: "prod" | "cand", suggestionCount: number): StepCapture {
  return {
    step: 3,
    name: "type-and-autocomplete",
    side,
    viewport: "mobile",
    status: "ok",
    durationMs: 100,
    screenshotPath: "",
    searchValidation: {
      term: "camisa",
      mode: "autocomplete",
      suggestionCount,
    },
  };
}

function reactiveStep(side: "prod" | "cand", before: string[], after: string[]): StepCapture {
  const s = autocompleteStep(side, after.length);
  s.searchValidation = {
    ...s.searchValidation!,
    panelBefore: before,
    panelAfter: after,
    panelReacted: after.length > 0 && after.some((t) => !before.includes(t)),
  };
  return s;
}

function flow(side: "prod" | "cand", step: StepCapture): FlowCapture {
  return {
    flow: "search",
    side,
    viewport: "mobile",
    pages: [],
    steps: [step],
    totalDurationMs: 1000,
  };
}

describe("searchAutocomplete", () => {
  it("passa quando ambos têm autocomplete com sugestões", () => {
    const r = searchAutocomplete(
      makeContext({
        prodFlows: [flow("prod", autocompleteStep("prod", 5))],
        candFlows: [flow("cand", autocompleteStep("cand", 6))],
      }),
    );
    expect(r.status).toBe("pass");
  });

  it("high quando prod tem autocomplete e cand tem 0", () => {
    const r = searchAutocomplete(
      makeContext({
        prodFlows: [flow("prod", autocompleteStep("prod", 5))],
        candFlows: [flow("cand", autocompleteStep("cand", 0))],
      }),
    );
    expect(r.issues.some((i) => i.severity === "high")).toBe(true);
  });

  it("medium quando count diverge >50%", () => {
    const r = searchAutocomplete(
      makeContext({
        prodFlows: [flow("prod", autocompleteStep("prod", 10))],
        candFlows: [flow("cand", autocompleteStep("cand", 3))],
      }),
    );
    expect(r.issues.some((i) => i.severity === "medium")).toBe(true);
  });

  it("single-site: medium quando autocomplete não retornou sugestões", () => {
    const r = searchAutocomplete(
      makeContext({
        candFlows: [flow("cand", autocompleteStep("cand", 0))],
      }),
    );
    expect(r.issues.some((i) => i.severity === "medium")).toBe(true);
  });

  it("high quando a lista estática não muda ao digitar em cand mas muda em prod", () => {
    const staticList = ["fone", "camisa", "tênis"];
    const r = searchAutocomplete(
      makeContext({
        prodFlows: [
          flow("prod", reactiveStep("prod", staticList, ["carbon azul", "carbon preto", "carbon"])),
        ],
        candFlows: [flow("cand", reactiveStep("cand", staticList, staticList))],
      }),
    );
    expect(r.issues.map((i) => i.id)).toEqual(["search-autocomplete:mobile:no-reaction"]);
    expect(r.issues[0]?.severity).toBe("high");
  });

  it("falso positivo: painel vazio antes e preenchido depois nos dois lados não gera achado", () => {
    const r = searchAutocomplete(
      makeContext({
        prodFlows: [flow("prod", reactiveStep("prod", [], ["carbon a", "carbon b", "carbon c"]))],
        candFlows: [flow("cand", reactiveStep("cand", [], ["carbon x", "carbon y", "carbon z"]))],
      }),
    );
    expect(r.issues).toEqual([]);
  });

  it("sem painel em nenhum dos lados: comportamento inalterado", () => {
    const r = searchAutocomplete(
      makeContext({
        prodFlows: [flow("prod", reactiveStep("prod", [], []))],
        candFlows: [flow("cand", reactiveStep("cand", [], []))],
      }),
    );
    expect(r.issues).toEqual([]);
  });

  it("gravação antiga sem campos novos: só a contagem decide (sem achado de reação)", () => {
    const r = searchAutocomplete(
      makeContext({
        prodFlows: [flow("prod", autocompleteStep("prod", 5))],
        candFlows: [flow("cand", autocompleteStep("cand", 5))],
      }),
    );
    expect(r.issues).toEqual([]);
  });
});
