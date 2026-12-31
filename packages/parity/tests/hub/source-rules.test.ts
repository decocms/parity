import { describe, expect, it } from "vitest";
import { promptFor } from "../../src/hub/page-loop-steps.ts";

type Prompt = Parameters<typeof promptFor>;

const NAV = "## Links navigate as recorded";
const RENDER = "## Sections render where production renders them";
const MARKUP = "## The HTML keeps production's structure";

const component = (name: string, mode?: string) => ({
  ...{ name, role: name, scope: "page", origin: "both", status: "done", file: null },
  ...(mode ? { rendering: { mode } } : {}),
});
const PLAN = {
  url: "https://shop.example.com",
  pages: [
    { path: "/", kind: "home", components: ["Hero", "shelf"] },
    {
      ...{ path: "/p/one", kind: "pdp", template: "/p/*" },
      navigation: { mode: "reload", reason: "as production" },
    },
  ],
  components: [
    component("Hero", "server"),
    { ...component("ProductShelf", "deferred"), liveName: "shelf" },
    component("Faq", "server"),
  ],
};

function prompt(over: { agent?: string; contract?: object; card?: string; plan?: object } = {}) {
  const card = { id: "C-1", component: over.card };
  const d = {
    ...{ do: "dispatch", agent: over.agent ?? "fixer", page: "/", round: 0, attempt: 1 },
    ...{ cards: ["C-1"], refs: [], reason: "x", facts: {} },
  };
  const x = {
    ...{ dir: "/nowhere", plan: over.plan ?? PLAN, page: "/", cards: [card], rows: [], events: [] },
    ...{ branch: "b", state: { autonomy: { contract: over.contract } } },
  };
  return promptFor(d as unknown as Prompt[0], x as unknown as Prompt[1]);
}

describe("what a fixer is told about the source", () => {
  it("has the recorded navigation of every route and the rendering of the card's section", () => {
    const p = prompt({ card: "Hero" });
    expect(p).toContain(NAV);
    expect(p).toContain("- /p/*: reload");
    expect(p).toContain(RENDER);
    expect(p).toContain('- Hero: {"mode":"server"}');
    expect(p).not.toContain("ProductShelf");
  });

  it("has every section of the page when the card names none", () => {
    const p = prompt();
    expect(p).toContain('- Hero: {"mode":"server"}');
    expect(p).toContain('- ProductShelf: {"mode":"deferred"}');
    expect(p).not.toContain("- Faq:");
  });

  it("has only what the contract keeps, and only the agent that writes code has it", () => {
    const free = prompt({ contract: { rendering: "free" } });
    expect([free.includes(NAV), free.includes(RENDER)]).toEqual([true, false]);
    const decide = prompt({ contract: { navigation: "decide" } });
    expect([decide.includes(NAV), decide.includes(RENDER)]).toEqual([false, true]);
    const reviewer = prompt({ agent: "reviewer" });
    expect([reviewer.includes(NAV), reviewer.includes(RENDER)]).toEqual([false, false]);
  });

  it("keeps production's HTML structure only when the contract asks, as an aim that adds no code", () => {
    expect(prompt().includes(MARKUP)).toBe(false);
    expect(prompt({ contract: { markup: "free" } }).includes(MARKUP)).toBe(false);
    const kept = prompt({ contract: { markup: "as-source" } });
    expect(kept).toContain(MARKUP);
    expect(kept).toContain(
      "Never add a script, a wrapper element or unusual code only to make the HTML match",
    );
    // Its fact is production's page, not the plan: an empty plan still carries the rule.
    const plan = { ...PLAN, pages: PLAN.pages.slice(0, 1), components: [component("Hero")] };
    expect(prompt({ plan, contract: { markup: "as-source" } }).includes(MARKUP)).toBe(true);
    expect(prompt({ agent: "reviewer", contract: { markup: "as-source" } }).includes(MARKUP)).toBe(
      false,
    );
  });

  it("has no rule when nothing is recorded", () => {
    const plan = { ...PLAN, pages: PLAN.pages.slice(0, 1), components: [component("Hero")] };
    const p = prompt({ plan });
    expect([p.includes(NAV), p.includes(RENDER)]).toEqual([false, false]);
  });
});
