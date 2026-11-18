import type { PanelPair } from "../engine/flows/checkout-panels.ts";
import type { CheckResult, FlowCapture, Issue, StepCapture, Viewport } from "../types/schema.ts";
import type { CheckContext } from "./index.ts";
import { unitCounts } from "./lib/counts.ts";

const NAME = "checkout-panels";
/** A gap on these rows is money the shopper expected and did not get. */
const CRITICAL_ROW = /cashback|pix|desconto|discount|cupom|total/;

function panelsOf(flow: FlowCapture): Map<string, PanelPair> {
  const out = new Map<string, PanelPair>();
  // Later steps overwrite earlier ones: the payment step shows the final state of the cart.
  for (const step of (flow.steps ?? []) as StepCapture[]) {
    const panels = (step.detail as { panels?: PanelPair[] } | undefined)?.panels;
    for (const p of panels ?? []) out.set(p.key, p);
  }
  return out;
}

const split = (v: string) => ({
  pct: v.match(/-?\d+(?:[.,]\d+)?\s*%/g)?.map((x) => x.replace(/\s/g, "")) ?? [],
  money: v.match(/-?\s*R\$\s*\d[\d.]*(?:,\d{2})?/g)?.map((x) => x.replace(/\s/g, "")) ?? [],
});

/**
 * Compares what the checkout says, row by row: one issue per label that prod shows and cand does
 * not, or shows with another value ("Pix de desconto: prod 0% · cand 5%"). The real defect: the
 * candidate's checkout lacked a cashback panel and showed another Pix percentage, and the
 * purchase journey only asked whether the checkout opened.
 *
 * Reads the `panels` the checkout flow recorded on its `reach-checkout` and `select-payment`
 * steps (the flow stops before placing the order). Percentages are always compared; amounts only
 * when both sides' subtotals agree, because two sides that seeded different products legitimately
 * total differently. A checkout hosted by the platform on both sides renders identical rows, so
 * it reports nothing. A side with no panel read is inconclusive: judging the other side alone is
 * how a missing panel and an unread page look the same.
 */
export function checkoutPanels(ctx: CheckContext): CheckResult {
  const start = Date.now();
  const isCheckout = (f: FlowCapture) => f.flow === "checkout";
  const prodFlows = ctx.prodFlows.filter(isCheckout);
  const candFlows = ctx.candFlows.filter(isCheckout);
  if (prodFlows.length === 0 && candFlows.length === 0) {
    return {
      name: NAME,
      status: "skipped",
      severity: "high",
      durationMs: Date.now() - start,
      summary: "checkout não estava no escopo do run (sem captura de flow)",
      issues: [],
    };
  }

  const issues: Issue[] = [];
  const judged: string[] = [];
  const unjudged: string[] = [];
  const viewports = new Set<Viewport>([...prodFlows, ...candFlows].map((f) => f.viewport));
  for (const viewport of viewports) {
    const unit = `checkout::${viewport}`;
    const prodFlow = prodFlows.find((f) => f.viewport === viewport);
    const candFlow = candFlows.find((f) => f.viewport === viewport);
    const prod = prodFlow ? panelsOf(prodFlow) : new Map<string, PanelPair>();
    const cand = candFlow ? panelsOf(candFlow) : new Map<string, PanelPair>();
    if (prod.size === 0 || cand.size === 0) {
      unjudged.push(unit);
      const empty = [prod.size === 0 && "prod", cand.size === 0 && "cand"].filter(Boolean).join(" e ");
      issues.push({
        id: `${NAME}:not-read:${viewport}`,
        severity: "low",
        inconclusive: true,
        category: "functional",
        check: NAME,
        page: unit,
        summary: `[${viewport}] Painéis do checkout não comparados: nenhum painel lido em ${empty}`,
        details: "The checkout flow did not reach the cart/payment step on that side, or the page showed no totals, discount or cashback row. Not a finding: judging one side alone cannot tell a missing panel from an unread page.",
      });
      continue;
    }
    judged.push(unit);
    const sameCart =
      !!prod.get("subtotal") &&
      split(prod.get("subtotal")!.value).money.join() === split(cand.get("subtotal")?.value ?? "").money.join();

    for (const [key, p] of prod) {
      const c = cand.get(key);
      const sev = CRITICAL_ROW.test(key) ? "high" : "medium";
      const base = { severity: sev, category: "functional", check: NAME, page: unit } as const;
      if (!c) {
        issues.push({
          ...base,
          id: `${NAME}:${viewport}:missing:${key}`,
          summary: `[${viewport}] Painel "${p.label}" ausente em cand (prod: ${p.value})`,
        });
        continue;
      }
      const a = split(p.value);
      const b = split(c.value);
      const pctDiffers = a.pct.join() !== b.pct.join();
      const moneyDiffers = sameCart && a.money.join() !== b.money.join();
      if (pctDiffers || moneyDiffers)
        issues.push({
          ...base,
          id: `${NAME}:${viewport}:value:${key}`,
          summary: `[${viewport}] ${p.label}: prod ${p.value} · cand ${c.value}`,
          details: sameCart
            ? "Subtotals agree on both sides, so the carts match and the difference is the checkout's."
            : "Percentages compared; amounts were not (the subtotals differ, so the two sides did not seed the same cart).",
        });
    }
  }

  const live = issues.filter((i) => !i.inconclusive);
  return {
    name: NAME,
    status: live.some((i) => i.severity === "high")
      ? "fail"
      : issues.length > 0 || judged.length === 0
        ? "warn"
        : "pass",
    severity: "high",
    durationMs: Date.now() - start,
    summary: `${live.length} divergência(s) nos painéis do checkout, ${judged.length} viewport(s) comparado(s)`,
    issues,
    ...unitCounts({ unit: "checkout-viewport", judged, unjudged, issues }),
  };
}
