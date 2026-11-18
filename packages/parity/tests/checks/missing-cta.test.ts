import { describe, expect, it } from "vitest";
import { listCtas, missingCta } from "../../src/checks/missing-cta.ts";
import { makeContext } from "../helpers/make-context.ts";
import { makePairedPages } from "../helpers/make-page-capture.ts";

const page = (body: string) =>
  `<html><body><header><button>Entrar</button></header><main>${body}</main></body></html>`;
const BUY = `<button id="buy">Comprar</button>`;
const run = (prodBody: string, candBody: string, viewport: "mobile" | "desktop" = "desktop") => {
  const { prod, cand } = makePairedPages({
    url: "https://example.com/p/produto-1/p",
    viewport,
    prodHtml: page(prodBody),
    candHtml: page(candBody),
  });
  return missingCta(makeContext({ prodPages: [prod], candPages: [cand], viewports: [viewport] }));
};

describe("missing-cta", () => {
  it("names a prod CTA cand lacks as its own issue", () => {
    const r = run(`${BUY}<button>Como fica em mim?</button>`, BUY);
    expect(r.status).toBe("warn");
    expect(r.issues).toHaveLength(1);
    expect(r.issues[0]).toMatchObject({
      severity: "medium",
      summary: expect.stringContaining("CTA 'Como fica em mim?' missing on cand"),
    });
    expect(r).toMatchObject({ compared: 1, passed: 0 });
  });

  it("a missing buy CTA is high", () => {
    const r = run(
      `${BUY}<button>Guardar tudo</button>`,
      "<button>Guardar tudo</button><button>Ver detalhes</button>",
    );
    // "Comprar" has no buy-intent counterpart on cand
    expect(r.issues.find((i) => i.summary.includes("'Comprar'"))?.severity).toBe("high");
    expect(r.status).toBe("fail");
  });

  it("FALSE POSITIVE: a renamed-but-equivalent CTA is not missing", () => {
    const r = run(
      "<button>Comprar</button><button>Tabela de medidas</button>",
      "<button>Adicionar à sacola</button><button>Guia de medidas</button>",
    );
    expect(r.issues).toEqual([]);
    expect(r).toMatchObject({ compared: 1, passed: 1 });
  });

  it("FALSE POSITIVE: a CTA hidden at the viewport on both sides is on neither list", () => {
    const hidden = `<button class="hidden md:block">Como fica em mim?</button><button hidden>Outra</button>`;
    expect(run(`${BUY}${hidden}`, BUY, "mobile").issues).toEqual([]);
    expect(listCtas(page(`${BUY}${hidden}`), "mobile").map((c) => c.text)).toEqual(["Comprar"]);
    // same markup at desktop: md:block shows it, so it IS a CTA there
    expect(listCtas(page(hidden), "desktop").map((c) => c.text)).toEqual(["Como fica em mim?"]);
  });

  it("hidden on cand only, visible on prod: the CTA is missing where the user is", () => {
    const r = run(
      `${BUY}<button>Como fica em mim?</button>`,
      `${BUY}<button style="display: none">Como fica em mim?</button>`,
    );
    expect(r.issues).toHaveLength(1);
  });

  it("FALSE POSITIVE: cookie banner, chat widget, carousel dots and header buttons are noise", () => {
    const noise = `<div id="cookie-banner"><button>Aceitar todos</button></div><div class="chat-widget"><button>Fale conosco agora</button></div><div class="swiper-pagination"><button>Ir para o slide</button><button>3</button></div><button>Próximo</button>`;
    const r = run(`${BUY}${noise}`, BUY);
    expect(r.issues).toEqual([]);
    expect(listCtas(page(`${BUY}${noise}`), "desktop")).toHaveLength(1);
  });

  it("plain catalog links are not CTAs; button-styled links are", () => {
    const c = listCtas(
      page(
        `<a href="/p/x">Camiseta azul</a><a class="btn btn-primary" href="/checkout">Finalizar pedido</a>`,
      ),
      "desktop",
    );
    expect(c.map((x) => x.text)).toEqual(["Finalizar pedido"]);
  });

  it("a cand that listed no button is inconclusive, not fifty missing CTAs", () => {
    const r = run(`${BUY}<button>Como fica em mim?</button>`, "<p>carregando</p>");
    expect(r.issues).toHaveLength(1);
    expect(r.issues[0]).toMatchObject({ inconclusive: true });
    expect(r).toMatchObject({ compared: 0, inconclusive: 1 });
    expect(r.status).toBe("warn");
  });

  it("floor: nothing to pair is never a pass", () => {
    const r = missingCta(makeContext());
    expect(r.status).toBe("warn");
    expect(r.compared).toBe(0);
  });

  it("caps the per-page list and says how many were left out", () => {
    const many = Array.from(
      { length: 20 },
      (_, i) => `<button>Ação especial ${"abcdefghijklmnopqrst"[i]}${"x".repeat(i)}</button>`,
    ).join("");
    const r = run(`${BUY}${many}`, BUY);
    expect(r.issues.filter((i) => !i.id.includes("overflow"))).toHaveLength(15);
    expect(r.issues.some((i) => i.id.includes("overflow"))).toBe(true);
  });
});
