import type { BrowserContext, Locator, Page } from "playwright";
import type { Platform } from "../../learned/platform.ts";
import type { LearnedSelectors } from "../../learned/repo.ts";
import { pickCategoryLink } from "../../llm/pick-plp.ts";
import { suggestRecovery } from "../../llm/recover-step.ts";
import { captureKey } from "../../checks/lib/pairing.ts";
import { productPathShape } from "../../checks/lib/product-evidence.ts";
import type {
  FlowName,
  PageCapture,
  ParityRc,
  Side,
  StepCapture,
  Viewport,
} from "../../types/schema.ts";
import { releaseAnimations, stabilizeCarousels } from "../carousel-stabilizer.ts";
import { capturePage, mergeInpSnapshot, readVitalsSnapshot } from "../collect.ts";
import { acceptCookieBanner } from "../cookie-banner.ts";
import {
  buildStructuredError,
  isInteractiveMode,
  promptForSelector,
} from "../interactive-selector-prompt.ts";
import { openMenu } from "../menu-links.ts";
import { vtexSelectors } from "../platforms/vtex.ts";
import { selectorsFor } from "../selectors.ts";
import type { SelectorKey } from "../selectors.ts";

/**
 * Sample `window.__parity_vitals` off `page` right now (no navigation) and
 * merge its `inp` into `cap.vitals` in place. Call this after a real click/
 * keypress and before anything that might navigate the page — `capturePage`
 * only ever reads vitals immediately after its own `page.goto`, so INP from
 * interactions a flow makes mid-visit (add-to-cart, open-minicart, SPA nav
 * click, login submit) was previously discarded (issue #184).
 */
export async function captureInpSnapshot(page: Page, cap: PageCapture): Promise<void> {
  cap.vitals = mergeInpSnapshot(cap.vitals, await readVitalsSnapshot(page));
}

/**
 * Stabilize any carousel/slider on the page and then take a screenshot.
 * All step screenshots in the journey go through this so that prod and
 * cand frames match at compare-time (issue #22).
 *
 * The stabilizer is raced against a 3s cap — if the page's JS queue is
 * wedged we'd rather snap a possibly-mis-framed shot than burn the
 * step's budget here. Cubic flagged the unbounded await on PR #32.
 * Errors are swallowed for the same reason: a screenshot missing is
 * worse than a screenshot mis-timed.
 */
export async function screenshotStable(
  page: Page,
  opts: { path: string; fullPage?: boolean; quality?: number },
): Promise<void> {
  await Promise.race([
    stabilizeCarousels(page).catch(() => undefined),
    new Promise<void>((resolve) => setTimeout(resolve, 3_000)),
  ]);
  // `quality` only applies to JPEG output (Playwright throws if it's passed for
  // a .png path) — gate on the extension so callers can keep shrinking big
  // full-page captures without special-casing at every call site.
  const isJpeg = /\.jpe?g$/i.test(opts.path);
  await page
    .screenshot({
      path: opts.path,
      fullPage: opts.fullPage ?? false,
      ...(isJpeg && opts.quality != null ? { quality: opts.quality } : {}),
    })
    .catch(() => undefined);
  // The flow keeps driving this page — a drawer frozen mid-slide for the
  // screenshot must still finish opening for the next step to click into it.
  await releaseAnimations(page);
}

export type StepProgressEvent =
  | { phase: "start"; name: string; index: number; total: number }
  | {
      phase: "end";
      name: string;
      index: number;
      total: number;
      status: StepCapture["status"];
      durationMs: number;
      note?: string;
    };

export interface FlowContext {
  baseUrl: string;
  /**
   * Host the test account is cached under. Prod and cand of a migration share the account backend,
   * so one account serves both: this is prod's host, not cand's (`localhost:4311` is no account key).
   */
  accountHost?: string;
  side: Side;
  viewport: Viewport;
  rc: ParityRc;
  ctx: BrowserContext;
  /** Output dir for screenshots/HARs of this flow */
  outDir: string;
  /** Stable identifier for the parent run — used to seed deterministic
   *  artifacts (e.g. the unicode no-results search term). Optional so
   *  legacy callers that didn't propagate it still work. */
  runId?: string;
  /** Optional learned selectors library (cascade integration) */
  learned?: LearnedSelectors;
  /** Optional detected platform for the prod side */
  platform?: Platform;
  /** The run's migration folder (`--plan-dir`): its recorded stacks reach step recovery. */
  parityDir?: string;
  /** Max LLM-driven step recoveries per flow */
  recoveryBudget?: number;
  /** Optional progress callback (each step start/end) */
  onStep?: (event: StepProgressEvent) => void;
  /**
   * When true, prod-side steps that get diagnosed as "cart genuinely
   * empty due to session/cookie quirk" (see `detectEmptyCartBanner`)
   * are marked `skipped` instead of `failed` — BUT only when prod and
   * cand agree on `cartRevealMode`. If the modes diverge, the flag is
   * a no-op so we never mask a real markup regression (issue #12).
   */
  acceptProdQuirks?: boolean;
  /**
   * `parity sweep`: where the login flow saves the Playwright storage state after a successful
   * login. The sweep's own flows don't need it (they share the context), but the `sweeper` agent
   * drives a separate browser and would otherwise have to log in again — with a second
   * invalid-credential attempt against the same account.
   */
  storageStatePath?: string;
  /**
   * `parity sweep --allow-order`: lets the checkout flow submit the order. Off, the flow stops at
   * the payment step with Pix selected. A config file cannot set this — see `ParityRc.checkout`.
   */
  allowOrder?: boolean;
  /**
   * Take a viewport screenshot before each purchase-journey action (`screenshotBeforePath`). Only
   * `parity journey` renders them, so everything else leaves this off and skips the cost.
   */
  beforeShots?: boolean;
}

const DEBUG_PARITY = process.env.DEBUG_PARITY === "1" || process.env.DEBUG_PARITY === "true";
const DEBUG_START = Date.now();
export function dlog(ctx: FlowContext, msg: string): void {
  if (!DEBUG_PARITY) return;
  const elapsed = ((Date.now() - DEBUG_START) / 1000).toFixed(1);
  process.stderr.write(`[+${elapsed}s ${ctx.viewport}/${ctx.side}] ${msg}\n`);
}

/** Race a Playwright op against a hard timer, since some CDP-backed ops
 *  outlive their declared timeouts when the page is wedged. */
export function withCap<T>(p: Promise<T>, capMs: number, fallback: T): Promise<T> {
  return Promise.race([
    p.catch(() => fallback),
    new Promise<T>((resolve) => setTimeout(() => resolve(fallback), capMs)),
  ]);
}

export const VARIANT_REQUIRED_TEXT_PATTERNS: RegExp[] = [
  /selecione um produto/i,
  /selecione um tamanho/i,
  /selecione uma cor/i,
  /selecione uma op[cç][aã]o/i,
  /select a size/i,
  /select a color/i,
  /select an option/i,
  /choose an option/i,
  /please select/i,
  /select size/i,
  /select color/i,
];

export const ADD_TO_CART_ERROR_PATTERNS: RegExp[] = [
  ...VARIANT_REQUIRED_TEXT_PATTERNS,
  /estoque esgotado/i,
  /out of stock/i,
  /indispon[ií]vel/i,
  /unavailable/i,
];

export const ADD_TO_CART_SUCCESS_PATTERNS: RegExp[] = [
  /produto adicionado/i,
  /adicionado ao carrinho/i,
  /adicionado [aà]\s+sacola/i,
  /added to cart/i,
  /added to bag/i,
  /item added/i,
  /successfully added/i,
];

export function selFor(ctx: FlowContext, key: SelectorKey): string[] {
  return selectorsFor(key, { rc: ctx.rc, learned: ctx.learned, platform: ctx.platform });
}

export function screenshotPath(ctx: FlowContext, label: string): string {
  const safe = label.replace(/[^a-z0-9_-]+/gi, "-").toLowerCase();
  return `${ctx.outDir}/${safe}-${ctx.viewport}-${ctx.side}.png`;
}

/**
 * Full captures taken by the dedicated `homepage` / `plp` / `pdp` flows, per
 * browser context. A context is one side × viewport for the whole flow
 * sequence (`run`, `e2e`), so this answers "did this run already capture this
 * page, on this side, at this viewport?" without threading state through every
 * command.
 *
 * Why it exists: purchase-journey walks home → PLP → PDP, and with
 * `--flows homepage,plp,pdp,purchase-journey` it re-ran a full `capturePage`
 * (scroll-to-load, full-page PNG, vitals, HTML) on pages those flows had just
 * captured — 150–186 s of a 190–230 s journey on store-d. Being pushed last,
 * that second copy was also the one every last-wins check (`pairCaptures`)
 * judged. The journey now only navigates there, and checks read the dedicated
 * flow's capture.
 *
 * Only a usable capture is reused: a page that answered and whose HTML was
 * read. A failed or empty dedicated capture leaves the journey to capture the
 * page itself, exactly as before, so the reuse never trades a real capture for
 * nothing.
 */
const DEDICATED_FLOWS: ReadonlySet<FlowName> = new Set<FlowName>(["homepage", "plp", "pdp"]);
const dedicatedCaptures = new WeakMap<BrowserContext, Map<string, PageCapture>>();

export function rememberDedicatedCaptures(
  flow: FlowName,
  ctx: BrowserContext,
  pages: PageCapture[],
): void {
  if (!DEDICATED_FLOWS.has(flow)) return;
  let byKey = dedicatedCaptures.get(ctx);
  if (!byKey) {
    byKey = new Map();
    dedicatedCaptures.set(ctx, byKey);
  }
  for (const p of pages) {
    if (p.pairKey || p.status < 200 || p.status >= 400 || !p.html) continue;
    // Last wins, like `pairCaptures`: what is stored here is what the checks read.
    byKey.set(captureKey(p), p);
  }
}

export interface PageVisit {
  /** The capture the checks read for this page — the dedicated flow's when `reused`. */
  cap: PageCapture;
  /** `cap` belongs to a dedicated flow: the caller must not push it into its pages again. */
  reused: boolean;
  status: number;
  finalUrl: string;
  durationMs: number;
  screenshotPath: string;
}

/**
 * Bring `page` to `url` for a journey step. When a dedicated flow already
 * captured this page in this context, do the light version — navigate, wait
 * for load + networkidle, viewport screenshot as step evidence — and hand back
 * the dedicated capture. Otherwise run the full `capturePage`, as the journey
 * always did: a journey-only run keeps its full captures.
 */
export async function captureOrVisit(
  page: Page,
  ctx: FlowContext,
  url: string,
  label: string,
): Promise<PageVisit> {
  const shot = screenshotPath(ctx, label);
  const prior = dedicatedCaptures
    .get(ctx.ctx)
    ?.get(captureKey({ url, viewport: ctx.viewport } as PageCapture));
  if (!prior) {
    const cap = await capturePage(page, {
      url,
      side: ctx.side,
      viewport: ctx.viewport,
      screenshotPath: shot,
    });
    return {
      cap,
      reused: false,
      status: cap.status,
      finalUrl: cap.finalUrl,
      durationMs: cap.durationMs,
      screenshotPath: cap.screenshotPath,
    };
  }
  const start = Date.now();
  // capturePage's waits up to its settle; the scroll, full-page shot, vitals
  // and HTML read are what the dedicated capture already holds.
  const response = await page
    .goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 })
    .catch(() => null);
  await page.waitForLoadState("load", { timeout: 12_000 }).catch(() => undefined);
  await page.waitForLoadState("networkidle", { timeout: 6_000 }).catch(() => undefined);
  await screenshotStable(page, { path: shot });
  return {
    cap: prior,
    reused: true,
    status: response?.status() ?? 0,
    finalUrl: page.url(),
    durationMs: Date.now() - start,
    screenshotPath: shot,
  };
}

export interface FlowResult {
  pages: PageCapture[];
  steps: StepCapture[];
}

export function makeSkipStep(
  step: number,
  name: string,
  ctx: FlowContext,
  note: string,
): StepCapture {
  return {
    step,
    name,
    side: ctx.side,
    viewport: ctx.viewport,
    status: "skipped",
    durationMs: 0,
    screenshotPath: "",
    note,
  };
}

/**
 * Links under the footer are institutional (/sobre, /prime, /trocas), never the
 * category the journey needs — but they are visible, so a learned or LLM-picked
 * `footer a[...]` selector once won `categoryLink` and sent step 2 to /sobre.
 * Excluding by ancestry (not by selector text) also covers a learned selector
 * that does not say "footer".
 */
export const NOT_A_CATEGORY_SCOPE = "footer, [role='contentinfo']";

const HIDDEN_MENU_LINKS = ["header a[href]", "nav a[href]"];
const MOBILE_DRAWER_LINKS = ["[role='dialog'] a[href]", "aside a[href]", "nav a[href]"];

export async function findCategoryUrl(
  page: Page,
  ctx: FlowContext,
): Promise<{ url: string; selector: string } | null> {
  let selectors = selFor(ctx, "categoryLink");
  if (ctx.viewport === "mobile") {
    // Mobile headers hide the category nav behind a hamburger; what stays
    // visible is login/cart, which the picker then took for a category (#478).
    // The opened drawer is often portalled outside <header>, so widen the
    // search to it — pickCategoryLink drops account/cart links either way.
    if (await openMenu(page)) selectors = [...selectors, ...MOBILE_DRAWER_LINKS];
  }
  const collect = (sels: string[]) =>
    collectCandidateLinks(page, sels, 12, { excludeWithin: NOT_A_CATEGORY_SCOPE });
  let candidates = await collect(selectors);
  // Desktop headers can hide categories behind a hamburger too (store-d: the
  // header holds only logo, search, account and cart). With the footer ruled
  // out, opening the menu is the only path left to a category — taken only
  // when nothing else matched, so headers with a visible nav are untouched.
  if (candidates.length === 0 && ctx.viewport !== "mobile" && (await openMenu(page))) {
    candidates = await collect([...selectors, ...MOBILE_DRAWER_LINKS]);
  }
  const pick = async (from: typeof candidates) => {
    if (from.length === 0) return null;
    const picked = await pickCategoryLink(from.map((c) => ({ text: c.text, href: c.href })));
    const original = picked && from.find((c) => c.href === picked.href);
    return original ? { url: original.href, selector: original.selector } : null;
  };
  const seen = await pick(candidates);
  if (seen) return seen;
  // A closed menu no trigger of ours opens still holds the store's categories in the DOM. The journey only
  // navigates to the address, never clicks the link, so a hidden one serves, and only when no visible one did.
  const hidden = await collectCandidateLinks(page, HIDDEN_MENU_LINKS, 40, {
    excludeWithin: NOT_A_CATEGORY_SCOPE,
    hidden: true,
  });
  const shaped = hidden.filter((c) => isCategoryShaped(c.href, page.url()));
  // A menu opens with campaigns (/novidades, /ofertas) as often as with a category. The one whose own sub-categories
  // are in the same menu is a category for sure, so those go first.
  const path = (href: string) => new URL(href).pathname.replace(/\/+$/, "");
  const parents = shaped.filter((c) => shaped.some((o) => path(o.href).startsWith(`${path(c.href)}/`)));
  return pick(parents.length ? parents : shaped);
}

/** A link of this site, other than its home and its products. */
function isCategoryShaped(href: string, home: string): boolean {
  const u = new URL(href);
  return u.origin === new URL(home).origin && u.pathname !== "/" && productPathShape(href) !== "product";
}

export async function findProductUrl(
  page: Page,
  ctx: FlowContext,
): Promise<{ url: string; selector: string } | null> {
  const card = await firstVisibleHref(page, selFor(ctx, "productCard"));
  if (card) return card;
  // A store with no <main> and no card markup of ours: the same `/p` convention anywhere but the menus, whose links
  // are not this page's products.
  const [link] = await collectCandidateLinks(page, ["a[href$='/p']", "a[href*='/p?']"], 1, {
    excludeWithin: `header, nav, ${NOT_A_CATEGORY_SCOPE}`,
  });
  return link ? { url: link.href, selector: link.selector } : null;
}

/** How many visible matches per selector are read when ranking product links. */
const MAX_PRODUCT_LINKS = 30;

async function firstVisibleHref(
  page: Page,
  selectors: string[],
): Promise<{ url: string; selector: string } | null> {
  // A loose selector (LLM discovery proposed `a[href*="/p"]` on store-d) also
  // matches menu links like `/roupas/polos`, and the first visible one was a
  // PLP that step 3 then measured as a PDP. Prefer a match whose path looks
  // like a product, from any selector; with none, keep the old answer — the
  // first visible match of the highest-priority selector.
  let fallback: { url: string; selector: string } | null = null;
  for (const sel of selectors) {
    try {
      const visible = page.locator(sel).filter({ visible: true });
      const n = Math.min(await visible.count(), MAX_PRODUCT_LINKS);
      for (let i = 0; i < n; i++) {
        const href = await visible.nth(i).getAttribute("href").catch(() => null);
        if (!href) continue;
        let url: string;
        try {
          url = new URL(href, page.url()).toString();
        } catch {
          continue;
        }
        if (productPathShape(url) === "product") return { url, selector: sel };
        fallback ??= { url, selector: sel };
      }
    } catch {
      /* try next selector */
    }
  }
  return fallback;
}

export async function firstVisible(page: Page, selectors: string[]): Promise<string | null> {
  for (const sel of selectors) {
    try {
      const el = page.locator(sel).first();
      if (await el.isVisible({ timeout: 1_000 }).catch(() => false)) {
        return sel;
      }
    } catch {
      /* try next */
    }
  }
  return null;
}

export async function firstVisibleLocator(
  page: Page,
  selectors: string[],
): Promise<{ locator: Locator; selector: string } | null> {
  for (const sel of selectors) {
    try {
      // The first DOM match is often a hidden twin — the desktop trigger on mobile (`hidden
      // sm:flex`) or a modal-backdrop label — and `.first().isVisible()` then rejects a selector
      // whose visible match sits right behind it.
      const visible = page.locator(sel).filter({ visible: true });
      const n = Math.min(await visible.count(), MAX_VISIBLE_TWINS);
      // "Visible" to Playwright only means a non-empty box. A deco PDP renders
      // add-to-cart twice — a sticky-bar copy translated to y=-48 and the real
      // one — and both are "visible"; clicking the first added nothing. Prefer
      // the twin that is actually on screen, falling back to the first visible
      // one so nothing that matched before stops matching. Priority ACROSS
      // selectors is unchanged: only twins of the same selector are reordered.
      for (let i = 0; i < n; i++) {
        if (await isOnScreen(visible.nth(i))) return { locator: visible.nth(i), selector: sel };
      }
      if (n > 0) return { locator: visible.first(), selector: sel };
    } catch {
      /* try next */
    }
  }
  return null;
}

/** How many visible twins of one selector are probed for an on-screen one. */
const MAX_VISIBLE_TWINS = 5;

/** True when a client rect overlaps the viewport by at least one pixel. */
export function rectIntersectsViewport(
  r: { top: number; left: number; bottom: number; right: number; width: number; height: number },
  vw: number,
  vh: number,
): boolean {
  return r.width > 0 && r.height > 0 && r.bottom > 0 && r.right > 0 && r.top < vh && r.left < vw;
}

async function isOnScreen(el: Locator): Promise<boolean> {
  // Scroll first: a below-the-fold buy button is the normal case on mobile and
  // must still win. What scrolling cannot fix is a twin parked off-screen by a
  // transform — that one stays outside and loses to its on-screen sibling.
  await el.scrollIntoViewIfNeeded({ timeout: 1_000 }).catch(() => undefined);
  const box = await el.evaluate(readViewportBox).catch(() => null);
  return box ? rectIntersectsViewport(box.r, box.vw, box.vh) : false;
}

/** Element rect + viewport size. Self-contained: runs inside the page. */
export function readViewportBox(e: Element) {
  const r = e.getBoundingClientRect();
  return {
    r: { top: r.top, left: r.left, bottom: r.bottom, right: r.right, width: r.width, height: r.height },
    vw: window.innerWidth,
    vh: window.innerHeight,
  };
}

export async function collectCandidateLinks(
  page: Page,
  selectors: string[],
  limit = 12,
  opts: { excludeWithin?: string; /** Read hidden links too. */ hidden?: boolean } = {},
): Promise<{ text: string; href: string; selector: string }[]> {
  const { excludeWithin, hidden } = opts;
  const out: { text: string; href: string; selector: string }[] = [];
  const seenHrefs = new Set<string>();
  for (const sel of selectors) {
    if (out.length >= limit) break;
    try {
      const elements = page.locator(sel);
      const count = await elements.count();
      for (let i = 0; i < count && out.length < limit; i++) {
        const el = elements.nth(i);
        if (!hidden && !(await el.isVisible({ timeout: 250 }).catch(() => false))) continue;
        if (
          excludeWithin &&
          (await el.evaluate((e, s) => !!e.closest(s), excludeWithin).catch(() => false))
        ) {
          continue;
        }
        const href = await el.getAttribute("href").catch(() => null);
        if (!href) continue;
        let abs = href;
        try {
          abs = new URL(href, page.url()).toString();
        } catch {
          continue;
        }
        if (seenHrefs.has(abs)) continue;
        seenHrefs.add(abs);
        // `innerText` of a hidden element is empty in some engines; `textContent` is not.
        const raw = hidden ? el.evaluate((e) => e.textContent ?? "") : el.innerText();
        const text = (await raw.catch(() => "")).trim().slice(0, 60);
        out.push({ text, href: abs, selector: sel });
      }
    } catch {
      /* try next */
    }
  }
  return out;
}

export async function fillCep(page: Page, selector: string, cep: string): Promise<boolean> {
  try {
    await page.locator(selector).first().fill(cep, { timeout: 3_000 });
    await page
      .locator(selector)
      .first()
      .press("Enter")
      .catch(() => undefined);
    await page.waitForTimeout(3_000);
    return true;
  } catch {
    return false;
  }
}

/**
 * Heuristic: does this page actually look like a PDP, or is it a landing
 * page that happens to live under a product URL? Used to skip add-to-cart
 * honestly (and stop burning LLM recovery budget) when the runner lands
 * on the wrong page type. Returns `isLanding: true` only when MULTIPLE
 * signals agree — a real PDP missing one signal (rare) shouldn't be
 * mis-flagged.
 *
 *   PDP signals (any of these = "looks like a PDP"):
 *     - schema:Product JSON-LD in <head>
 *     - itemtype containing "Product"
 *     - any <form> with a CTA-looking button inside
 *     - price-ish text near the top (R$ NN.NN, $XX, EUR, etc)
 *     - a <select>/<input type="number"> for variant/quantity
 *
 * If FEWER THAN 2 PDP signals are present AND no buy button was found,
 * treat as landing.
 */
export async function detectLandingPage(
  page: Page,
): Promise<{ isLanding: boolean; reasons: string[] }> {
  const reasons: string[] = [];
  let pdpSignalCount = 0;

  try {
    const hasSchema = await page
      .locator("script[type='application/ld+json']:has-text('\"@type\":\"Product\"')")
      .first()
      .count()
      .catch(() => 0);
    if (hasSchema > 0) pdpSignalCount++;
    else reasons.push("no schema:Product JSON-LD");
  } catch {
    reasons.push("no schema:Product JSON-LD");
  }

  try {
    const hasItemtype = await page.locator("[itemtype*='Product']").first().count();
    if (hasItemtype > 0) pdpSignalCount++;
  } catch {
    /* skip */
  }

  try {
    const hasForm = await page.locator("form:has(button)").first().count();
    if (hasForm > 0) pdpSignalCount++;
    else reasons.push("no <form> with button");
  } catch {
    reasons.push("no <form> with button");
  }

  try {
    const bodyText = await page.locator("body").innerText({ timeout: 500 });
    if (/R\$\s*\d+|\$\s*\d+\.\d{2}|€\s*\d+|\bUSD\s*\d+/i.test(bodyText)) {
      pdpSignalCount++;
    } else {
      reasons.push("no price text (R$ / $ / €)");
    }
  } catch {
    reasons.push("no price text (R$ / $ / €)");
  }

  try {
    const hasVariantInput = await page
      .locator("select, input[type='number'], input[type='radio']")
      .first()
      .count();
    if (hasVariantInput > 0) pdpSignalCount++;
  } catch {
    /* skip */
  }

  return { isLanding: pdpSignalCount < 2, reasons };
}

/**
 * Click a locator and, if the click triggered a navigation, wait for the
 * new page to settle. Used for variant pickers that are rendered as
 * `<a href=".../p?skuId=N">` links (Deco TanStack pattern) instead of
 * radio buttons — clicking navigates to a different SKU URL and the next
 * step needs to run against the new page, not the pre-nav one.
 *
 * When the click doesn't navigate (button radio case), the
 * `waitForNavigation` rejects on the timeout and we just continue.
 */
export async function clickAndMaybeWait(
  page: Page,
  locator: Locator,
  _label: string,
  act: () => Promise<unknown> = () => locator.click({ timeout: 2_000 }),
): Promise<void> {
  await Promise.allSettled([
    page.waitForNavigation({ timeout: 5_000, waitUntil: "domcontentloaded" }),
    act(),
  ]);
  // Brief settle period for SPAs that update via History API without
  // firing a full navigation but still need a tick to re-render.
  await page.waitForTimeout(600);
}

/**
 * Ask the LLM to recover from a failed selector lookup. Returns a usable
 * locator + the suggested selector string, or null if the recovery failed.
 */
/**
 * Universal "find this element" helper.
 *
 * Cascade:
 *   1. If `key` is set, try the SelectorKey cascade (override → learned → defaults).
 *   2. If `extraSelectors` is set, try those next.
 *   3. If `budget.remaining > 0`, ask the LLM to find an element matching `intent`.
 *
 * Returns `{ locator, selector, recoveredByLlm }` on first match, `null` otherwise.
 * Mutates `budget.remaining` (decrements) only when the LLM recovery succeeds —
 * matches the existing `attemptRecovery` calling convention.
 *
 * Usage:
 *   const hit = await findElement(page, ctx, {
 *     key: "searchInput",
 *     intent: "Input <input> de busca onde o usuário digita o termo (não confundir com email/CEP).",
 *     budget,
 *   });
 *   if (hit) await hit.locator.click();
 */
export async function findElement(
  page: Page,
  ctx: FlowContext,
  opts: {
    /** Optional selector key — when set, runs the override→learned→defaults cascade first. */
    key?: SelectorKey;
    /** Description of what we want, in PT-BR (used as the LLM recovery prompt). */
    intent: string;
    /** Optional explicit selectors to try AFTER the key's cascade. */
    extraSelectors?: string[];
    /** Shared LLM-recovery budget for the parent flow. Decremented on successful recovery. */
    budget: { remaining: number };
    /** Optional name surfaced in trace logs. Defaults to "find-element". */
    stepName?: string;
  },
): Promise<{ locator: Locator; selector: string; recoveredByLlm: boolean } | null> {
  const tried: string[] = [];

  if (opts.key) {
    const cascade = selFor(ctx, opts.key);
    tried.push(...cascade);
    const hit = await firstVisibleLocator(page, cascade);
    if (hit) return { ...hit, recoveredByLlm: false };
  }

  if (opts.extraSelectors && opts.extraSelectors.length > 0) {
    tried.push(...opts.extraSelectors);
    const hit = await firstVisibleLocator(page, opts.extraSelectors);
    if (hit) return { ...hit, recoveredByLlm: false };
  }

  if (opts.budget.remaining > 0) {
    const recovered = await attemptRecovery(
      page,
      ctx,
      opts.stepName ?? "find-element",
      opts.intent,
      tried,
    );
    if (recovered) {
      opts.budget.remaining--;
      return { ...recovered, recoveredByLlm: true };
    }
  }

  // Everything failed. Issue #72 built both exits for this moment and neither was ever wired:
  // a TTY human gets asked for the selector, and anyone else (an agent, CI) gets a machine-readable
  // record instead of a bare "element not found" with no context to act on.
  if (opts.key) {
    const supplied = await resolveMissingSelector(page, opts.key, opts.intent, tried);
    if (supplied) {
      const el = page.locator(supplied).filter({ visible: true }).first();
      if (await el.isVisible({ timeout: 2_000 }).catch(() => false)) {
        return { locator: el, selector: supplied, recoveredByLlm: false };
      }
    }
  }
  return null;
}

/** One report per selector key per process — the same key fails on every viewport and every flow. */
const reportedMissing = new Set<string>();

/**
 * Ask for the missing selector, or emit the structured error. Returns a selector when a human typed
 * one (already persisted to `.parityrc.json` by the prompt), otherwise null.
 */
async function resolveMissingSelector(
  page: Page,
  key: SelectorKey,
  intent: string,
  tried: string[],
): Promise<string | null> {
  const input = {
    selectorKey: key,
    intendedAction: intent,
    alreadyTried: tried,
    pageUrl: page.url(),
    htmlSnapshot: await page.content().catch(() => ""),
  };

  if (isInteractiveMode()) {
    return await promptForSelector(input).catch(() => null);
  }

  if (reportedMissing.has(key)) return null;
  reportedMissing.add(key);
  // stderr as one JSON line: an agent reads it without parsing the whole run log, and it does not
  // pollute stdout for callers piping structured output.
  process.stderr.write(`${JSON.stringify(buildStructuredError(input))}\n`);
  return null;
}

export async function attemptRecovery(
  page: Page,
  ctx: FlowContext,
  stepName: string,
  intendedAction: string,
  alreadyTried: string[],
  diagnostics?: string,
): Promise<{ locator: Locator; selector: string } | null> {
  let html = "";
  try {
    html = await page.content();
  } catch {
    return null;
  }
  const suggestion = await suggestRecovery({
    stepName,
    intendedAction,
    html,
    url: page.url(),
    platform: ctx.platform,
    parityDir: ctx.parityDir,
    alreadyTried,
    diagnostics,
  });
  if (!suggestion) return null;
  try {
    const el = page.locator(suggestion.selector).filter({ visible: true }).first();
    if (await el.isVisible({ timeout: 2_000 }).catch(() => false)) {
      return { locator: el, selector: suggestion.selector };
    }
  } catch {
    /* selector invalid or not found */
  }
  return null;
}

export interface StepActionResult {
  /** True if some action was actually performed (click/fill/press). */
  performed: boolean;
  /** Selector string that worked (CSS or Playwright). Empty if nothing matched. */
  selector: string;
  /** Action actually executed. */
  action: "click" | "fill" | "press";
  /** Whether the selector came from LLM recovery (so the caller can promote). */
  recoveredByLlm: boolean;
}

/**
 * Generic per-step action driver: tries the baked-in/learned selectors first,
 * then calls the LLM as a fallback when nothing matched (budget permitting),
 * and performs the requested action (click | fill | press) so the caller
 * doesn't have to. Returns what was done + the selector used so the
 * promotion loop can persist it across runs.
 *
 * Use this for ANY step where a missing element should trigger an LLM
 * recovery attempt — the user explicitly wants every failing step retried.
 */
export async function attemptStepAction(args: {
  page: Page;
  ctx: FlowContext;
  stepName: string;
  intendedAction: string;
  selectorKey: SelectorKey;
  action: "click" | "fill" | "press";
  /** Value to fill (for "fill") or key to press (for "press"). */
  value?: string;
  /** Mutable counter — decremented when LLM is invoked. */
  recoveryBudget: { remaining: number };
}): Promise<StepActionResult> {
  const { page, ctx, stepName, intendedAction, selectorKey, action, value, recoveryBudget } = args;
  const selectors = selFor(ctx, selectorKey);

  // Phase 1: try the baked-in/learned cascade.
  for (const sel of selectors) {
    try {
      const el = page.locator(sel).first();
      if (!(await el.isVisible({ timeout: 800 }).catch(() => false))) continue;
      const ok = await performAction(el, action, value);
      if (ok) {
        return { performed: true, selector: sel, action, recoveredByLlm: false };
      }
    } catch {
      /* try next */
    }
  }

  // Phase 2: LLM fallback (budget-gated).
  if (recoveryBudget.remaining <= 0) {
    return { performed: false, selector: "", action, recoveredByLlm: false };
  }
  let html = "";
  try {
    html = await page.content();
  } catch {
    return { performed: false, selector: "", action, recoveredByLlm: false };
  }
  const suggestion = await suggestRecovery({
    stepName,
    intendedAction,
    html,
    url: page.url(),
    platform: ctx.platform,
    parityDir: ctx.parityDir,
    alreadyTried: selectors,
  });
  if (!suggestion) {
    return { performed: false, selector: "", action, recoveredByLlm: false };
  }
  recoveryBudget.remaining--;
  // The LLM is allowed to override the requested action (e.g. it may decide
  // "fill" makes more sense than "click" given the markup). Trust it within
  // the bounds of what performAction supports.
  const llmAction = suggestion.action ?? action;
  const llmValue = suggestion.value ?? value;
  try {
    const el = page.locator(suggestion.selector).filter({ visible: true }).first();
    if (!(await el.isVisible({ timeout: 2_000 }).catch(() => false))) {
      return { performed: false, selector: "", action: llmAction, recoveredByLlm: false };
    }
    const ok = await performAction(el, llmAction, llmValue);
    if (ok) {
      return {
        performed: true,
        selector: suggestion.selector,
        action: llmAction,
        recoveredByLlm: true,
      };
    }
  } catch {
    /* invalid selector or runtime error */
  }
  return { performed: false, selector: "", action: llmAction, recoveredByLlm: false };
}

async function performAction(
  el: Locator,
  action: "click" | "fill" | "press",
  value: string | undefined,
): Promise<boolean> {
  try {
    if (action === "click") {
      await el.click({ timeout: 3_000 });
      return true;
    }
    if (action === "fill") {
      await el.fill(value ?? "", { timeout: 3_000 });
      // Some controls only react to keyboard "Enter" (zip-code triggers).
      await el.press("Enter", { timeout: 1_500 }).catch(() => undefined);
      return true;
    }
    if (action === "press") {
      await el.press(value ?? "Enter", { timeout: 1_500 });
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

// ─────────────────────────────────────────────────────────────────────
// Product title extraction + cart validation
//
// Ported from upstream (PR #10) so this branch keeps the "did the right
// product end up in the cart?" assertion. Without it the cart steps
// only check that a cart UI opened, which lets a broken add-to-cart
// (wrong SKU added, session not persisted, etc) slip through silently.
// ─────────────────────────────────────────────────────────────────────

const GENERIC_TITLE_PATTERNS = [
  /^p[áa]gina de produto/i,
  /^product page/i,
  /^carregando/i,
  /^loading/i,
  /^undefined/i,
  /^home$/i,
];

function looksGeneric(s: string): boolean {
  const t = s.trim();
  return GENERIC_TITLE_PATTERNS.some((re) => re.test(t));
}

export async function extractProductTitle(page: Page): Promise<string | null> {
  await page.waitForSelector("h1", { timeout: 2_500, state: "attached" }).catch(() => undefined);

  const visibleSelectors = [
    "main h1",
    "h1[class*='product' i]",
    "h1.product-title",
    "[itemprop='name'][data-product-name]",
    "[data-product-name]",
    "[data-fs-product-title]",
    "[itemprop='name']",
    vtexSelectors.productTitle,
    "h1",
  ];
  for (const sel of visibleSelectors) {
    try {
      const el = page.locator(sel).first();
      const visible = await withCap(
        el.isVisible({ timeout: 250 }).catch(() => false),
        400,
        false,
      );
      if (!visible) continue;
      const text = await withCap(
        el.innerText().catch(() => ""),
        500,
        "",
      );
      const clean = text.trim();
      if (clean.length > 3 && !looksGeneric(clean)) return clean;
    } catch {
      /* try next */
    }
  }
  // JSON-LD Product.name fallback.
  try {
    const jsonLdName = await withCap(
      page.evaluate(() => {
        const scripts = Array.from(document.querySelectorAll('script[type="application/ld+json"]'));
        for (const s of scripts) {
          try {
            const data = JSON.parse((s as HTMLScriptElement).textContent ?? "{}");
            const items = Array.isArray(data) ? data : [data];
            for (const item of items) {
              const product =
                item?.["@graph"]?.find?.((x: { "@type"?: string }) => x?.["@type"] === "Product") ??
                item;
              if (product?.["@type"] === "Product" && typeof product.name === "string") {
                return product.name as string;
              }
            }
          } catch {
            /* skip malformed */
          }
        }
        return null;
      }),
      1_000,
      null,
    );
    if (jsonLdName && jsonLdName.trim().length > 3 && !looksGeneric(jsonLdName)) {
      return jsonLdName.trim();
    }
  } catch {
    /* fall through */
  }
  try {
    const og = await withCap(
      page
        .locator("meta[property='og:title']")
        .first()
        .getAttribute("content")
        .catch(() => null),
      500,
      null,
    );
    if (og && og.trim().length > 3 && !looksGeneric(og)) return og.trim();
  } catch {
    /* fall through */
  }
  const docTitle = await withCap(
    page.title().catch(() => ""),
    500,
    "",
  );
  if (docTitle.trim().length > 3 && !looksGeneric(docTitle)) return docTitle.trim();
  return null;
}

/**
 * Built-in overlay patterns closed by {@link dismissOverlays}. Deliberately
 * narrow (cookie/consent/toast/alertdialog) — NOT generic `[role='dialog']`
 * or `[class*='modal']`, because this runs after opening the cart and those
 * would match the cart drawer itself. Site-specific popups (newsletter,
 * discount) go in `.parityrc.json` `overlaySelectors` (#145); unnamed popups
 * that actually intercept a click are handled structurally (#146,
 * {@link dismissBlockingOverlay}).
 */
const DEFAULT_OVERLAY_SELECTORS = [
  "[class*='cookie' i][class*='banner' i]",
  "[class*='cookie' i][class*='consent' i]",
  "[id*='cookie' i][class*='banner' i]",
  "[role='alertdialog']:visible",
  "[class*='toast' i]:visible",
  "[class*='snackbar' i]:visible",
  "[class*='added-to-cart' i]:visible",
  "[class*='product-added' i]:visible",
  // Generic signup/discount modals (issue #145) — matched by intent-naming
  // that a cart drawer never uses.
  "[id*='newsletter' i]:visible",
  "[class*='newsletter' i]:visible",
  "[id*='signup-popup' i]:visible",
  "[class*='signup' i][class*='popup' i]:visible",
];

/** Close-button affordances tried when dismissing an overlay (broadened per #146). */
const CLOSE_BUTTON_SELECTOR =
  "button[aria-label*='close' i], [aria-label*='close' i], button[aria-label*='fechar' i], [aria-label*='fechar' i], [data-close], [data-dismiss], [data-qa-dismiss], button[class*='close' i], button:has-text('×'), button:has-text('✕')";

/**
 * Effective overlay-selector list: built-in defaults + user
 * `.parityrc.json` `overlaySelectors`, deduped, defaults first (#145).
 */
export function overlaySelectorsFor(rc: FlowContext["rc"]): string[] {
  const extra = rc?.overlaySelectors ?? [];
  return [...new Set([...DEFAULT_OVERLAY_SELECTORS, ...extra])];
}

/**
 * Structured record of an overlay dismissal, logged into the step's
 * `flowCapture` detail so a report always shows WHY a click was intercepted —
 * even when dismissal succeeded (a silent successful dismiss would otherwise
 * be invisible, and a failed one just reads as "no-signal"). Issue #146.
 */
export interface OverlayDismissal {
  /** Why we acted: the intended click point was covered, or a named overlay matched. */
  reason: "click-point-intercepted" | "selector-match";
  /** Topmost/overlay element descriptor for the report. */
  tag: string;
  id?: string;
  className?: string;
  /** Whether the overlay covers >60% of the viewport (backdrop dismiss won't help). */
  fullViewport?: boolean;
  /** How we tried to close it (last attempt if `dismissed` is false). */
  method: "escape" | "close-button" | "backdrop-click" | "neutralized";
  /** Did the intercepting overlay actually clear? */
  dismissed: boolean;
}

interface BlockerInfo {
  tag: string;
  id?: string;
  className?: string;
  fullViewport: boolean;
}

/**
 * Structural interception check (#146): is something other than `target`
 * (or a descendant of it) the topmost element at `target`'s click point?
 * Shape-agnostic — no class/id name matching. Returns the covering overlay's
 * outermost positioned ancestor, or `null` when the target is clickable.
 */
async function blockerAtTarget(target: Locator): Promise<BlockerInfo | null> {
  return await withCap(
    target
      .evaluate((el) => {
        const node = el as HTMLElement;
        const rect = node.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) return null;
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height / 2;
        const top = document.elementFromPoint(cx, cy) as HTMLElement | null;
        // Clickable: topmost is the target itself or a descendant of it.
        if (!top || top === node || node.contains(top)) return null;
        // Walk up from the intercepting element to the outermost
        // fixed/sticky/absolute ancestor — the overlay/backdrop root.
        let cur: HTMLElement | null = top;
        let overlay: HTMLElement = top;
        while (cur && cur !== document.body) {
          const pos = getComputedStyle(cur).position;
          if (pos === "fixed" || pos === "sticky" || pos === "absolute") overlay = cur;
          cur = cur.parentElement;
        }
        const r = overlay.getBoundingClientRect();
        const coverage = (r.width * r.height) / (window.innerWidth * window.innerHeight);
        const cls = typeof overlay.className === "string" ? overlay.className : "";
        return {
          tag: overlay.tagName.toLowerCase(),
          id: overlay.id || undefined,
          className: cls ? cls.slice(0, 120) : undefined,
          fullViewport: coverage > 0.6,
        } as BlockerInfo;
      })
      .catch(() => null),
    2_000,
    null,
  );
}

/**
 * Find an icon/close control inside the overlay intercepting `target` — a
 * SMALL clickable (≤72px) near a corner, prioritising ones whose
 * label/class/text looks close-like, then the one nearest the top-right (the
 * conventional close position). Catches unnamed close buttons (e.g. a bare
 * `<button><svg/></button>` with no aria-label) that name-based selectors
 * miss — the store-c DaisyUI drawer case. Returns viewport coords to click,
 * or `null`. Issue #146.
 */
async function findOverlayCloseControl(target: Locator): Promise<{ x: number; y: number } | null> {
  return await withCap(
    target
      .evaluate((el) => {
        const node = el as HTMLElement;
        const rect = node.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) return null;
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height / 2;
        const top = document.elementFromPoint(cx, cy) as HTMLElement | null;
        if (!top || top === node || node.contains(top)) return null;
        let cur: HTMLElement | null = top;
        let overlay: HTMLElement = top;
        while (cur && cur !== document.body) {
          const pos = getComputedStyle(cur).position;
          if (pos === "fixed" || pos === "sticky" || pos === "absolute") overlay = cur;
          cur = cur.parentElement;
        }
        const orect = overlay.getBoundingClientRect();
        const clickables = Array.from(
          overlay.querySelectorAll("button, a, [role='button']"),
        ) as HTMLElement[];
        let best: { x: number; y: number; score: number } | null = null;
        for (const c of clickables) {
          const r = c.getBoundingClientRect();
          if (r.width === 0 || r.height === 0 || r.width > 72 || r.height > 72) continue;
          const label = `${c.getAttribute("aria-label") ?? ""} ${
            typeof c.className === "string" ? c.className : ""
          } ${c.textContent ?? ""}`.toLowerCase();
          const named = /close|fechar|dismiss|×|✕/.test(label);
          // Distance to the overlay's top-right corner (smaller = better).
          const distTopRight = Math.hypot(orect.right - r.right, r.top - orect.top);
          const score = (named ? 0 : 100_000) + distTopRight;
          if (!best || score < best.score) {
            best = { x: r.left + r.width / 2, y: r.top + r.height / 2, score };
          }
        }
        return best ? { x: best.x, y: best.y } : null;
      })
      .catch(() => null),
    2_000,
    null,
  );
}

/**
 * Last resort (#146): when every polite dismissal has failed, hide the
 * overlay that is actually covering `target`'s click point. Guarded — it
 * NEVER hides an ancestor of the target (that would hide the target too), so
 * it only removes a genuinely separate interceptor (a modal backdrop, a promo
 * drawer). Can't manufacture a false success: the add-to-cart step still
 * requires a real confirmation signal afterward. Returns whether it hid
 * something.
 */
async function neutralizeBlockerAtTarget(target: Locator): Promise<boolean> {
  return await withCap(
    target
      .evaluate((el) => {
        const node = el as HTMLElement;
        const rect = node.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) return false;
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height / 2;
        const top = document.elementFromPoint(cx, cy) as HTMLElement | null;
        if (!top || top === node || node.contains(top)) return false;
        let cur: HTMLElement | null = top;
        let overlay: HTMLElement = top;
        while (cur && cur !== document.body) {
          const pos = getComputedStyle(cur).position;
          if (pos === "fixed" || pos === "sticky" || pos === "absolute") overlay = cur;
          cur = cur.parentElement;
        }
        // Never hide an ancestor of the target (would hide the target too).
        if (overlay.contains(node)) return false;
        overlay.style.setProperty("display", "none", "important");
        return true;
      })
      .catch(() => false),
    2_000,
    false,
  );
}

/**
 * When a click at `target` is being intercepted by an overlay (detected
 * structurally, not by name), try to clear it least-destructive-first —
 * Escape, a named close button, an icon/geometry close control inside the
 * overlay, a backdrop click, and finally (guarded) hiding the interceptor
 * outright — re-checking interception after each. Returns
 * an {@link OverlayDismissal} describing what was found and whether it
 * cleared, or `null` when nothing was blocking the target. Issue #146.
 */
export async function dismissBlockingOverlay(
  page: Page,
  ctx: FlowContext,
  target: Locator,
): Promise<OverlayDismissal | null> {
  const blocker = await blockerAtTarget(target);
  if (!blocker) return null;
  const base = {
    reason: "click-point-intercepted" as const,
    tag: blocker.tag,
    id: blocker.id,
    className: blocker.className,
    fullViewport: blocker.fullViewport,
  };
  const cleared = async () => (await blockerAtTarget(target)) === null;

  // 1. Escape — closes most modal implementations without hunting for a button.
  await page.keyboard.press("Escape").catch(() => undefined);
  await page.waitForTimeout(300);
  if (await cleared()) {
    dlog(ctx, `  overlay: dismissed via Escape (${describe(blocker)})`);
    return { ...base, method: "escape", dismissed: true };
  }

  // 2. Close-like button anywhere on the page (fallback, broadened selectors).
  const closer = page.locator(CLOSE_BUTTON_SELECTOR).first();
  if (
    await withCap(
      closer.isVisible({ timeout: 300 }).catch(() => false),
      500,
      false,
    )
  ) {
    await closer.click({ timeout: 1_500 }).catch(() => undefined);
    await page.waitForTimeout(300);
    if (await cleared()) {
      dlog(ctx, `  overlay: dismissed via close button (${describe(blocker)})`);
      return { ...base, method: "close-button", dismissed: true };
    }
  }

  // 2b. Icon/geometry close control inside the overlay (unnamed X buttons that
  //     name-based selectors miss — e.g. a bare `<button><svg/></button>`).
  const closeXY = await findOverlayCloseControl(target);
  if (closeXY) {
    await page.mouse.click(closeXY.x, closeXY.y).catch(() => undefined);
    await page.waitForTimeout(300);
    if (await cleared()) {
      dlog(ctx, `  overlay: dismissed via icon close control (${describe(blocker)})`);
      return { ...base, method: "close-button", dismissed: true };
    }
  }

  // 3. Backdrop click at a top-left corner. Even a full-viewport overlay is
  //    often a click-to-dismiss backdrop (e.g. a DaisyUI `drawer-overlay`
  //    label that closes the drawer on any click) with the modal panel in the
  //    centre/side — so a corner click lands on the backdrop, not the content.
  await page.mouse.click(5, 5).catch(() => undefined);
  await page.waitForTimeout(300);
  if (await cleared()) {
    dlog(ctx, `  overlay: dismissed via backdrop click (${describe(blocker)})`);
    return { ...base, method: "backdrop-click", dismissed: true };
  }

  // 4. Last resort — hide the confirmed interceptor (guarded: never an
  //    ancestor of the target). This is the "deal with it regardless of what
  //    it's named" path (#146); it's always logged so a genuinely
  //    checkout-blocking modal still shows up as `method: "neutralized"`.
  if (await neutralizeBlockerAtTarget(target)) {
    await page.waitForTimeout(150);
    if (await cleared()) {
      dlog(ctx, `  overlay: neutralized (hidden) as last resort (${describe(blocker)})`);
      return { ...base, method: "neutralized", dismissed: true };
    }
  }

  dlog(ctx, `  overlay: detected but NOT dismissed (${describe(blocker)})`);
  return { ...base, method: "backdrop-click", dismissed: false };
}

function describe(b: BlockerInfo): string {
  return `${b.tag}${b.id ? `#${b.id}` : ""}${b.className ? `.${b.className.split(/\s+/)[0]}` : ""}`;
}

/**
 * Generic pre-interaction sweep: close any currently-visible overlay matching
 * the effective selector list (#145). Structural per-click interception is
 * handled separately by {@link dismissBlockingOverlay} (#146). Returns the
 * dismissals performed (empty when nothing matched).
 */
// Per-selector probe cap for dismissOverlays: how long we wait for each
// selector to report "visible" before skipping it. Kept tight (80ms) so the
// no-overlay case (all 12+ selectors absent) finishes in <1s instead of
// the old 400ms-per-selector ceiling that caused 50-100s stalls (issue #151).
const OVERLAY_PROBE_CAP_MS = 80;

/**
 * True when `el` floats over the page: it or an ancestor is `position: fixed`
 * or a modal/dialog. Popups, toasts and consent banners are; an inline form in
 * the page flow is not. The walk stops below <body>: an open drawer's scroll
 * lock sets `position: fixed` on <body> itself (store-d), which would make
 * every element on the page "float". Self-contained: runs inside the page.
 */
export function isFloating(el: Element): boolean {
  for (let a: Element | null = el; a && a !== document.body; a = a.parentElement) {
    if (a.matches("dialog[open], [role='dialog'], [role='alertdialog'], [aria-modal='true']")) {
      return true;
    }
    if (getComputedStyle(a).position === "fixed") return true;
  }
  return false;
}

/**
 * Generic pre-interaction sweep: close any currently-visible overlay matching
 * the effective selector list (#145). Structural per-click interception is
 * handled separately by {@link dismissBlockingOverlay} (#146). Returns the
 * dismissals performed (empty when nothing matched).
 *
 * Performance contract (issue #151): each probe is capped at
 * {@link OVERLAY_PROBE_CAP_MS} so the full sweep over N selectors completes in
 * O(N × 80ms) in the no-match case — ~1s for the current 12-selector default
 * list, vs. the old 400ms cap that could stall the step for 50-100s.
 */
export async function dismissOverlays(page: Page, ctx: FlowContext): Promise<OverlayDismissal[]> {
  const sels = overlaySelectorsFor(ctx.rc);
  dlog(ctx, `  dismissOverlays: checking ${sels.length} selector(s)…`);
  const dismissals: OverlayDismissal[] = [];
  // Every flow step that clears overlays routes through here (openMinicart,
  // checkout, benchmark), so consent is accepted once in this place rather than
  // per call site. It goes first because a consent banner is rarely named like
  // the selectors below, and its button is usually text-only (#172).
  if (await acceptCookieBanner(page).catch(() => false)) {
    dismissals.push({
      reason: "selector-match",
      tag: "cookie-consent",
      method: "close-button",
      dismissed: true,
    });
  }
  for (const sel of sels) {
    try {
      const overlay = page.locator(sel).first();
      // Fast pre-check: count() is cheaper and rarely hangs vs. isVisible().
      // Skip the isVisible probe entirely when count is 0.
      const cnt = await withCap(overlay.count(), OVERLAY_PROBE_CAP_MS, 0);
      if (cnt === 0) continue;
      if (
        !(await withCap(
          overlay.isVisible({ timeout: OVERLAY_PROBE_CAP_MS }).catch(() => false),
          OVERLAY_PROBE_CAP_MS,
          false,
        ))
      )
        continue;
      // Only something floating over the page is an overlay. store-d's footer
      // newsletter form (`group/newsletter`) matched `[class*='newsletter']`,
      // and the Escape pressed to "dismiss" it closed the open cart drawer
      // right before the checkout click. If the probe fails, keep the old
      // behaviour and treat the match as an overlay.
      if (!(await withCap(overlay.evaluate(isFloating).catch(() => true), OVERLAY_PROBE_CAP_MS, true)))
        continue;
      const closer = overlay.locator(CLOSE_BUTTON_SELECTOR).first();
      if (
        await withCap(
          closer.isVisible({ timeout: OVERLAY_PROBE_CAP_MS }).catch(() => false),
          OVERLAY_PROBE_CAP_MS,
          false,
        )
      ) {
        await closer.click({ timeout: 1_500 }).catch(() => undefined);
        dismissals.push({
          reason: "selector-match",
          tag: sel,
          method: "close-button",
          dismissed: true,
        });
        continue;
      }
      await page.keyboard.press("Escape").catch(() => undefined);
      dismissals.push({ reason: "selector-match", tag: sel, method: "escape", dismissed: true });
    } catch {
      /* try next */
    }
  }
  if (dismissals.length > 0) {
    dlog(
      ctx,
      `  dismissed ${dismissals.length} overlay(s) before interacting: ${dismissals.map((d) => `${d.tag} (${d.method})`).join(", ")}`,
    );
    await page.waitForTimeout(500);
  }
  return dismissals;
}
