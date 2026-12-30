import { describe, expect, it } from "vitest";
import { sectionOrderParity } from "../../src/checks/section-order-parity.ts";
import { makeContext } from "../helpers/make-context.ts";
import { makePairedPages } from "../helpers/make-page-capture.ts";

const html = (...sections: string[]) =>
  `<html><body>${sections.map((s) => `<section data-section="${s}">x</section>`).join("")}<main>x</main></body></html>`;

function run(...pages: [prod: string, cand: string][]) {
  const pairs = pages.map(([prodHtml, candHtml], i) =>
    makePairedPages({ url: `https://example.com/p${i}`, prodHtml, candHtml }),
  );
  return sectionOrderParity(
    makeContext({ prodPages: pairs.map((p) => p.prod), candPages: pairs.map((p) => p.cand) }),
  );
}

describe("sectionOrderParity", () => {
  it("no data-section on a side: nothing compared, skipped", () => {
    for (const r of [run([html(), html()]), run([html("a", "b"), html()])]) {
      expect(r.status).toBe("skipped");
      expect(r.summary).toMatch(/^nothing compared/);
    }
  });

  it("false positive: same sections in the same order is a pass", () => {
    const r = run([html("a", "b"), html("a", "b")]);
    expect(r.status).toBe("pass");
    expect(r.summary).not.toMatch(/ of /);
  });

  it("only some pairs comparable: judges those and says how many", () => {
    const r = run([html("a", "b"), html("a", "b")], [html(), html()]);
    expect(r.status).toBe("pass");
    expect(r.summary).toMatch(/1 of 2 page pair/);
  });

  it("floor: a reorder still warns", () => {
    expect(run([html("a", "b"), html("b", "a")]).status).toBe("warn");
  });
});
