import { describe, expect, it } from "vitest";
import type { CheckContext } from "../../src/checks/index.ts";
import { PJ_STEP_LABELS } from "../../src/checks/lib/step-names.ts";
import { purchaseJourneyFlow } from "../../src/checks/purchase-journey-flow.ts";
import type { FlowCapture, ParityIgnore, ParityRc, StepCapture } from "../../src/types/schema.ts";

function step(name: string, status: StepCapture["status"], note?: string): StepCapture {
  return {
    step: 1,
    name,
    side: "prod",
    viewport: "mobile",
    status,
    durationMs: 100,
    screenshotPath: "",
    note,
  };
}

function flow(side: "prod" | "cand", steps: StepCapture[]): FlowCapture {
  return {
    flow: "purchase-journey",
    side,
    viewport: "mobile",
    pages: [],
    steps: steps.map((s) => ({ ...s, side })),
    totalDurationMs: 1000,
  };
}

// The whole journey, every step ok. Fixtures that only list a few steps used to
// pass because the steps they left out were never looked at — which is exactly
// how a run that stopped at add-to-cart on both sides read as a pass.
const JOURNEY = Object.keys(PJ_STEP_LABELS);
function journey(overrides: Record<string, StepCapture["status"]> = {}): StepCapture[] {
  return JOURNEY.map((n) => step(n, overrides[n] ?? "ok"));
}

const RC: ParityRc = { cep: "01310-100", selectors: {}, skipSteps: [] };
const IGNORE: ParityIgnore = {
  ignoreRequestPatterns: [],
  ignoreConsolePatterns: [],
  ignoreMetaKeys: [],
};

function ctx(prod: FlowCapture[], cand: FlowCapture[]): CheckContext {
  return {
    prodPages: [],
    candPages: [],
    prodFlows: prod,
    candFlows: cand,
    rc: RC,
    ignore: IGNORE,
    outDir: "/tmp",
    viewports: ["mobile"],
  };
}

describe("purchaseJourneyFlow check", () => {
  it("passa quando todos os steps casam", () => {
    expect(JOURNEY.length).toBe(9);
    const r = purchaseJourneyFlow(ctx([flow("prod", journey())], [flow("cand", journey())]));
    expect(r.status).toBe("pass");
    expect(r.issues).toHaveLength(0);
    expect(r.data?.comparedSteps).toBe(9);
  });

  it("falha simétrica em open-minicart é inconclusiva, nunca pass (store-d: 18 steps, 0 falhas, PASS)", () => {
    // The real run: steps 1–6 ok on both sides (add-to-cart a false ok), then
    // open-minicart failed on both and the flow returned — go-checkout never ran.
    const stopped = journey({ "open-minicart": "failed" }).filter(
      (s) => !["shipping-calc-cart", "go-checkout"].includes(s.name),
    );
    const r = purchaseJourneyFlow(ctx([flow("prod", stopped)], [flow("cand", stopped)]));
    expect(r.status).not.toBe("pass");
    const inc = r.issues.filter((i) => i.inconclusive);
    expect(inc).toHaveLength(1);
    expect(inc[0]!.id).toBe("pj:mobile:uncompared");
    expect(inc[0]!.summary).toMatch(/Abrir minicart.*Ir para checkout/);
    expect(r.summary).toMatch(/^inconclusivo/);
    expect(r.data?.comparedSteps).toBe(6);
  });

  it("nada comparado (home falhou nos dois lados) → inconclusivo com 0 steps comparados", () => {
    const both = [step("visit-home", "failed")];
    const r = purchaseJourneyFlow(ctx([flow("prod", both)], [flow("cand", both)]));
    expect(r.status).not.toBe("pass");
    expect(r.data?.comparedSteps).toBe(0);
    expect(r.issues.some((i) => i.inconclusive && i.id === "pj:mobile:uncompared")).toBe(true);
  });

  it("vira critical quando step crítico falha em cand mas passa em prod", () => {
    const prod = [step("visit-home", "ok"), step("add-to-cart", "ok")];
    const cand = [step("visit-home", "ok"), step("add-to-cart", "failed")];
    const r = purchaseJourneyFlow(ctx([flow("prod", prod)], [flow("cand", cand)]));
    expect(r.status).toBe("fail");
    expect(r.issues.some((i) => i.severity === "critical")).toBe(true);
  });

  it("aponta skipped assimétrico como regressão", () => {
    const prod = journey();
    const cand = journey({ "shipping-calc-pdp": "skipped" });
    const r = purchaseJourneyFlow(ctx([flow("prod", prod)], [flow("cand", cand)]));
    expect(r.issues).toHaveLength(1);
    expect(r.issues[0]!.summary).toMatch(/pulou em cand/);
  });

  it("aceita skip simétrico sem reportar", () => {
    const both = journey({ "shipping-calc-pdp": "skipped" });
    const r = purchaseJourneyFlow(ctx([flow("prod", both)], [flow("cand", both)]));
    expect(r.issues).toHaveLength(0);
    expect(r.status).toBe("pass");
  });

  it("#12: prod skipped (--accept-prod-quirks) + cand ok → par neutro, sem regressão", () => {
    // Após o root fix de #12, o flag --accept-prod-quirks demove prod-side
    // failures pra `skipped`. O check purchase-journey-flow não deve marcar
    // isso como regressão — a divergência REAL (se houver) será emitida
    // pelo check separado cart-reveal-mode-divergence.
    const prod = journey({
      "open-minicart": "skipped",
      "shipping-calc-cart": "skipped",
      "go-checkout": "skipped",
    });
    const cand = journey();
    const r = purchaseJourneyFlow(ctx([flow("prod", prod)], [flow("cand", cand)]));
    expect(r.issues).toHaveLength(0);
    expect(r.status).toBe("pass");
  });

  // ---------- Regressões anti silent-pass (issue: home quebrada com check pass) ----------

  it("skipa (não pass) quando purchase-journey nem foi requisitada no run", () => {
    // Nenhum dos lados produziu captura — o flow não estava no --flows
    const r = purchaseJourneyFlow(ctx([], []));
    expect(r.status).toBe("skipped");
    expect(r.issues).toHaveLength(0);
  });

  it("falha com critical quando cand não produziu captura mas prod sim", () => {
    // Home cand não hidratou, IntersectionObserver/Lazy/_serverFn quebrado,
    // selectors não acharam nada → cand não emite FlowCapture
    const prod = [step("visit-home", "ok"), step("add-to-cart", "ok")];
    const r = purchaseJourneyFlow(ctx([flow("prod", prod)], []));
    expect(r.status).toBe("fail");
    expect(r.issues.some((i) => i.severity === "critical" && /missing-cand/.test(i.id))).toBe(true);
  });

  // ---------- Single-site mode (`parity e2e`, issue #141) ----------

  it("single-site: prod vazio + cand ok → pass, sem issue de missing-prod", () => {
    // `parity e2e` só popula o slot cand. Sem baseline prod, a jornada é
    // avaliada por si só — não deve emitir o antigo "missing-prod" comparativo.
    const cand = [step("visit-home", "ok"), step("add-to-cart", "ok"), step("go-checkout", "ok")];
    const r = purchaseJourneyFlow(ctx([], [flow("cand", cand)]));
    expect(r.status).toBe("pass");
    expect(r.issues).toHaveLength(0);
    expect(r.issues.some((i) => /missing-prod/.test(i.id))).toBe(false);
  });

  it("single-site: step crítico que falha → fail critical", () => {
    const cand = [step("visit-home", "ok"), step("add-to-cart", "failed", "buy button não encontrado")];
    const r = purchaseJourneyFlow(ctx([], [flow("cand", cand)]));
    expect(r.status).toBe("fail");
    expect(
      r.issues.some((i) => i.severity === "critical" && /add-to-cart:failed/.test(i.id)),
    ).toBe(true);
  });

  it("single-site: step crítico pulado → fail (jornada não completou)", () => {
    const cand = [step("visit-home", "ok"), step("go-checkout", "skipped", "checkout button não encontrado")];
    const r = purchaseJourneyFlow(ctx([], [flow("cand", cand)]));
    expect(r.status).toBe("fail");
    expect(r.issues.some((i) => i.severity === "critical" && /go-checkout:skipped/.test(i.id))).toBe(
      true,
    );
  });

  it("single-site: skip de step NÃO crítico não reporta", () => {
    // shipping-calc-pdp é opcional (single-SKU / sem calculadora de frete).
    const cand = [step("visit-home", "ok"), step("shipping-calc-pdp", "skipped", "no CEP input")];
    const r = purchaseJourneyFlow(ctx([], [flow("cand", cand)]));
    expect(r.status).toBe("pass");
    expect(r.issues).toHaveLength(0);
  });

  it("falha com critical quando flow requisitada mas com 0 steps em ambos os lados", () => {
    // Capturas existem mas vazias — não há nada comparável, status não pode ser pass
    const r = purchaseJourneyFlow(ctx([flow("prod", [])], [flow("cand", [])]));
    expect(r.status).toBe("fail");
    expect(r.issues.some((i) => i.id === "pj:zero-steps-evaluated")).toBe(true);
  });
});
