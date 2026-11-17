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

/**
 * Consent banners that are a plain `<div>` with a text-only button ("X e os
 * cookies … CONTINUAR E FECHAR", #172) match none of the selectors above.
 * Their labels are generic ("Fechar", "OK"), so the label alone would click
 * any modal's close button; what makes it a consent button is a banner-sized
 * ancestor a few levels up that talks about cookies. The size cap matters: an
 * app-root wrapper also "mentions cookies" once the banner is inside it, and
 * would otherwise vouch for every "Fechar" on the page.
 *
 * Self-contained because it runs inside the page via `page.evaluate`.
 */
export function clickConsentButtonByText(): boolean {
  const LABEL = /^(continuar e fechar|aceitar e fechar|continuar|fechar|entendi|ok)$/i;
  // Cookie wording only: "ao continuar você aceita a política de privacidade"
  // sits on newsletter and checkout modals too, and their "Continuar"/"OK"
  // would change the page under measurement.
  const CONSENT = /cookie/i;
  const MAX_DEPTH = 4;
  const MAX_BANNER_TEXT = 1_500;
  for (const b of Array.from(document.querySelectorAll<HTMLElement>("button, [role='button']"))) {
    if (!LABEL.test((b.textContent ?? "").replace(/\s+/g, " ").trim())) continue;
    if (b.checkVisibility && !b.checkVisibility()) continue;
    let el = b.parentElement;
    for (let d = 0; el && d < MAX_DEPTH; d++, el = el.parentElement) {
      const text = el.textContent ?? "";
      if (text.length > MAX_BANNER_TEXT) break;
      if (CONSENT.test(text)) {
        b.click();
        return true;
      }
    }
  }
  return false;
}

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
  if (await page.evaluate(clickConsentButtonByText).catch(() => false)) {
    await page.waitForTimeout(300).catch(() => undefined);
    return true;
  }
  return false;
}
