import type { Browser, BrowserContext, Page } from "playwright";
import type { ConsentEntry } from "./capture-options.ts";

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
 * Self-contained because it runs inside the page via `page.evaluate`. `look`: answer without clicking.
 */
export function clickConsentButtonByText(look?: boolean): boolean {
  const LABEL = /^(continuar|fechar|entendi|ok)$/i;
  // Says both halves, in pt, es or en: "Aceitar e fechar", "Accept all & close". Whole label, never a part of it:
  // "Aceitar oferta" and "Fechar pedido" do something else.
  const ACCEPT_AND_CLOSE =
    /^(aceitar|aceito|concordar|concordo|continuar|entendi|aceptar|acepto|accept|agree|continue|got it)( (todos|todas|tudo|todo|all))?( (os |las |los )?cookies)? (e|y|and|&) (fechar|cerrar|close)$/i;
  // Cookie wording only: "ao continuar você aceita a política de privacidade"
  // sits on newsletter and checkout modals too, and their "Continuar"/"OK"
  // would change the page under measurement. A label that says it accepts AND closes may sit in a notice that
  // names only the privacy policy.
  const COOKIE = /cookie/i;
  const PRIVACY = /cookie|privacidad|privacy|lgpd|gdpr/i;
  const MAX_DEPTH = 4;
  const MAX_BANNER_TEXT = 1_500;
  const BUTTONS = "button, [role='button'], input[type='button'], a";
  for (const b of Array.from(document.querySelectorAll<HTMLElement>(BUTTONS))) {
    // Letters only: an "×" or an arrow beside the words is not part of the label.
    const label = (b.textContent || b.getAttribute("value") || "")
      .replace(/[^\p{L}&]+/gu, " ")
      .trim();
    const both = ACCEPT_AND_CLOSE.test(label);
    if (!both && !LABEL.test(label)) continue;
    // A link that goes somewhere is no button: it would leave the page under measurement.
    if (b.matches("a") && !/^(#.*|javascript:.*)?$/i.test(b.getAttribute("href") ?? "")) continue;
    if (b.checkVisibility && !b.checkVisibility()) continue;
    let el = b.parentElement;
    for (let d = 0; el && d < MAX_DEPTH; d++, el = el.parentElement) {
      const text = el.textContent ?? "";
      if (text.length > MAX_BANNER_TEXT) break;
      if ((both ? PRIVACY : COOKIE).test(text)) {
        // A bare "Fechar" (a cart's) beside a cookie notice that has a button of its own is not that notice's.
        const other = Array.from(el.children).some(
          (c) => !c.contains(b) && COOKIE.test(c.textContent ?? "") && c.querySelector(BUTTONS),
        );
        if (!both && other) break;
        if (!look) b.click();
        return true;
      }
    }
  }
  return false;
}

/**
 * Click the button that rejects, when a notice about cookies has one; only `consent-detect.ts` asks, on a visitor of
 * its own. Self-contained, as above.
 */
export function clickRejectByText(): boolean {
  const LABEL =
    /^(rejeitar|recusar|negar|rechazar|reject|decline|deny)( (todos|todas|tudo|todo|all))?( (os |las |los )?(opcionais|opcionales|optional|n[ãa]o necess[áa]rios|cookies))*$/i;
  for (const b of Array.from(
    document.querySelectorAll<HTMLElement>("button, [role='button'], input[type='button'], a"),
  )) {
    const label = (b.textContent || b.getAttribute("value") || "")
      .replace(/[^\p{L}]+/gu, " ")
      .trim();
    if (b.id !== "onetrust-reject-all-handler" && !LABEL.test(label)) continue;
    if (b.matches("a") && !/^(#.*|javascript:.*)?$/i.test(b.getAttribute("href") ?? "")) continue;
    if (b.checkVisibility && !b.checkVisibility()) continue;
    let el = b.parentElement;
    for (let d = 0; el && d < 4; d++, el = el.parentElement) {
      const text = el.textContent ?? "";
      if (text.length > 1_500) break;
      if (!/cookie/i.test(text)) continue;
      b.click();
      return true;
    }
  }
  return false;
}

const keeping = new WeakSet<Browser>();

/**
 * `--keep-consent` (#1242): no page of this browser has its banner clicked. Here rather than at each
 * caller, because a dozen places accept the banner (the settle, the flows, the buy walk) and a run
 * that must keep the consent the caller set up cannot have one of them forget.
 */
export function keepConsentOn(browser: Browser): void {
  keeping.add(browser);
}

/** Each site's own host and its `www.` twin: one redirects to the other, and a cookie is set on one host. */
function ownOrigins(sites: string[]): URL[] {
  return sites.flatMap((s) => {
    const own = new URL("/", s);
    const twin = new URL(own);
    twin.hostname = own.hostname.startsWith("www.") ? own.hostname.slice(4) : `www.${own.hostname}`;
    // `www.127.0.0.1` is no host: the assignment is then ignored, or the address has no twin at all.
    return /^[\d.]+$|^\[/.test(own.hostname) ? [own] : [own, twin];
  });
}

/** `--consent`: the answer a visitor gave before, on `sites` only, in place before any script of the page runs. */
export async function presetConsent(
  ctx: BrowserContext,
  c: ConsentEntry,
  sites: string[],
): Promise<void> {
  const origins = ownOrigins(sites);
  if (c.where === "cookie") {
    await ctx.addCookies(origins.map((o) => ({ name: c.name, value: c.value, url: o.href })));
    return;
  }
  await ctx.addInitScript(
    ({ name, value, hosts }) => {
      if (!hosts.includes(location.host)) return;
      try {
        // Only when absent: it runs on every navigation, and must not undo what the page wrote since.
        if (localStorage.getItem(name) === null) localStorage.setItem(name, value);
      } catch {}
    },
    { name: c.name, value: c.value, hosts: origins.map((o) => o.host) },
  );
}

/** `presetConsent` on every context of `browser`, whose banner is then never clicked. */
export function presetConsentOn(browser: Browser, c: ConsentEntry, sites: string[] = []): void {
  // Without a host nothing would be set and the banner would stay, silently.
  if (sites.length === 0) throw new Error("--consent: no site to set it on");
  const rawNewContext = browser.newContext.bind(browser);
  browser.newContext = (async (o?: Parameters<Browser["newContext"]>[0]) => {
    const ctx = await rawNewContext(o);
    await presetConsent(ctx, c, sites);
    return ctx;
  }) as Browser["newContext"];
  keepConsentOn(browser);
}

/** Click the first visible accept button; true when one was clicked. `look`: only say whether there is one. */
export async function acceptCookieBanner(
  page: Page,
  opts: { loose?: boolean; look?: boolean } = {},
): Promise<boolean> {
  // Optional: a page stand-in (a test double, a probe) may have no context; it has no browser to keep.
  const browser = page.context?.()?.browser();
  if (browser && keeping.has(browser)) return false;
  const selectors = opts.loose ? [...ACCEPT_SELECTORS, LOOSE_ACCEPT_SELECTOR] : ACCEPT_SELECTORS;
  for (const sel of selectors) {
    const b = page.locator(sel).first();
    if (await b.isVisible({ timeout: 400 }).catch(() => false)) {
      if (opts.look) return true;
      await b.click({ timeout: 1_500 }).catch(() => undefined);
      await page.waitForTimeout(300).catch(() => undefined);
      return true;
    }
  }
  if (await page.evaluate(clickConsentButtonByText, opts.look).catch(() => false)) {
    if (opts.look) return true;
    await page.waitForTimeout(300).catch(() => undefined);
    return true;
  }
  return false;
}
