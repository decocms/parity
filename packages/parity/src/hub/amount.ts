/**
 * The owner's answer as a new ceiling in dollars, or null. Apart from `run-ceiling.ts` so the web app reads
 * what a person types exactly as the hub does. `80`, `$80`, `US$ 80,50`, `80 usd`. `1.000` is refused: one, or a thousand?
 */
export function amountOf(answer: unknown): number | null {
  const t = String(answer ?? "")
    .trim()
    .toLowerCase()
    .replace(/^(us\$|\$)\s*/, "")
    .replace(/\s*(usd|dollars?)$/, "")
    .replace(",", ".");
  if (!/^\d+(\.\d{1,2})?$/.test(t)) return null;
  const n = Number(t);
  return Number.isFinite(n) && n > 0 ? n : null;
}
