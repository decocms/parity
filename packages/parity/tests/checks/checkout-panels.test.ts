import { describe, expect, it } from "vitest";
import { checkoutPanels } from "../../src/checks/checkout-panels.ts";
import { parsePanels } from "../../src/engine/flows/checkout-panels.ts";
import type { FlowCapture } from "../../src/types/schema.ts";
import { makeContext } from "../helpers/make-context.ts";

const TEXT = (pix: string, extra = "") => `Resumo do pedido
Camiseta Azul M
R$ 100,00
Subtotal
R$ 100,00
Frete
R$ 15,00
${extra}Pix ${pix} de desconto
Total
R$ 110,00`;

const flow = (side: "prod" | "cand", text: string, viewport: "mobile" | "desktop" = "desktop"): FlowCapture => ({
  flow: "checkout",
  side,
  viewport,
  pages: [],
  totalDurationMs: 1,
  steps: [
    {
      step: 2,
      name: "reach-checkout",
      side,
      viewport,
      status: "ok",
      durationMs: 1,
      screenshotPath: "",
      detail: { verdict: "ok", panels: parsePanels(text) },
    },
  ],
});
const run = (prodText: string, candText: string) =>
  checkoutPanels(
    makeContext({ prodFlows: [flow("prod", prodText)], candFlows: [flow("cand", candText)], viewports: ["desktop"] }),
  );

describe("parsePanels", () => {
  it("reads label/value on one line and across two, ignoring product rows", () => {
    const p = parsePanels(TEXT("5%"));
    const by = Object.fromEntries(p.map((x) => [x.key, x.value]));
    expect(by).toMatchObject({ subtotal: "R$ 100,00", frete: "R$ 15,00", "pix de desconto": "5%", total: "R$ 110,00" });
    expect(p.some((x) => /camiseta/i.test(x.label))).toBe(false);
  });
});

describe("checkout-panels", () => {
  it("reports a differing Pix percentage as one issue, with both values", () => {
    const r = run(TEXT("0%"), TEXT("5%"));
    expect(r.status).toBe("fail");
    expect(r.issues).toHaveLength(1);
    expect(r.issues[0]?.summary).toContain("prod 0% · cand 5%");
    expect(r).toMatchObject({ compared: 1, passed: 0 });
  });

  it("reports a panel prod has and cand lacks (cashback), one issue per label", () => {
    const r = run(TEXT("5%", "Cashback\nR$ 12,00\n"), TEXT("5%"));
    expect(r.issues).toHaveLength(1);
    expect(r.issues[0]).toMatchObject({ severity: "high", summary: expect.stringContaining('Painel "Cashback" ausente em cand') });
  });

  it("FALSE POSITIVE: a platform checkout with identical markup on both sides is clean", () => {
    const r = run(TEXT("5%"), TEXT("5%"));
    expect(r.issues).toEqual([]);
    expect(r).toMatchObject({ status: "pass", compared: 1, passed: 1 });
  });

  it("FALSE POSITIVE: different seeded products total differently, amounts are not compared", () => {
    const other = TEXT("5%").replace(/R\$ 100,00/g, "R$ 80,00").replace("R$ 110,00", "R$ 90,00");
    expect(run(TEXT("5%"), other).issues).toEqual([]);
  });

  it("same cart, different total: the amount difference is reported", () => {
    const r = run(TEXT("5%"), TEXT("5%").replace("R$ 110,00", "R$ 125,00"));
    expect(r.issues.map((i) => i.summary).join()).toContain("prod R$ 110,00 · cand R$ 125,00");
  });

  it("a side with no panel read is inconclusive, never a missing panel and never a pass", () => {
    const r = run(TEXT("5%"), "Carregando...");
    expect(r.issues).toHaveLength(1);
    expect(r.issues[0]).toMatchObject({ inconclusive: true });
    expect(r).toMatchObject({ status: "warn", compared: 0, inconclusive: 1 });
  });

  it("floor: no checkout flow in the run is skipped", () => {
    expect(checkoutPanels(makeContext()).status).toBe("skipped");
  });
});
