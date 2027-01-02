/**
 * The buy path up to the cart, walked the way a visitor does it: the shelf's buy button, the product page's buy
 * button, and the request or navigation that puts the SKU in the cart. One side and one viewport per walk, each in
 * its own anonymous session; `judgeBuy` then compares the PR's side with the base's.
 *
 * It stops at the cart. A document of the cart or the checkout is never loaded (`CHECKOUT_PATH`): a preview answers
 * 404 there, the real one is the store's, and nothing here may get near an order or a form with personal data.
 */
import type { Browser, Page, Request } from "playwright";
import { normPath } from "../migrate/coverage.ts";
import type { ParityRc, Viewport } from "../types/schema.ts";
import { newContext } from "./browser.ts";
import { acceptCookieBanner } from "./cookie-banner.ts";
import { isCartMutationRequest } from "./flows/cart-helpers.ts";
import { selectVariant } from "./flows/purchase-journey.ts";
import { type FlowContext, dismissOverlays, selFor } from "./flows/shared.ts";
import { scrollPageInChunks } from "./flows/simple.ts";
import { errorKey, looksLikeErrorPage, safeGoto } from "./flows/sweep-probe.ts";
import { CART_ADAPTERS } from "./platforms/index.ts";

/** After the click: long enough for a slow cart API, short enough to try once more on a page that had not hydrated. */
const OUTCOME_MS = 6_000;
/** A click that adds and then navigates can show the new address before the cart's answer. */
const GRACE_MS = 1_500;

const CHECKOUT_PATH = /(^|\/)(checkout|cart|carrinho|sacola|basket|payment)(\/|$)/i;
/** The whole label. `a:has-text('Comprar')` would also take a footer's "Como comprar". */
const BUY_LABEL =
  /^\s*(comprar( agora| já)?|compre( agora| já)?|adicionar( (ao|à|na|no) (carrinho|sacola|cesta))?|buy( it)?( now)?|add to (cart|bag|basket))\s*$/i;
/** What the loose selectors ("button with Adicionar in it") also match, and no purchase starts from. */
const NOT_BUY = "favorit|wish|desejo|cupom|coupon|comparar|compare|newsletter";
const OUT_OF_STOCK = /esgotado|out of stock|sold out|indispon[ií]vel|avise[- ]?me|notify me when/i;

export interface BuyWalk {
  outcome: "added" | "stopped" | "no-control" | "out-of-stock" | "not-loaded";
  /** The page's shelf: its button was used, or the page has none that can be clicked. Absent: no shelf was asked for. */
  shelf?: "used" | "none";
  /** Where the walk ended, and on which page. */
  step: "shelf" | "product";
  path: string;
  /** The button of the last click, as a person would find it. */
  control?: string;
  /** How the SKU got to the cart. */
  by?: "request" | "navigation";
  sku?: string;
  /** What was seen, in words: the cart's request, or why the walk ended before one. */
  seen: string;
  /** Errors thrown by the site's own scripts, normalised so two sides can be compared. */
  errors: string[];
}

export interface BuyWalkOptions {
  base: string;
  /** A page with a shelf; its buy button is walked first. */
  page?: string;
  /** The product page to buy on when there is no `page`, or `page` has no shelf. */
  product?: string;
  viewport: Viewport;
  rc: ParityRc;
  /** Smaller in tests. */
  waitMs?: number;
}

const pathOf = (url: string) => (URL.canParse(url) ? normPath(new URL(url).pathname) : url);

/** What the site asked its cart for since `arm()`: a page writes to its cart on load too, before anyone clicked. */
function watchCart(page: Page) {
  const got: { added?: Pick<BuyWalk, "by" | "sku" | "seen">; refused?: string } = {};
  let armed = false;
  const read = (r: Request) => {
    const q = { method: r.method(), url: r.url(), body: r.postData() ?? "" };
    const sku = CART_ADAPTERS.map((a) => a.addedSku(q)).find(Boolean);
    return {
      q,
      sku: sku ?? /"(?:sku|skuId|variantId)"\s*:\s*"?([\w-]+)/.exec(q.body)?.[1],
      known: !!sku,
    };
  };
  const ctx = page.context();
  // A navigation counts when it is asked for, with its SKU: what answers it is the checkout, which is not walked.
  ctx.on("request", (r) => {
    if (!armed || got.added || r.method() !== "GET" || !r.isNavigationRequest()) return;
    const { sku, known } = read(r);
    const { pathname } = new URL(r.url());
    if (known) got.added = { by: "navigation", sku, seen: `opens ${pathname}` };
    else if (CHECKOUT_PATH.test(pathname)) got.refused ??= `opens ${pathname} with no SKU to add`;
  });
  // A write counts when the cart accepted it.
  const write = (r: Request, answer: number | string) => {
    if (!armed || got.added || r.method() === "GET") return;
    const { q, sku, known } = read(r);
    if (!known && !isCartMutationRequest(q.method, q.url)) return;
    const seen = `${q.method} ${new URL(q.url).pathname} → ${answer}`;
    if (typeof answer === "number" && answer < 400) got.added = { by: "request", sku, seen };
    else got.refused ??= seen;
  };
  ctx.on("response", (r) => write(r.request(), r.status()));
  ctx.on("requestfailed", (r) => write(r, r.failure()?.errorText ?? "failed"));
  const arm = () => {
    armed = true;
  };
  return { got, arm };
}

interface Control {
  name: string;
  x: number;
  y: number;
}

/**
 * The first buy control a visitor can click now. Every match is scrolled to instantly (a smooth scroll is still
 * moving when the click lands) and only vertically: bringing a closed carousel's slide into view would open it. Then
 * what is really at its centre has to be it: a closed drawer and a carousel's hidden slides match "buy" and come first.
 */
async function findControl(
  page: Page,
  flow: FlowContext,
): Promise<{ control?: Control; blocked: number }> {
  let blocked = 0;
  const lists = [
    ...selFor(flow, "buyButton").map((s) => page.locator(s)),
    page.locator("button, a, [role='button']").filter({ hasText: BUY_LABEL }),
  ];
  for (const list of lists) {
    const r = await list
      .evaluateAll((els, notBuy) => {
        let blocked = 0;
        for (const el of els) {
          const label = `${el.getAttribute("aria-label") ?? ""} ${el.textContent ?? ""}`;
          if (new RegExp(notBuy, "i").test(label)) continue;
          const at = el.getBoundingClientRect();
          const off =
            el.matches(":disabled, [aria-disabled='true']") ||
            el.closest("[inert], [aria-hidden='true']");
          if (!off && at.width > 0 && at.height > 0) {
            const top = window.scrollY + at.top + at.height / 2 - window.innerHeight / 2;
            window.scrollTo({ top, behavior: "instant" as ScrollBehavior });
            const now = el.getBoundingClientRect();
            const [x, y] = [now.left + now.width / 2, now.top + now.height / 2];
            if (el.contains(document.elementFromPoint(x, y))) {
              const text = (el.textContent?.trim() || label).replace(/\s+/g, " ").trim();
              const cls = el.classList[0] ? `.${el.classList[0]}` : "";
              const id = el.id ? `#${el.id}` : cls;
              const name = `<${el.tagName.toLowerCase()}${id}> "${text.slice(0, 30)}"`;
              return { control: { name, x, y }, blocked };
            }
          }
          blocked++;
        }
        return { control: undefined, blocked };
      }, NOT_BUY)
      .catch(() => ({ control: undefined, blocked: 0 }));
    if (r.control) return r;
    blocked = Math.max(blocked, r.blocked);
  }
  return { blocked };
}

export async function walkBuyPath(browser: Browser, o: BuyWalkOptions): Promise<BuyWalk> {
  const wait = o.waitMs ?? OUTCOME_MS;
  const ctx = await newContext(browser, { viewport: o.viewport });
  try {
    await ctx.route(
      (url) => CHECKOUT_PATH.test(url.pathname),
      (r) =>
        r.request().method() === "GET" && r.request().resourceType() === "document"
          ? // No content: the browser stays on the page it was on. An abort would replace it with an error page.
            r.fulfill({ status: 204 })
          : r.fallback(),
    );
    const page = await ctx.newPage();
    const flow: FlowContext = {
      ...{ baseUrl: o.base, side: "cand", viewport: o.viewport, rc: o.rc, ctx, outDir: "" },
    };
    const errors = new Set<string>();
    page.on("pageerror", (e) => {
      // A third party's script fails when it likes, on either side.
      if (e.stack?.includes(new URL(o.base).origin)) errors.add(errorKey(e.message));
    });
    const cart = watchCart(page);
    let step: BuyWalk["step"] = o.page ? "shelf" : "product";
    let shelf: BuyWalk["shelf"];
    let control: string | undefined;
    // The page the last click was made on: a click can leave it before its walk is told.
    let path = "";
    const end = (
      outcome: BuyWalk["outcome"],
      seen: string,
      more: Partial<BuyWalk> = {},
    ): BuyWalk => ({
      ...{ outcome, step, path, seen, errors: [...errors], ...more },
      ...(shelf ? { shelf } : {}),
      ...(control ? { control } : {}),
    });
    const load = async (to: string): Promise<BuyWalk | null> => {
      const r = await safeGoto(page, new URL(to, o.base).href);
      path = to;
      if (r.error || r.status >= 400 || (await looksLikeErrorPage(page)))
        return end("not-loaded", `${to} did not load (${r.error ?? `HTTP ${r.status}`})`);
      await acceptCookieBanner(page).catch(() => false);
      return null;
    };
    const find = async () => {
      const first = await findControl(page, flow);
      if (first.control) return first;
      // A shelf may render only when it is scrolled to, and a pop-up may cover what is there.
      await scrollPageInChunks(page);
      await dismissOverlays(page, flow);
      return findControl(page, flow);
    };
    /** One click and what came of it: the cart, another page, or nothing. */
    const press = async (c: Control): Promise<"added" | "moved" | "nothing"> => {
      path = pathOf(page.url());
      control = c.name;
      cart.arm();
      await page.mouse.click(c.x, c.y);
      let until = Date.now() + wait;
      let moved = false;
      while (Date.now() < until) {
        if (cart.got.added) return "added";
        if (!moved && pathOf(page.url()) !== path) {
          moved = true;
          until = Math.min(until, Date.now() + GRACE_MS);
        }
        await page.waitForTimeout(100);
      }
      return moved ? "moved" : "nothing";
    };
    /** Clicked twice at most: the first click can land before the page has hydrated, or before a size is chosen. */
    const buy = async (): Promise<BuyWalk | "moved" | null> => {
      let found = await find();
      if (!found.control && step === "product") {
        await selectVariant(page, flow);
        found = await findControl(page, flow);
      }
      if (!found.control) {
        if (step === "shelf") return null;
        const text = await page
          .locator("body")
          .innerText()
          .catch(() => "");
        const sold = OUT_OF_STOCK.exec(text)?.[0];
        if (sold) return end("out-of-stock", `no buy button, and the page says "${sold}"`);
        const n = found.blocked;
        return end(
          "no-control",
          n ? `${n} buy button(s), all hidden, disabled or covered` : "no buy button on the page",
        );
      }
      let got = await press(found.control);
      if (got === "nothing") {
        if (step === "product") await selectVariant(page, flow);
        const again = (await findControl(page, flow)).control;
        if (again) got = await press(again);
      }
      if (got === "added") return end("added", "", cart.got.added);
      if (got === "moved") return "moved";
      return end(
        "stopped",
        cart.got.refused ?? "the click does nothing: no cart request, no navigation",
      );
    };

    const failed = await load((o.page ?? o.product) as string);
    if (failed) return failed;
    if (step === "shelf") {
      const r = await buy();
      shelf = r ? "used" : "none";
      if (r && r !== "moved") return { ...r, shelf };
      if (!r && !o.product) return end("no-control", "no buy button on the page");
      step = "product";
      control = undefined;
      path = pathOf(page.url());
      if (r) await page.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => undefined);
      const bad = r ? null : await load(o.product as string);
      if (bad) return bad;
    }
    const r = await buy();
    // On a product page the button adds to the cart. One that opens another page is another product's, in a shelf
    // below: taken when the page's own is gone, which is the defect and not a way to the cart.
    return r && r !== "moved" ? r : end("stopped", `opens ${pathOf(page.url())} and adds nothing`);
  } finally {
    await ctx.close();
  }
}

export interface BuyVerdict {
  verdict: "ok" | "changes" | "inconclusive";
  reason: string;
}

const where = (w: BuyWalk) =>
  `${w.step === "shelf" ? "shelf" : "product page"} ${w.path}${w.control ? `, ${w.control}` : ""}`;
const told = (w: BuyWalk) => `${where(w)}: ${w.seen}${w.sku ? ` (SKU ${w.sku})` : ""}`;

/** One viewport. Anything that is not "both were seen to add" or "the base adds and the PR does not" is a person's. */
export function judgeBuy(base: BuyWalk, pr: BuyWalk): BuyVerdict {
  const unsure = (why: string): BuyVerdict => ({
    verdict: "inconclusive",
    reason: `${why}. PR: ${told(pr)}. Base: ${told(base)}`,
  });
  if (pr.outcome === "not-loaded" || base.outcome === "not-loaded")
    return unsure("a page did not load");
  if (pr.outcome !== "added")
    return base.outcome === "added"
      ? { verdict: "changes", reason: `${told(pr)}. The base adds to the cart: ${told(base)}` }
      : unsure("neither side reaches the cart");
  if (base.shelf === "used" && pr.shelf === "none")
    return {
      verdict: "changes",
      reason: "the shelf has no buy button that can be clicked; the base's shelf has one",
    };
  const fresh = pr.errors.filter((e) => !base.errors.includes(e));
  if (fresh.length) return unsure(`the PR throws an error the base does not: ${fresh[0]}`);
  // The base's button was clicked and did nothing: this PR is the fix. With no button there, or no stock, the base
  // may be right not to sell.
  if (base.outcome === "stopped")
    return { verdict: "ok", reason: `${told(pr)}; the base does not` };
  if (base.outcome !== "added") return unsure("only the PR sells this product");
  if (base.by !== pr.by) return unsure("the two sides add to the cart in different ways");
  if (
    base.path === pr.path &&
    base.step === pr.step &&
    base.step === "product" &&
    base.sku !== pr.sku
  )
    return unsure("the two sides add different SKUs");
  return { verdict: "ok", reason: told(pr) };
}
