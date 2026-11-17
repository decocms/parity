import type { Page } from "playwright";

/**
 * Menu-navigation helpers shared by the benchmark's realistic navigation and
 * the flows' category discovery. Kept free of flow/LLM imports so
 * `llm/pick-plp.ts` can use the link filters without an import cycle.
 */

// Mobile hamburger / menu triggers (aria/text-based so it generalises).
export const HAMBURGER_SELECTORS = [
  'button[aria-label*="menu" i]',
  '[aria-label*="abrir menu" i]',
  '[aria-label*="open menu" i]',
  'header [aria-label*="menu" i]',
  "button.hamburger",
  ".hamburger",
  'label[for*="menu" i]',
  // Last resort: an unlabeled icon button — just an <svg>, no sr-only text
  // (deco's oficina header). Search/cart icons carry an sr-only name, so they
  // fail `only-child`; a wrong hit opens nothing and yields no links anyway.
  "header button:has(> svg:only-child)",
];

// Account / login / cart links. On mobile these are often the ONLY visible
// links in the header, so a category picker that doesn't exclude them clicks
// "Login" and calls it a PLP (#478). Tested against `${text} ${path}`.
export const ACCOUNT_LINK =
  /login|entrar|minha conta|conta|account|carrinho|\bcart\b|wishlist|desejos/i;

// Links that are never the category we want to drill into.
export const MENU_JUNK = new RegExp(
  `${ACCOUNT_LINK.source}|lojas|stores|blog|ajuda|\\bsac\\b|central|contato|whatsapp|instagram|facebook|tiktok|pinterest|youtube|troca|frete|rastre|pedido|desconto|cupom|baixar|download|\\bselo\\b|sustentab|transparen|trabalhe|imprensa|termos|privacidade|pol[ií]tica|%|off`,
  "i",
);

/** Open the mobile hamburger menu. Returns true if a trigger was clicked. */
export async function openMenu(page: Page): Promise<boolean> {
  for (const sel of HAMBURGER_SELECTORS) {
    // Visible match, not the first: the desktop twin (`hidden sm:flex`) is often first in the DOM.
    const btn = page.locator(sel).filter({ visible: true }).first();
    if (await btn.isVisible({ timeout: 500 }).catch(() => false)) {
      await btn.click({ timeout: 2_000 }).catch(() => undefined);
      await page.waitForTimeout(700);
      return true;
    }
  }
  return false;
}
