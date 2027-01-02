import { type Browser, chromium } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type MatchedRule, traceLoadedPage, withWinners } from "../../src/commands/css-trace.ts";

const rule = (
  selector: string,
  props: Array<[string, string, boolean?]>,
  inherited?: number,
): MatchedRule => ({
  source: "app.css",
  selector,
  properties: props.map(([name, value, important]) => ({
    name,
    value,
    important: important === true,
  })),
  ...(inherited !== undefined ? { inheritedFromDistance: inherited } : {}),
});
const result = (rules: MatchedRule[], computed: Record<string, string> = {}) => ({
  url: "https://example.com/",
  selector: ".card",
  found: true,
  computed,
  rules,
});

describe("withWinners", () => {
  it("names, per property the element declares, the rule that wins it", () => {
    const r = withWinners(
      result([
        rule(".card", [
          ["color", "red"],
          ["padding", "4px"],
        ]),
        rule(".card.big", [["padding", "8px"]]),
        rule(".theme .card", [["color", "blue", true]]),
        rule("body", [["font-size", "14px"]], 1),
      ]),
    );
    expect(Object.keys(r.winners ?? {})).toEqual(["color", "padding"]);
    expect(r.winners?.color).toMatchObject({ value: "blue", important: true, index: 2 });
    expect(r.winners?.padding).toMatchObject({ value: "8px", index: 1 });
  });

  it("a filtered property no rule here declares is said, never given a winner", () => {
    const r = withWinners(
      result([rule(".card", [["color", "red"]])], { margin: "0px" }),
      "margin,color",
    );
    expect(r.winners).toEqual({ margin: null, color: expect.objectContaining({ value: "red" }) });
    expect(withWinners({ ...result([]), found: false }).winners).toBeUndefined();
  });
});

describe("traceLoadedPage in a browser", () => {
  let browser: Browser;
  beforeAll(async () => {
    browser = await chromium.launch({ headless: true });
  });
  afterAll(async () => {
    await browser?.close();
  });

  it("reads the style attribute after the rules it overrides, and the winner says so", async () => {
    const page = await browser.newPage();
    try {
      await page.setContent(
        `<style>.card { color: red; padding: 4px } .card.big { padding: 8px !important }</style>
         <div class="card big" style="color: green; padding: 1px">x</div>`,
      );
      const t = withWinners(await traceLoadedPage(page, page.url(), ".card"), "color,padding-top");
      const mine = t.rules.filter((r) => r.source !== "user-agent");
      expect(mine.length).toBeGreaterThanOrEqual(3);
      // After the element's own rules; its ancestors' come after it.
      expect(t.rules.filter((r) => r.inheritedFromDistance === undefined).at(-1)?.source).toBe(
        "style attribute",
      );
      // Inline beats a rule of the same importance; a rule's !important beats inline.
      expect(t.winners?.color).toMatchObject({ value: "green", source: "style attribute" });
      expect(t.winners?.["padding-top"]).toMatchObject({ value: "8px", important: true });
      expect(t.computed.color).toBe("rgb(0, 128, 0)");
    } finally {
      await page.close();
    }
  });
});
