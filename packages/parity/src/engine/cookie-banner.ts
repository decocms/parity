import type { Page } from "playwright";

// Cookie-consent accept buttons (OneTrust + common PT/EN variants). A banner
// that overlaps the measured region makes both a pixel diff and a navigation
// click measure the banner instead of the page.
const ACCEPT_SELECTORS = [
  "#onetrust-accept-btn-handler",
  'button:has-text("Accept All Cookies")',
  'button:has-text("Aceitar todos")',
  'button:has-text("Aceitar tudo")',
  'button[id*="accept" i][id*="cookie" i]',
];

// A bare "Aceitar" also matches terms/newsletter buttons. Navigation wants the
// wider net because a leftover modal eats the menu click; a capture does not,
// because clicking the wrong "Aceitar" changes the page it is about to measure.
const LOOSE_ACCEPT_SELECTOR = 'button:has-text("Aceitar")';

/** Click the first visible accept button; true when one was clicked. */
export async function acceptCookieBanner(
  page: Page,
  opts: { loose?: boolean } = {},
): Promise<boolean> {
  const selectors = opts.loose ? [...ACCEPT_SELECTORS, LOOSE_ACCEPT_SELECTOR] : ACCEPT_SELECTORS;
  for (const sel of selectors) {
    const b = page.locator(sel).first();
    if (await b.isVisible({ timeout: 400 }).catch(() => false)) {
      await b.click({ timeout: 1_500 }).catch(() => undefined);
      await page.waitForTimeout(300).catch(() => undefined);
      return true;
    }
  }
  return false;
}
