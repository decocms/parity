import type { Platform } from "../learned/platform.ts";
import { type LearnedSelectors, getLearnedSelectors } from "../learned/repo.ts";
import type { ParityRc } from "../types/schema.ts";
import { decoSelectors } from "./platforms/deco.ts";
import { vtexSelectors } from "./platforms/vtex.ts";

/**
 * Default selector candidates for common e-commerce platforms (VTEX, Shopify).
 * Each key has an array of selectors to try in order. First match wins.
 * Override per-project via `.parityrc.json`.
 */
export const DEFAULT_SELECTORS = {
  categoryLink: [
    "header nav a[href*='/c/']",
    "header nav a[href*='/category/']",
    "header nav a[href*='/collections/']",
    "[data-mega-menu] a[href*='/c/']",
    "header a[href]:not([href='/']):not([href='#']):not([href*='login']):not([href*='cart'])",
  ],
  productCard: [
    // Most explicit data attrs first
    "[data-product-card] a",
    `${decoSelectors.productCard} a`,
    "[data-testid='product-card'] a",
    ".product-card a",
    // Deco TanStack PLP: <div data-product-list><div class="card"><a aria-label="view product" href=".../p">
    // (Issue #102 — caught by live testing against store-b.)
    "[data-product-list] a[aria-label='view product']",
    "[data-product-list] a[href$='/p']",
    "[data-product-list] a[href*='/p?']",
    "a[aria-label='view product']",
    // Generic VTEX / Shopify path conventions
    "article a[href*='/p/']",
    "a[href*='/products/']",
    // Path ends in `/p` (Deco/VTEX product page convention)
    "main a[href$='/p']",
    "main a[href*='/p?']",
  ],
  buyButton: [
    // Data attrs first. `data-deco="add-to-cart"` is the hook deco storefronts
    // put on the real CTA (also what their analytics listen to) — text matches
    // like `:has-text('Comprar')` also hit sticky-bar copies and size sheets.
    decoSelectors.buyButton,
    "[data-buy-button]",
    "[data-testid='add-to-cart']",
    // Lowercase variants (Deco TanStack stores like store-b render the
    // CTA as lowercase "comprar"). Playwright's :has-text is a substring
    // match but in some cases the rendered text differs from the markup
    // via CSS text-transform — selecting against the literal markup text
    // is more reliable.
    "button[type='button']:has-text('comprar')",
    "button[type='submit']:has-text('comprar')",
    "button:has-text('Comprar')",
    "button:has-text('comprar')",
    "button:has-text('Adicionar')",
    "button:has-text('Add to cart')",
    "button:has-text('Add to bag')",
    "button[type='submit']:has-text('Comprar')",
  ],
  minicartTrigger: [
    "[data-minicart-trigger]",
    "[data-testid='minicart-trigger']",
    // store-b / Deco TanStack: the cart icon button has aria-label="Sacola"
    "[aria-label='Sacola']",
    "[aria-label*='sacola' i]",
    "[aria-label*='carrinho' i]",
    "[aria-label*='cart' i]",
    "header button:has([data-cart-icon])",
    // Icon buttons whose only name is sr-only text ("Ir para sacola de compras").
    "header button.cart-link",
    "header button:has(.sr-only:text-matches('sacola|carrinho|cart', 'i'))",
    "header a[href='/checkout']",
  ],
  cepInputPdp: [
    "input[name='shipping-zipcode']",
    "input[name='zipcode']",
    "input[name='cep']",
    // store-b / Deco TanStack: <input id="postalCodeInput" name="postalCode" inputMode="numeric" maxLength="8">
    "input[name='postalCode']",
    "#postalCodeInput",
    "input[inputMode='numeric'][maxLength='8']",
    "input[pattern='\\\\d{8}']",
    "input[placeholder*='CEP' i]",
    "input[placeholder*='Postal' i]",
    "[data-shipping-input] input",
  ],
  cepInputCart: [
    "input[name='cart-zipcode']",
    "[data-minicart] input[name*='zip' i]",
    "[data-cart] input[name*='zip' i]",
    "[role='dialog'] input[name*='cep' i]",
    "[role='dialog'] input[placeholder*='CEP' i]",
  ],
  checkoutButton: [
    "a:has-text('Finalizar compra')",
    "button:has-text('Finalizar compra')",
    "a:has-text('Ir para o checkout')",
    "button:has-text('Ir para o checkout')",
    "[role='dialog'] a:has-text('Finalizar')",
    "[role='dialog'] button:has-text('Finalizar')",
    "[data-minicart] a:has-text('Finalizar')",
    "[data-minicart] button:has-text('Finalizar')",
    "[data-cart-drawer] a:has-text('Finalizar')",
    "[data-cart-drawer] button:has-text('Finalizar')",
    "a:has-text('Checkout')",
    "[data-checkout-button]",
    "a:text-is('Finalizar')",
    "button:text-is('Finalizar')",
    // "Continuar" is too generic page-wide; inside an open cart drawer it is
    // the checkout CTA (store-d's minicart).
    "aside button:has-text('Continuar')",
    "aside a:has-text('Continuar')",
    "[role='dialog'] button:has-text('Continuar')",
  ],
  sizeSwatch: [
    "[data-size]:not([disabled]):not([aria-disabled='true']):not(.unavailable):not(.sold-out)",
    "[data-variant-size]:not([disabled]):not([aria-disabled='true']):not(.unavailable)",
    // store-b / Deco TanStack: aria-label="Tamanho P - Disponível" / "Tamanho M - Disponível"
    // The " - Disponível" suffix means the variant is in stock; sold-out
    // ones carry "Esgotado" or no suffix, so the substring filter dodges them.
    "[aria-label^='Tamanho ']:has-text('Disponível')",
    "[aria-label*='Tamanho '][aria-label*='Disponível']",
    "[aria-label*='Tamanho ']:not([disabled]):not([aria-disabled='true'])",
    "button[aria-label*='tamanho' i]:not([aria-disabled='true']):not([disabled])",
    "button[aria-label*='size' i]:not([aria-disabled='true']):not([disabled])",
    // Radio pickers (deco Fresh: `<input type=radio name=size class="opacity-0
    // absolute peer">` + sibling `<label for>`). Target the input itself — it
    // sits on top of the label, so a label click is intercepted (store-d).
    "input[type='radio'][name*='size' i]:not([disabled])",
    "input[type='radio'][name*='tamanho' i]:not([disabled])",
    "label:has(input[name*='size' i]:not([disabled])) ",
    "[data-testid='size-selector'] button:not([disabled]):not(.unavailable)",
    ".size-selector button:not([disabled]):not(.unavailable):not(.sold-out)",
    // Last resort, and a loose one: Tailwind's `size-5` puts "size" in half the
    // classes on a page — on store-d this matched the wishlist heart.
    "[class*='size'] button:not([disabled]):not(.unavailable):not([aria-label*='favorit' i]):not([aria-label*='wishlist' i])",
  ],
  colorSwatch: [
    "[data-color]:not([disabled]):not([aria-disabled='true']):not(.unavailable):not(.sold-out)",
    "[data-variant-color]:not([disabled]):not([aria-disabled='true']):not(.unavailable)",
    "button[aria-label*='cor' i]:not([aria-disabled='true']):not([disabled])",
    "button[aria-label*='color' i]:not([aria-disabled='true']):not([disabled])",
    "[data-testid='color-selector'] button:not([disabled]):not(.unavailable)",
    ".color-swatch:not(.unavailable):not(.sold-out)",
    // Same Tailwind trap as sizeSwatch (`transition-colors`, `text-color-…`).
    "[class*='color'] button:not([disabled]):not(.unavailable):not([aria-label*='favorit' i]):not([aria-label*='wishlist' i])",
  ],
  variantRow: [
    "[data-sku-row]",
    "[data-variant-row]",
    "tr[data-variant]",
    "tr:has([aria-label*='quantidade' i])",
    "tbody tr:has(input[type='number'])",
  ],
  quantityIncrement: [
    "[data-qty-plus]",
    "[data-quantity-plus]",
    "button[aria-label*='aumentar' i]",
    "button[aria-label*='increase' i]",
    "button[aria-label*='increment' i]",
    "button:has-text('+')",
    "[class*='qty'] button:has-text('+')",
  ],
  quantityInput: [
    "input[type='number'][min='0'][value='0']",
    "input[id*='quantity-input' i]",
    "input[name*='qty' i]",
    "input[name*='quantity' i]",
    "input[name*='quantidade' i]",
    "input[aria-label*='quantidade' i]",
    "[data-qty-input]",
    "input[type='number'][min='0']",
    "input[type='number'][min='1']",
  ],
  minicartCount: [
    "[data-minicart-count]",
    "[data-cart-count]",
    ".cart-count",
    ".minicart__count",
    "[class*='cart-count']",
    "[class*='cart-quantity']",
    "[class*='CartCount']",
    "[aria-label*='itens' i][role='status']",
    "header [data-minicart-trigger] [class*='badge']",
    "header [aria-label*='cart' i] [class*='count']",
    "header [aria-label*='sacola' i] [class*='badge']",
    "header [aria-label*='sacola' i] [class*='count']",
    "header a[href*='/cart'] [class*='count']",
    "header a[href*='/checkout'] [class*='count']",
    "[data-fs-cart-icon] + [class*='count']",
    "[class*='Minicart'] [class*='count']",
    "[class*='minicart'] [class*='count']",
  ],
  // ── Search flow ────────────────────────────────────────────────────────
  searchTrigger: [
    "header [aria-label*='busca' i]",
    "header [aria-label*='search' i]",
    "header [aria-label*='pesquisar' i]",
    "header button:has(svg[class*='search' i])",
    "header [data-search-trigger]",
    "[data-testid*='search-trigger']",
    "[data-testid='search-toggle']",
    "header button:has(svg[aria-label*='busca' i])",
    "header [class*='search-icon' i]",
    "header [class*='searchIcon' i]",
    "header [class*='SearchIcon']",
  ],
  searchInput: [
    "input[type='search']",
    "input[name='ft']", // VTEX Intelligent Search query param
    "input[name='q']",
    "input[name='query']",
    "[role='searchbox']",
    "input[placeholder*='busca' i]",
    "input[placeholder*='pesquisar' i]",
    "input[placeholder*='o que' i]", // "O que você procura?"
    "input[placeholder*='search' i]",
    "input[placeholder*='procur' i]",
    vtexSelectors.searchInput,
    "[class*='searchBar' i] input",
    "[class*='SearchBar'] input",
    "[class*='search-bar' i] input",
    "header form input[type='text']",
    "header form input:not([type='hidden']):not([type='submit'])",
    "[data-testid='search-input']",
  ],
  searchSuggestions: [
    "[role='listbox']",
    "[data-search-suggestions]",
    "[data-testid='search-suggestions']",
    vtexSelectors.searchSuggestions,
    "[class*='autocomplete' i]:visible",
    "[class*='Autocomplete']:visible",
    "[class*='search-suggestions' i]:visible",
    "[class*='searchSuggestions']:visible",
    "[class*='suggestions' i] [class*='item' i]",
  ],
  // ── Cart interactions flow ─────────────────────────────────────────────
  /**
   * Selectors that, when MATCHED+VISIBLE after clicking buyButton, confirm
   * the add-to-cart actually worked — a toast/notification, a cart drawer,
   * a cart-count badge incrementing, or navigation to /cart. If none of
   * these fires within a short window after the click, the add-to-cart
   * silently failed (the most common false-positive in journey runs).
   */
  cartOpenedIndicator: [
    // Notification toast (store-b / Deco TanStack uses aria-label="Fechar notificação")
    "[aria-label='Fechar notificação']:visible",
    "[aria-label*='notificação' i]:visible",
    "[role='status']:visible",
    "[role='alert']:visible",
    // Cart drawer open state
    "[aria-label='Fechar carrinho']:visible",
    "[aria-label*='fechar carrinho' i]:visible",
    "[role='dialog']:has([class*='cart' i]):visible",
    "[role='dialog']:has([class*='minicart' i]):visible",
    "[data-cart-drawer][aria-expanded='true']",
    "[data-minicart][aria-expanded='true']",
    "[data-cart-drawer]:not([hidden]):visible",
    // Common "product added" copy
    "[role='dialog']:has-text('adicionado')",
    "[role='dialog']:has-text('added')",
  ],
  // The minicart drawer/panel ROOT when open — used to confirm the cart was
  // revealed (issue #149). Name-based patterns false-negative on utility-CSS
  // (Tailwind) + `data-qa-*` markup, so the data-attribute forms come first
  // and are the ones a project overrides in `.parityrc.json` (e.g. the
  // store-c drawer is `<div data-qa-minicart class="flex flex-col …">`).
  minicartPanel: [
    "[data-qa-minicart]",
    "[data-minicart]",
    "[data-minicart-drawer]",
    "[data-drawer='minicart']",
    "[data-testid='minicart']",
    "[data-testid='cart-drawer']",
    "[class*='minicart' i]",
    "[class*='cart-drawer' i]",
    "[class*='drawer-cart' i]",
    // deco Fresh drawers can be a bare `<aside>` portalled to <body>, with no
    // attribute at all (store-d) — its heading text is the only handle.
    "aside:has-text('Sacola')",
    "aside:has-text('Carrinho')",
  ],
  cartItemRow: [
    "[data-cart-item]",
    "[data-testid='cart-item']",
    "[role='dialog'] [class*='cart-item' i]",
    "[role='dialog'] [class*='CartItem']",
    vtexSelectors.cartItemRow,
    "[data-fs-cart-item]",
  ],
  cartQuantityIncrement: [
    "[role='dialog'] [data-qty-plus]",
    "[role='dialog'] button[aria-label*='aumentar' i]",
    "[role='dialog'] button[aria-label*='increase' i]",
    "[role='dialog'] button:has-text('+')",
    "[data-cart-item] button[aria-label*='aumentar' i]",
    "[data-cart-item] button:has-text('+')",
  ],
  cartQuantityDecrement: [
    "[role='dialog'] [data-qty-minus]",
    "[role='dialog'] button[aria-label*='diminuir' i]",
    "[role='dialog'] button[aria-label*='decrease' i]",
    "[role='dialog'] button:has-text('-')",
    "[data-cart-item] button[aria-label*='diminuir' i]",
    "[data-cart-item] button:has-text('-')",
  ],
  cartRemoveItem: [
    "[role='dialog'] [aria-label*='remover' i]",
    "[role='dialog'] [aria-label*='remove' i]",
    "[role='dialog'] button:has-text('Remover')",
    "[role='dialog'] button:has-text('Excluir')",
    "[data-testid*='remove-from-cart']",
    "[data-cart-item] button[aria-label*='remover' i]",
  ],
  cartCouponInput: [
    "input[name*='coupon' i]",
    "input[name*='cupom' i]",
    "input[placeholder*='cupom' i]",
    "input[placeholder*='coupon' i]",
    "input[placeholder*='código' i]",
    "[data-coupon-input]",
  ],
  cartCouponSubmit: [
    "button:has-text('Aplicar')",
    "button:has-text('Apply')",
    "button[aria-label*='aplicar cupom' i]",
    "[data-coupon-submit]",
    "form:has(input[name*='coupon' i]) button[type='submit']",
  ],
  cartTotalPrice: [
    "[data-cart-total]",
    "[data-testid='cart-total']",
    "[role='dialog'] [class*='total' i]:not([class*='subtotal' i])",
    vtexSelectors.cartTotalPrice,
    "[data-fs-cart-total]",
  ],
  // VTEX-only: seller-code field, usually a debug/admin-facing input on
  // cart/checkout pages (some storefront themes expose it for CS/backoffice
  // testing). Rare on default checkout, hence the narrow candidate list.
  sellerCodeInput: [
    "input[name*='seller' i]",
    "input[placeholder*='seller' i]",
    "input[placeholder*='vendedor' i]",
    "input[aria-label*='vendedor' i]",
    "[data-seller-code] input",
  ],
  // ── PDP gallery + related ──────────────────────────────────────────────
  pdpGalleryThumbnail: [
    "[data-gallery-thumb]",
    "[data-testid='gallery-thumbnail']",
    ".product-gallery__thumb",
    "[role='tab'][aria-controls*='gallery' i]",
    vtexSelectors.pdpGalleryThumbnail,
    "[class*='gallery' i] [role='button']:has(img)",
  ],
  pdpGalleryMain: [
    "[data-gallery-main]",
    "[data-testid='gallery-main']",
    ".product-gallery__main",
    "[class*='gallery' i] [aria-hidden='false'] img",
    vtexSelectors.pdpGalleryMain,
    "[data-fs-product-images]",
  ],
  pdpRelatedShelf: [
    "[data-related-products]",
    "[data-testid='related-products']",
    "[data-shelf='related']",
    "section:has-text('Você também pode gostar')",
    "section:has-text('Produtos relacionados')",
    "section:has-text('Related products')",
    "[class*='related-products' i]",
    "[class*='cross-sell' i]",
  ],
  // ── Login flow ─────────────────────────────────────────────────────────
  loginTrigger: [
    "[aria-label*='entrar' i]",
    "[aria-label*='login' i]",
    "[aria-label*='minha conta' i]",
    "header a[href*='/login']",
    "header a[href*='/account']",
    "header button:has-text('Entrar')",
    "header a:has-text('Entrar')",
    "[data-testid='login-trigger']",
  ],
  loginEmailInput: [
    "input[type='email']",
    "input[name='email']",
    "input[name='username']",
    "input[autocomplete='email']",
    "input[placeholder*='e-mail' i]",
    "[data-testid='email-input']",
  ],
  loginPasswordInput: [
    "input[type='password']",
    "input[name='password']",
    "input[name='senha']",
    "input[autocomplete='current-password']",
    "[data-testid='password-input']",
  ],
  loginSubmit: [
    "button[type='submit']:has-text('Entrar')",
    "button[type='submit']:has-text('Acessar')",
    "button[type='submit']:has-text('Login')",
    "button[type='submit']:has-text('Sign in')",
    "form:has(input[type='password']) button[type='submit']",
    "[data-testid='login-submit']",
  ],
  loginErrorMessage: [
    "[role='alert']",
    "[aria-live='polite'][class*='error' i]",
    "[class*='error-message' i]:visible",
    "[class*='login-error' i]",
    "[data-testid='login-error']",
    "form:has(input[type='password']) [class*='error' i]:visible",
  ],
  accountMenuTrigger: [
    "[aria-label*='minha conta' i]",
    "header a[href*='/account']",
    "header a[href*='/minha-conta']",
    "header [data-account-menu]",
    "header button:has-text('Olá')",
    "[data-testid='account-menu']",
  ],
  // ── PLP pagination flow ────────────────────────────────────────────────
  paginationNext: [
    "a[rel='next']",
    "[data-pagination] a[href*='page=']",
    "nav[aria-label*='pagina' i] a[href*='page=2']",
    "a[aria-label*='próxima' i]",
    "a[aria-label*='next page' i]",
    "ul[class*='pagination' i] a[href*='page=2']",
  ],
  loadMoreButton: [
    "[data-load-more]",
    "button:has-text('Carregar mais')",
    "button:has-text('Ver mais produtos')",
    "button:has-text('Mostrar mais')",
    "button:has-text('Load more')",
    "a:has-text('Carregar mais')",
  ],
  // ── PLP listing controls ───────────────────────────────────────────────
  // Deliberately short: the `open-filters` step finds the trigger by accessible name (filtrar,
  // filtros, filter, refinar) when none of these match, which covers markup no selector list will.
  plpFilterTrigger: ["[data-filter-trigger]", "[data-testid='filter-button']"],
} as const;

export type SelectorKey = keyof typeof DEFAULT_SELECTORS;

export interface SelectorResolutionContext {
  rc?: ParityRc;
  learned?: LearnedSelectors;
  platform?: Platform;
}

/**
 * Returns the effective selector list for a key, following the cascade:
 *   1. user override from .parityrc.json (always first if present)
 *   2. learned-selectors.json entries for the detected platform, ordered by successRate
 *   3. baked-in defaults from DEFAULT_SELECTORS
 *
 * Backwards-compatible: accepts a ParityRc directly as the second arg too.
 */
export function selectorsFor(
  key: SelectorKey,
  ctxOrRc: SelectorResolutionContext | ParityRc = {},
): string[] {
  const ctx: SelectorResolutionContext = isResolutionContext(ctxOrRc) ? ctxOrRc : { rc: ctxOrRc };

  const out: string[] = [];
  const override = ctx.rc?.selectors?.[key];
  if (override) out.push(override);

  if (ctx.learned && ctx.platform) {
    for (const entry of getLearnedSelectors(ctx.learned, ctx.platform, key)) {
      out.push(entry.selector);
    }
  }

  out.push(...DEFAULT_SELECTORS[key]);
  return [...new Set(out)];
}

function isResolutionContext(v: unknown): v is SelectorResolutionContext {
  if (!v || typeof v !== "object") return false;
  const k = Object.keys(v as object);
  return k.length === 0 || k.some((x) => x === "rc" || x === "learned" || x === "platform");
}
