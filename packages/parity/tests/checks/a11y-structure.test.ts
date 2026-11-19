import { describe, expect, it } from "vitest";
import { a11yStructure, headingJumps, readA11yStructure } from "../../src/checks/a11y-structure.ts";
import { makeContext } from "../helpers/make-context.ts";
import { makePairedPages } from "../helpers/make-page-capture.ts";

const doc = (
  o: { title?: string; h1?: string; extra?: string; main?: string; names?: string[] } = {},
) =>
  `<html><body><header><nav><a href="/a">${o.names?.[0] ?? "Camisetas"}</a></nav></header>
<${o.main ?? "main"}>${o.h1 ?? `<h1>${o.title ?? "Camiseta azul"}</h1>`}<h2>${o.names?.[1] ?? "Detalhes"}</h2>
<button>Comprar</button>${o.extra ?? ""}</${o.main ?? "main"}><footer><a href="/f">Ajuda</a></footer></body></html>`;

const run = (prodHtml: string, candHtml: string, candUrl?: string) => {
  const { prod, cand } = makePairedPages({
    prodHtml,
    candHtml,
    candOver: candUrl ? { url: candUrl, finalUrl: candUrl } : {},
  });
  return a11yStructure(makeContext({ prodPages: [prod], candPages: [cand] }));
};

describe("a11y-structure", () => {
  it("FALSE POSITIVE: same structure with different product names and link text is clean", () => {
    const r = run(
      doc({ title: "Camiseta azul", names: ["Moda", "Descrição"] }),
      doc({ title: "Tênis preto", names: ["Calçados", "Especificações"] }),
    );
    expect(r.issues).toEqual([]);
    expect(r).toMatchObject({ status: "pass", compared: 1, passed: 1 });
  });

  it("cand missing h1 is high", () => {
    const r = run(doc(), doc({ h1: '<div class="title">Camiseta azul</div>' }));
    expect(r.issues.map((i) => i.id)).toContain("a11y-structure:h1-missing:/::mobile");
    expect(r.status).toBe("fail");
  });

  it("cand missing main landmark is high; a landmark only cand has is low", () => {
    const r = run(doc(), doc({ main: "div", extra: "<aside>x</aside>" }));
    const sev = (frag: string) => r.issues.find((i) => i.id.includes(frag))?.severity;
    expect(sev("landmark-missing:main")).toBe("high");
    expect(sev("landmark-extra:complementary")).toBe("low");
  });

  it("heading-level jump that prod does not have is flagged; one prod has too is not", () => {
    const jumpy = doc({ extra: "<h4>Frete</h4>" });
    expect(run(doc(), jumpy).issues.map((i) => i.id)).toContain(
      "a11y-structure:heading-jumps:/::mobile",
    );
    expect(run(jumpy, jumpy).issues).toEqual([]);
  });

  it("positive tabindex in main on cand only is a tab-order finding", () => {
    const r = run(doc(), doc({ extra: '<a href="/x" tabindex="3">x</a>' }));
    expect(r.issues.map((i) => i.id)).toContain("a11y-structure:tab-order:/::mobile");
  });

  it("cand dialog with aria-modal and no role=dialog is flagged; <dialog> and role=dialog are not", () => {
    const bad = run(doc(), doc({ extra: '<div aria-modal="true" aria-label="Carrinho">c</div>' }));
    expect(bad.issues.map((i) => i.id)).toContain("a11y-structure:dialog-no-role:/::mobile");
    const ok =
      '<div role="dialog" aria-modal="true" aria-label="Carrinho">c</div><dialog aria-modal="true" aria-label="x">y</dialog>';
    expect(run(doc({ extra: ok }), doc({ extra: ok })).issues).toEqual([]);
  });

  it("a localhost cand that renders client-side is inconclusive, not a finding", () => {
    const r = run(doc(), doc({ h1: "<p>x</p>" }), "http://localhost:3000/");
    expect(r.issues.length).toBeGreaterThan(0);
    expect(r.issues.every((i) => i.inconclusive)).toBe(true);
    expect(r.status).toBe("warn");
    expect(r).toMatchObject({ compared: 0, inconclusive: 1 });
  });

  it("an unrendered cand is inconclusive, never fifty missing landmarks", () => {
    const r = run(doc(), "<html><body></body></html>");
    expect(r.issues).toHaveLength(1);
    expect(r.issues[0]).toMatchObject({ inconclusive: true });
    expect(r).toMatchObject({ compared: 0, inconclusive: 1 });
  });

  it("no paired page is skipped, never a pass", () => {
    expect(a11yStructure(makeContext({})).status).toBe("skipped");
  });

  it("reader floors: it sees what the fixture contains", () => {
    const s = readA11yStructure(doc({ extra: '<dialog aria-label="d">x</dialog>' }));
    expect(s.headings).toEqual([1, 2]);
    expect(s.landmarks).toMatchObject({ main: 1, banner: 1, contentinfo: 1, navigation: 1 });
    expect(s.focusables).toBeGreaterThanOrEqual(3);
    expect(headingJumps([1, 2, 4, 3, 6])).toBe(2);
  });
});
