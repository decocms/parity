import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { callTool } from "./client.ts";
import { compactHtmlForSelectors, computeHtmlFingerprint } from "./html-compact.ts";
import { detectedStacks, recordedStacks, skillFor } from "./stacks.ts";
import { wrapUntrusted } from "./untrusted.ts";

export { compactHtmlForSelectors } from "./html-compact.ts";

const CACHE_DIR = ".parity-cache";
const CACHE_SCHEMA_VERSION = 1;
const DEFAULT_TTL_DAYS = 7;

export const DiscoveredSelectorsSchema = z.object({
  categoryLink: z.string().optional(),
  productCard: z.string().optional(),
  buyButton: z.string().optional(),
  minicartTrigger: z.string().optional(),
  cepInputPdp: z.string().optional(),
  cepInputCart: z.string().optional(),
  checkoutButton: z.string().optional(),
  // PDP variant + quantity (grounded on real PDP HTML; live-validatable). These
  // are exactly the journey-critical keys single-site users kept hand-writing
  // in .parityrc.json because discovery never inferred them (issue #141).
  variantRow: z.string().optional(),
  quantityIncrement: z.string().optional(),
  quantityInput: z.string().optional(),
  sizeSwatch: z.string().optional(),
  colorSwatch: z.string().optional(),
  // Search flow
  searchTrigger: z.string().optional(),
  searchInput: z.string().optional(),
  searchSuggestions: z.string().optional(),
  // PDP gallery + related (visible on PDP, not home — LLM should leave empty if unsure)
  pdpGalleryThumbnail: z.string().optional(),
  pdpGalleryMain: z.string().optional(),
  pdpRelatedShelf: z.string().optional(),
  // Login (only meaningful when rc.login.enabled === true; LLM may leave empty)
  loginTrigger: z.string().optional(),
  accountMenuTrigger: z.string().optional(),
  /**
   * Snake-case-free (camelCase) key names the model itself flagged as
   * uncertain (mirrors the `reasoning` field's spirit — free-form signal,
   * but structured enough to parse and act on). A key can appear here even
   * when its selector is non-empty: the model still returns its best guess
   * (never discarded), but downstream promotion to the learned-selectors
   * library must NOT treat it as `origin: "verified"` even if it later
   * live-validates — low confidence from the model is an independent
   * signal from "the selector matched an element".
   */
  lowConfidenceKeys: z.array(z.string()).optional(),
});
export type DiscoveredSelectors = z.infer<typeof DiscoveredSelectorsSchema>;

/**
 * On-disk cache envelope (issue: the old format was the raw
 * `DiscoveredSelectors` JSON with NO invalidation — host-only key, no TTL,
 * no content awareness; a site redesign silently served stale selectors
 * forever unless someone remembered `--refresh-selectors`).
 *
 * Invalidation rules (any → re-discover):
 *   - `schemaVersion` mismatch (old/legacy format included)
 *   - `createdAt` older than TTL (default 7 days, `PARITY_SELECTOR_CACHE_TTL_DAYS`)
 *   - `htmlFingerprint` differs from the current page's structural fingerprint
 *   - JSON parse / schema validation failure (file is deleted + warned)
 */
const SelectorCacheEntrySchema = z.object({
  schemaVersion: z.number(),
  createdAt: z.string(),
  htmlFingerprint: z.string(),
  selectors: DiscoveredSelectorsSchema,
  /** Live-validation results (populated by the validate-selectors pass). */
  validated: z.record(z.string(), z.boolean()).optional(),
});
export type SelectorCacheEntry = z.infer<typeof SelectorCacheEntrySchema>;

const DISCOVER_SELECTORS_TOOL = {
  name: "report_selectors",
  description:
    "Report CSS selectors discovered from the page HTML, for an e-commerce parity crawler.",
  input_schema: {
    type: "object" as const,
    properties: {
      category_link: {
        type: "string",
        description:
          "CSS selector for a link in the header/mega-menu that navigates to a category/PLP (e.g. 'header nav a[href*=\"/c/\"]'). MUST be visible on the homepage.",
      },
      product_card: {
        type: "string",
        description:
          "CSS selector for an <a> wrapping a product card in a shelf/PLP (e.g. '[data-product-card] a'). Used to click into a PDP.",
      },
      buy_button: {
        type: "string",
        description:
          "CSS selector for the 'Buy' / 'Add to cart' primary CTA on a PDP (e.g. \"button:has-text('Comprar agora')\").",
      },
      minicart_trigger: {
        type: "string",
        description:
          "CSS selector for the CART ICON / SACOLA icon in the HEADER that opens the mini-cart drawer or navigates to the cart page when clicked (e.g. '[data-minicart-trigger]', or 'header a[aria-label*=\"sacola\" i]', or 'header a[href*=\"cart\"]'). This is the icon ALWAYS visible in the page header.",
      },
      cep_input_pdp: {
        type: "string",
        description:
          "CSS selector for the CEP / zipcode <input> on a PDP — the input where the customer types their ADDRESS POSTAL CODE to calculate shipping. Placeholder is typically 'CEP', 'Digite seu CEP', 'Cód. postal'. Do NOT return a coupon input ('Digite o cupom') or email/newsletter field. Empty string if the PDP has no shipping calculator.",
      },
      cep_input_cart: {
        type: "string",
        description:
          "CSS selector for the CEP / zipcode <input> inside the mini-cart drawer or cart page — for shipping calculation. Same rules: ADDRESS postal code, NOT coupon, NOT email. Empty string if cart has no shipping calculator.",
      },
      checkout_button: {
        type: "string",
        description:
          "CSS selector for the FINAL 'Go to checkout' / 'Finalizar compra' / 'Finalizar' button INSIDE the mini-cart drawer or cart page — the one user clicks AFTER reviewing cart items to proceed to checkout/payment. **IMPORTANT**: this is DIFFERENT from `minicart_trigger` (which is the cart ICON in the header). The checkout button is typically a big colored button at the bottom of the cart drawer or cart page. If you cannot see it on the home page (which is common — it's only rendered after add-to-cart), return EMPTY STRING. NEVER return the same selector as `minicart_trigger`.",
      },
      variant_row: {
        type: "string",
        description:
          "CSS selector for a VARIANT/SKU option row or its clickable option on a PDP — e.g. a size/voltage/flavor row where the user picks a required variant before buying (e.g. '[data-sku-selector] button', \"[aria-label*='Tamanho']\"). Only meaningful on a PDP with a variant picker. EMPTY STRING for single-SKU products or when you only have the home HTML.",
      },
      quantity_increment: {
        type: "string",
        description:
          "CSS selector for the '+' / increment button that raises the quantity of an item on the PDP or in the cart (e.g. \"button[aria-label*='aumentar' i]\", '[data-quantity-increment]'). EMPTY STRING if quantity is a plain number input with no +/- buttons.",
      },
      quantity_input: {
        type: "string",
        description:
          "CSS selector for the quantity <input> (a number field) on the PDP or cart, when quantity is typed rather than stepped with +/- buttons (e.g. \"input[name='quantity']\", \"input[type='number']\"). EMPTY STRING if the site uses +/- buttons instead.",
      },
      size_swatch: {
        type: "string",
        description:
          "CSS selector for a SIZE swatch/option on a PDP (e.g. \"[aria-label*='Tamanho'] button\", '.size-selector button'). EMPTY STRING if the product has no size options or you only have the home HTML.",
      },
      color_swatch: {
        type: "string",
        description:
          "CSS selector for a COLOR swatch/option on a PDP (e.g. \"[aria-label*='Cor'] button\", '.color-selector button'). EMPTY STRING if the product has no color options or you only have the home HTML.",
      },
      search_trigger: {
        type: "string",
        description:
          "CSS selector for the SEARCH ICON / LUPA in the header that opens the search input — typically only on MOBILE (desktop usually has the input always visible). Return EMPTY STRING if the search input is already visible on the home and no trigger is needed.",
      },
      search_input: {
        type: "string",
        description:
          "CSS selector for the SEARCH <input> (e.g. \"input[type='search']\", \"input[name='q']\", or \"[role='searchbox']\"). MUST be reachable from the home — either directly visible or after clicking `search_trigger`. NEVER return an email/newsletter/CEP input.",
      },
      search_suggestions: {
        type: "string",
        description:
          'CSS selector for the container that shows AUTOCOMPLETE suggestions while typing (e.g. "[role=\'listbox\']", ".vtex-search-bar__autocomplete", "[data-search-suggestions]"). May not exist on the home (lazy-rendered after typing). Return EMPTY STRING if you cannot detect it.',
      },
      pdp_gallery_thumbnail: {
        type: "string",
        description:
          "CSS selector for thumbnail images in the PDP image gallery. Typically lives on the PDP — return EMPTY STRING if you only have the home HTML and cannot infer the platform convention safely.",
      },
      pdp_gallery_main: {
        type: "string",
        description:
          "CSS selector for the MAIN image in the PDP image gallery (the large central image). Return EMPTY STRING if unsure — defaults handle it.",
      },
      pdp_related_shelf: {
        type: "string",
        description:
          "CSS selector for the 'Related products' / 'Você também pode gostar' shelf on a PDP. Return EMPTY STRING if uncertain.",
      },
      login_trigger: {
        type: "string",
        description:
          "CSS selector for the LOGIN / 'Entrar' / account-icon link in the header. EMPTY STRING if the site appears to have no login surface.",
      },
      account_menu_trigger: {
        type: "string",
        description:
          "CSS selector for the LOGGED-IN account menu trigger in the header (e.g. 'Olá, João' link, account avatar). EMPTY STRING when only a 'Login' link is visible.",
      },
      reasoning: {
        type: "string",
        description: "1-2 sentence rationale describing what was inferred from the markup.",
      },
      low_confidence_keys: {
        type: "array",
        items: { type: "string" },
        description:
          "List the snake_case field names above (e.g. 'buy_button', 'pdp_gallery_main') that you are NOT confident about — a plausible guess you filled in but wouldn't bet on. Do NOT list fields you left as empty string. This does not cause the guess to be discarded; it just flags it so the caller treats it as unverified.",
      },
    },
    required: ["category_link", "product_card", "buy_button", "minicart_trigger"],
  },
};

export interface DiscoverOptions {
  /** Skip cache and always hit the LLM */
  noCache?: boolean;
  /** Override cache directory */
  cacheDir?: string;
  /** The run's migration folder (`--plan-dir`), where its recorded stacks are read. */
  parityDir?: string;
}

/** Labeled HTML sources fed to the LLM. Only `home` is required. */
export interface DiscoverInputs {
  home: string;
  plp?: string;
  pdp?: string;
}

type SelectorStringKey = Exclude<keyof DiscoveredSelectors, "lowConfidenceKeys">;

/** Per-key mapping between the tool's snake_case input fields and DiscoveredSelectors. */
const SNAKE_TO_CAMEL: Record<string, SelectorStringKey> = {
  category_link: "categoryLink",
  product_card: "productCard",
  buy_button: "buyButton",
  minicart_trigger: "minicartTrigger",
  cep_input_pdp: "cepInputPdp",
  cep_input_cart: "cepInputCart",
  checkout_button: "checkoutButton",
  variant_row: "variantRow",
  quantity_increment: "quantityIncrement",
  quantity_input: "quantityInput",
  size_swatch: "sizeSwatch",
  color_swatch: "colorSwatch",
  search_trigger: "searchTrigger",
  search_input: "searchInput",
  search_suggestions: "searchSuggestions",
  pdp_gallery_thumbnail: "pdpGalleryThumbnail",
  pdp_gallery_main: "pdpGalleryMain",
  pdp_related_shelf: "pdpRelatedShelf",
  login_trigger: "loginTrigger",
  account_menu_trigger: "accountMenuTrigger",
};

/**
 * Budget split across the (up to 3) HTML sources, within a 30k total
 * ceiling — home gets the bigger share since it's always present and
 * carries header/nav/footer context useful for every key, while PLP/PDP
 * mainly ground ONE or two keys each.
 */
const HOME_MAX_CHARS = 12_000;
const PLP_MAX_CHARS = 9_000;
const PDP_MAX_CHARS = 9_000;

/**
 * Multi-page selector discovery. Accepts up to 3 labeled HTML sources so
 * PDP-only keys (buyButton, cepInputPdp, pdpGallery*) and PLP-only keys
 * (productCard) can be grounded in the actual page they live on, instead of
 * asking the LLM to infer PDP/PLP markup conventions from the home page
 * alone. `urls.home` is required; `urls.plp`/`urls.pdp` are optional and
 * should be omitted together with the matching `html.plp`/`html.pdp` when
 * that page couldn't be fetched.
 *
 * The on-disk cache is still keyed off the HOME url/host and HOME html
 * fingerprint only (unchanged from the pre-M4 behavior) — a home-page
 * redesign is by far the dominant invalidation signal, and keeping the
 * cache key single-source avoids entangling PLP/PDP fetch flakiness
 * (a PLP that 404s on one run and succeeds on the next) with the
 * TTL/fingerprint invalidation contract callers already rely on.
 */
export async function discoverSelectors(
  urls: { home: string; plp?: string; pdp?: string },
  html: DiscoverInputs,
  opts: DiscoverOptions = {},
): Promise<DiscoveredSelectors | null> {
  const host = safeHost(urls.home);
  const cacheDir = opts.cacheDir ?? CACHE_DIR;
  const cachePath = join(cacheDir, `selectors-${host}.json`);
  const fingerprint = computeHtmlFingerprint(html.home);

  if (!opts.noCache && existsSync(cachePath)) {
    const cached = readCacheEntry(cachePath, fingerprint);
    if (cached) return cached.selectors;
  }

  const sections: string[] = [`URL: ${urls.home}`];
  sections.push(
    `### HOME\n${wrapUntrusted("home-html", compactHtmlForSelectors(html.home, HOME_MAX_CHARS))}`,
  );
  if (html.plp) {
    sections.push(
      `### PLP${urls.plp ? ` (${urls.plp})` : ""}\n${wrapUntrusted("plp-html", compactHtmlForSelectors(html.plp, PLP_MAX_CHARS))}`,
    );
  }
  if (html.pdp) {
    sections.push(
      `### PDP${urls.pdp ? ` (${urls.pdp})` : ""}\n${wrapUntrusted("pdp-html", compactHtmlForSelectors(html.pdp, PDP_MAX_CHARS))}`,
    );
  }

  // The conventions of the platform these pages are on, and of the run's recorded stacks: a list
  // of every platform's markup told the model to look for classes this site cannot have (#916).
  const stacks = [
    ...detectedStacks([
      { url: urls.home, html: html.home },
      { url: urls.plp ?? urls.home, html: html.plp },
      { url: urls.pdp ?? urls.home, html: html.pdp },
    ]),
    ...recordedStacks(opts.parityDir),
  ];
  const input = await callTool<Record<string, string> & { low_confidence_keys?: string[] }>({
    feature: "selector-discovery",
    systemPrompt: skillFor("selector-discovery", stacks),
    userText: sections.join("\n\n"),
    maxTokens: 1500,
    tool: {
      name: DISCOVER_SELECTORS_TOOL.name,
      description: DISCOVER_SELECTORS_TOOL.description,
      inputSchema: DISCOVER_SELECTORS_TOOL.input_schema as unknown as Record<string, unknown>,
    },
  });
  if (!input) return null;
  const selectors: DiscoveredSelectors = {} as DiscoveredSelectors;
  for (const [snakeKey, camelKey] of Object.entries(SNAKE_TO_CAMEL)) {
    selectors[camelKey] = emptyToUndef(input[snakeKey]);
  }
  const knownCamelKeys = new Set<string>(Object.values(SNAKE_TO_CAMEL));
  const lowConfidenceKeys = (input.low_confidence_keys ?? [])
    .map((k) => SNAKE_TO_CAMEL[k] ?? k)
    .filter((k) => knownCamelKeys.has(k));
  if (lowConfidenceKeys.length > 0) selectors.lowConfidenceKeys = lowConfidenceKeys;
  // Sanity: the LLM commonly confuses the header cart icon with the
  // checkout button. If it returned the SAME selector (or a prefix match)
  // for both, drop checkoutButton — the cascade will fall back to defaults
  // / learned / LLM recovery at step 9 instead of clicking the cart icon
  // and going nowhere.
  if (
    selectors.checkoutButton &&
    selectors.minicartTrigger &&
    selectorsLikelyConflict(selectors.checkoutButton, selectors.minicartTrigger)
  ) {
    console.warn(
      `[discover-selectors] checkout_button == minicart_trigger (\`${selectors.checkoutButton}\`); dropping to avoid step-9 misclick`,
    );
    selectors.checkoutButton = undefined;
  }
  if (!existsSync(cacheDir)) mkdirSync(cacheDir, { recursive: true });
  const entry: SelectorCacheEntry = {
    schemaVersion: CACHE_SCHEMA_VERSION,
    createdAt: new Date().toISOString(),
    htmlFingerprint: fingerprint,
    selectors,
  };
  writeFileSync(cachePath, `${JSON.stringify(entry, null, 2)}\n`, "utf8");
  return selectors;
}

/**
 * Backward-compatible, home-only wrapper. Kept so every existing caller
 * (journey.ts, and any external script) keeps working unchanged.
 */
export async function discoverSelectorsFromUrl(
  url: string,
  html: string,
  opts: DiscoverOptions = {},
): Promise<DiscoveredSelectors | null> {
  return discoverSelectors({ home: url }, { home: html }, opts);
}

function cacheTtlMs(): number {
  const days = Number(process.env.PARITY_SELECTOR_CACHE_TTL_DAYS ?? DEFAULT_TTL_DAYS);
  return (Number.isFinite(days) && days > 0 ? days : DEFAULT_TTL_DAYS) * 24 * 60 * 60 * 1000;
}

/**
 * Load + validate a cache entry, applying every invalidation rule. Returns
 * null on any miss; a corrupt/legacy file is deleted so the next write
 * starts clean instead of silently short-circuiting discovery forever.
 */
function readCacheEntry(cachePath: string, currentFingerprint: string): SelectorCacheEntry | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(cachePath, "utf8"));
  } catch {
    console.warn(`[discover-selectors] cache corrompido em ${cachePath}; redescubrindo`);
    try {
      unlinkSync(cachePath);
    } catch {
      /* best-effort */
    }
    return null;
  }
  const result = SelectorCacheEntrySchema.safeParse(parsed);
  if (!result.success || result.data.schemaVersion !== CACHE_SCHEMA_VERSION) {
    // Legacy format (raw DiscoveredSelectors) or version bump — re-discover.
    console.warn(`[discover-selectors] cache em formato antigo em ${cachePath}; redescubrindo`);
    try {
      unlinkSync(cachePath);
    } catch {
      /* best-effort */
    }
    return null;
  }
  const entry = result.data;
  const age = Date.now() - Date.parse(entry.createdAt);
  if (!Number.isFinite(age) || age > cacheTtlMs()) return null; // TTL expired
  if (entry.htmlFingerprint !== currentFingerprint) return null; // site structure changed
  return entry;
}

/**
 * Persist a live-validation map (from `engine/validate-selectors.ts`) into
 * the `SelectorCacheEntry.validated` field of an already-written cache
 * entry, so a later `--refresh-selectors`-free run can see which selectors
 * were live-confirmed the last time discovery ran.
 *
 * Deliberately a separate step from `discoverSelectors()` rather than a
 * parameter on it: validation needs a live `Page` (a real browser context),
 * which doesn't exist yet at the point `discoverSelectors()` runs (pre-
 * browser, plain `fetch()` only) — the caller (`run.ts`) launches a
 * throwaway browser AFTER discovery returns, validates, then calls this to
 * fold the result back into the same cache file.
 */
export function persistSelectorValidation(
  homeUrl: string,
  validated: Partial<Record<keyof DiscoveredSelectors, boolean>>,
  cacheDir: string = CACHE_DIR,
): void {
  const host = safeHost(homeUrl);
  const cachePath = join(cacheDir, `selectors-${host}.json`);
  if (!existsSync(cachePath)) return;
  try {
    const parsed = SelectorCacheEntrySchema.safeParse(JSON.parse(readFileSync(cachePath, "utf8")));
    if (!parsed.success) return;
    const entry: SelectorCacheEntry = { ...parsed.data, validated };
    writeFileSync(cachePath, `${JSON.stringify(entry, null, 2)}\n`, "utf8");
  } catch {
    /* best-effort — a stale/missing cache file just means nothing to update */
  }
}

/**
 * Merge discovered selectors into an rc-style selectors map. EVERY
 * discovered key lands unless the user's .parityrc.json already sets it —
 * user overrides always win. Mutates and returns `target`.
 *
 * Extracted because run.ts and journey.ts each hand-merged only 7 of the
 * discovered keys (silently discarding search/pdpGallery/login keys), and
 * journey.ts additionally REPLACED the map, dropping unrelated user keys.
 */
export function mergeDiscoveredSelectors<
  T extends Partial<Record<keyof DiscoveredSelectors, string>>,
>(target: T, discovered: DiscoveredSelectors): T {
  for (const key of Object.keys(discovered) as (keyof DiscoveredSelectors)[]) {
    // Metadata, not a selector string — never merges into rc.selectors.
    if (key === "lowConfidenceKeys") continue;
    if (discovered[key] && target[key] === undefined) {
      target[key] = discovered[key] as T[keyof DiscoveredSelectors];
    }
  }
  return target;
}

/**
 * Two selectors "likely conflict" when they're identical, or when one is
 * a literal substring of the other (typical LLM mistake: returns the same
 * anchor with an extra attribute for one key and without for the other).
 */
function selectorsLikelyConflict(a: string, b: string): boolean {
  if (a === b) return true;
  const norm = (s: string) => s.replace(/\s+/g, "").toLowerCase();
  const na = norm(a);
  const nb = norm(b);
  return na.includes(nb) || nb.includes(na);
}

function emptyToUndef(v: string | undefined): string | undefined {
  if (v == null) return undefined;
  const trimmed = v.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

function safeHost(url: string): string {
  try {
    return new URL(url).hostname.replace(/[^a-z0-9.-]/gi, "_");
  } catch {
    return url.replace(/[^a-z0-9.-]/gi, "_").slice(0, 60);
  }
}
