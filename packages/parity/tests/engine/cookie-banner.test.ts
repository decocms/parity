// @vitest-environment happy-dom
import type { Page } from "playwright";
import { describe, expect, it, vi } from "vitest";
import { acceptCookieBanner } from "../../src/engine/cookie-banner.ts";

function pageWith(visible: string[]) {
  const click = vi.fn().mockResolvedValue(undefined);
  const locator = vi.fn((sel: string) => ({
    first: () => ({
      isVisible: async () => visible.includes(sel),
      click: (...a: unknown[]) => click(sel, ...a),
    }),
  }));
  const page = {
    locator,
    evaluate: async () => false,
    waitForTimeout: async () => undefined,
  } as unknown as Page;
  return { page, click };
}

describe("acceptCookieBanner", () => {
  it("clicks the OneTrust accept button when it is visible", async () => {
    const { page, click } = pageWith(["#onetrust-accept-btn-handler"]);
    expect(await acceptCookieBanner(page)).toBe(true);
    expect(click).toHaveBeenCalledTimes(1);
    expect(click.mock.calls[0]?.[0]).toBe("#onetrust-accept-btn-handler");
  });

  it("does nothing when there is no banner", async () => {
    const { page, click } = pageWith([]);
    expect(await acceptCookieBanner(page)).toBe(false);
    expect(click).not.toHaveBeenCalled();
  });

  it("does not click a bare 'Aceitar' button unless asked (false-positive guard)", async () => {
    const bare = 'button:has-text("Aceitar")';
    const strict = pageWith([bare]);
    expect(await acceptCookieBanner(strict.page)).toBe(false);
    expect(strict.click).not.toHaveBeenCalled();

    const loose = pageWith([bare]);
    expect(await acceptCookieBanner(loose.page, { loose: true })).toBe(true);
  });
});

describe("acceptCookieBanner — text-only consent buttons (#172)", () => {
  // No selector matches, so the in-page text scan decides. `evaluate` runs the
  // function against the happy-dom document, as Playwright would in the page.
  function domPage(html: string) {
    document.body.innerHTML = html;
    const clicked: string[] = [];
    for (const b of Array.from(document.querySelectorAll("button"))) {
      b.addEventListener("click", () => clicked.push(b.id));
    }
    const page = {
      locator: () => ({ first: () => ({ isVisible: async () => false }) }),
      evaluate: async (fn: () => unknown) => fn(),
      waitForTimeout: async () => undefined,
    } as unknown as Page;
    return { page, clicked };
  }

  it("clicks 'CONTINUAR E FECHAR' in a plain div banner that mentions cookies", async () => {
    const { page, clicked } = domPage(`
      <div id="app"><header><button id="cart">Carrinho</button></header>
        <div class="fixed bottom-0"><p>Monte Carlo e os cookies: usamos cookies para melhorar sua experiência.</p>
          <div><button id="consent">CONTINUAR E FECHAR</button></div></div></div>`);
    expect(await acceptCookieBanner(page)).toBe(true);
    expect(clicked).toEqual(["consent"]);
  });

  it("does not click a 'Fechar' in a modal unrelated to cookies (false-positive guard)", async () => {
    // The page also carries a cookie notice, so an app-root ancestor mentions
    // cookies — the banner-size cap is what keeps it from vouching for this.
    const filler = "Produto em destaque com descrição longa. ".repeat(60);
    const { page, clicked } = domPage(`
      <div id="app"><main>${filler}</main>
        <div class="modal"><div class="content"><h2>Escolha sua região</h2>
          <button id="close">Fechar</button></div></div>
        <footer>Ao navegar você aceita os cookies.</footer></div>`);
    expect(await acceptCookieBanner(page)).toBe(false);
    expect(clicked).toEqual([]);
  });

  it.each(["Continuar", "Fechar", "OK"])(
    "does not click '%s' in a modal that mentions privacy/consent but not cookies",
    async (label) => {
      const { page, clicked } = domPage(`
        <div class="newsletter-modal"><p>Ao continuar você aceita a política de privacidade
          e dá seu consentimento para receber ofertas.</p>
          <div><button id="generic">${label}</button></div></div>`);
      expect(await acceptCookieBanner(page)).toBe(false);
      expect(clicked).toEqual([]);
    },
  );
});
