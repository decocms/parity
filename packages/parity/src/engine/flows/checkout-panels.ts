/**
 * Label → value pairs of the checkout's visible panels (totals, shipping, discounts, cashback, Pix
 * percentage), read from the page's rendered text. The real defect behind it: a candidate checkout
 * lacked the cashback panel and showed another Pix discount percentage, and nothing compared what
 * the checkout SAYS. Read-only: it runs on steps that stop before the order is placed.
 */
import type { Page } from "playwright";

export interface PanelPair {
  /** Normalised key (lowercase, no accents, no digits). What two sides are paired on. */
  key: string;
  /** The label as the page wrote it. */
  label: string;
  /** Amounts and percentages on the row, as written, space-normalised. */
  value: string;
}

/**
 * Only rows about money the shopper is told about. Product names and their prices are the cart's
 * content, which differs when the two sides seeded different products: not a panel.
 */
const PANEL_LABEL =
  /subtotal|total|frete|entrega|desconto|cashback|pix|cupom|juros|parcel|taxa|economia|vista|credito|saldo|pontos|brinde|discount|shipping|cart[aã]o/;
const VALUE = /-?\s*R\$\s*\d[\d.]*(?:,\d{2})?|-?\d+(?:[.,]\d+)?\s*%/g;

function panelKey(label: string): string {
  return label
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/[^a-z\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Pure, so the tests can feed it fixture text. First row wins when a label repeats. */
export function parsePanels(text: string): PanelPair[] {
  const lines = text
    .split(/\n+/)
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter(Boolean);
  const out = new Map<string, PanelPair>();
  lines.forEach((line, i) => {
    const values = line.match(VALUE);
    if (!values) return;
    let label = line
      .replace(VALUE, " ")
      .replace(/[:()\-–·|]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    // innerText puts the label and the amount on separate lines when they sit in separate cells.
    if (!/[a-zA-Z]{3}/.test(label)) {
      const prev = lines[i - 1] ?? "";
      if (prev.length > 50 || prev.match(VALUE)) return;
      label = prev;
    }
    const key = panelKey(label);
    if (!key || key.length > 50 || !PANEL_LABEL.test(key) || out.has(key)) return;
    out.set(key, { key, label, value: values.map((v) => v.replace(/\s+/g, " ").trim()).join(" ") });
  });
  return [...out.values()];
}

export async function extractCheckoutPanels(page: Page): Promise<PanelPair[]> {
  const text = await page.evaluate(() => document.body?.innerText ?? "").catch(() => "");
  return parsePanels(text.slice(0, 40_000));
}
