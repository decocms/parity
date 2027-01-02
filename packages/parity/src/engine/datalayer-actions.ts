import type { Frame, Locator, Page, Route } from "playwright";
import { productPathShape } from "../checks/lib/product-evidence.ts";
import { type RoutesScope, inScope } from "../scope/routes.ts";
import type { ActionEvents, DataLayerAction, DataLayerEvent, PageCapture } from "../types/schema.ts";
import { pushesOf, trackPageDataLayer } from "./datalayer.ts";
import { isCartUiVisible } from "./flows/cart-helpers.ts";
import { readChoiceState } from "./flows/purchase-journey.ts";
import {
  type FlowContext,
  VARIANT_REQUIRED_TEXT_PATTERNS,
  findProductUrl,
  firstVisibleLocator,
  selFor,
} from "./flows/shared.ts";

/**
 * What a page pushes to `dataLayer` when a visitor acts on it (#1265): a product clicked in a list; on a product page a
 * variant chosen, the buy button pressed and the cart opened. Done on a page already loaded and measured, last, so it
 * costs no load and nothing read before it can be moved by it.
 *
 * The same probe runs on both sides, and production's only while it is being recorded. The recorded purchase journey
 * is not production's side of this: it goes to the product page by address and clicks no card, and the window of a step
 * also holds what the page pushes after the navigation the step makes.
 *
 * It cannot leave the page for another document: every such navigation is answered "no content", so neither the
 * checkout nor the product page is loaded. What the site's own router does in the page goes on.
 */
export const ACTIONS_BUDGET_MS = 20_000;
/** How long what an action pushes is waited for. Buying waits for the cart's answer: many stores push after it. */
const WAIT_MS: Record<DataLayerAction, number> = {
  "product-click": 1_500,
  variant: 1_000,
  buy: 4_000,
  cart: 2_000,
};
/** A variant may fetch before it pushes, and a list on a cold server answers late: with nothing pushed yet, twice the wait. */
const SLOW: readonly DataLayerAction[] = ["product-click", "variant"];
/** After the wait, the pushes have to stop for this long (up to twice the wait), or the next action would get them. */
const QUIET_MS = 500;
const MAX_CHOICES = 3;

/**
 * Whether this page's actions are made, and which. On production only while it is recorded, never in a fix loop; on the
 * candidate only where the recording has an event to compare. Null = nothing is clicked.
 */
export function actionsToProbe(o: {
  /** Production's recorded page; null with a recording that has not this page, undefined with no recording. */
  held?: Pick<PageCapture, "dataLayerActions"> | null;
  /** The recording has an event of an action that production pushes every time. */
  hasEvents: boolean;
  recording: boolean;
  isProduct: boolean;
  tagsBlocked: boolean;
  writesBlocked: boolean;
  purchaseOff: boolean;
}): { product: boolean; buy: boolean } | null {
  // With the container loaded its pushes are mixed in.
  if (!o.tagsBlocked || !(o.held === undefined ? o.recording : o.held && o.hasEvents)) return null;
  return {
    product: o.held ? !o.held.dataLayerActions?.some((a) => a.action === "product-click") : o.isProduct,
    // Only buying writes: the other actions are made with the writes stopped too.
    buy: !o.purchaseOff && !o.writesBlocked,
  };
}

type Done = Omit<ActionEvents, "action">;
const not = (reason: string): Done => ({ done: false, reason, dataLayer: [] });

/** The element's own click, not one at a point of the screen: a pop-up over the page is not this probe's subject. */
const click = (l: Locator) =>
  l
    .evaluate((el) => {
      // From the picture inside a card's link, as a visitor does: a handler may be on either.
      const at = el.tagName === "A" ? (el.querySelector("img") ?? el) : el;
      (at as HTMLElement).click();
    })
    .then(() => true)
    .catch(() => false);

export async function probeActions(
  page: Page,
  flow: FlowContext,
  o: {
    /** The actions of a product page instead of a click in its list. */
    product: boolean;
    /** False: the purchase is not part of this migration, so nothing is put in a cart. */
    buy: boolean;
    scope?: RoutesScope | null;
    budgetMs?: number;
  },
): Promise<ActionEvents[]> {
  const asked: DataLayerAction[] = !o.product
    ? ["product-click"]
    : o.buy
      ? ["variant", "buy", "cart"]
      : ["variant"];
  const budget = o.budgetMs ?? ACTIONS_BUDGET_MS;
  const got: ActionEvents[] = [];
  let left = 0;
  let over = false;
  await page.context().route("**/*", (r: Route) => {
    const q = r.request();
    if (!q.isNavigationRequest()) return r.fallback();
    // `frame()` throws for a window that is only opening: that one is another document too.
    const inner = (() => {
      try {
        return q.frame().parentFrame() !== null;
      } catch {
        return false;
      }
    })();
    if (inner) return r.fallback();
    left++;
    // No content: the browser stays on the page. An abort would replace it with an error page.
    return r.fulfill({ status: 204 });
  });

  /** One click and what it pushed. Null: there was nothing to click any more. */
  const act = async (
    l: Locator,
    action: DataLayerAction,
  ): Promise<{ events: DataLayerEvent[]; moved: boolean } | null> => {
    const read = trackPageDataLayer(page);
    const [from, wentOut] = [page.url(), left];
    // Out of time: whoever asked has its answer, and nothing more is put in a cart.
    if (over || !(await click(l))) return null;
    const before = pushesOf(page).length;
    await page.waitForTimeout(WAIT_MS[action]);
    const end = Date.now() + WAIT_MS[action];
    for (let n = -1; Date.now() < end && !over; ) {
      const now = pushesOf(page).length;
      if (now === before ? !SLOW.includes(action) : now === n) break;
      n = now;
      await page.waitForTimeout(QUIET_MS);
    }
    const events = await read();
    if (!events) return null;
    return { events, moved: page.url() !== from || left > wentOut };
  };

  const productClick = async (): Promise<Done> => {
    const hit = await findProductUrl(page, flow);
    if (!hit || productPathShape(hit.url) === null) return not("no product link was found on the page");
    if (o.scope && !inScope(hit.url, o.scope)) return not("the product is outside the routes in scope");
    const links = page.locator(hit.selector).filter({ visible: true });
    const at = await links
      .evaluateAll((els, url) => els.findIndex((e) => (e as HTMLAnchorElement).href === url), hit.url)
      .catch(() => -1);
    if (at < 0) return not("the product link was gone when it was clicked");
    // A router changes the address and then the product page pushes its own events into the same page. For
    // production they are not the click's; of the candidate all are kept, as it must not lose one pushed late.
    const from = pushesOf(page).length;
    let own: number | undefined;
    const navigated = (f: Frame) => {
      if (flow.side === "prod" && f === page.mainFrame()) own ??= pushesOf(page).length - from;
    };
    page.on("framenavigated", navigated);
    const r = await act(links.nth(at), "product-click");
    page.off("framenavigated", navigated);
    if (!r) return not("the product could not be clicked");
    // A router that changes the address before the site tracks the click: which push is whose cannot be told.
    if (own === 0 && r.events.length)
      return not("the click's events could not be told from those of the page it opens");
    return { done: true, dataLayer: r.events.slice(0, own) };
  };

  const variant = async (): Promise<Done> => {
    let silent = false;
    let tried = 0;
    for (const key of ["sizeSwatch", "colorSwatch"] as const)
      for (const sel of selFor(flow, key)) {
        const all = page.locator(sel).filter({ visible: true });
        const n = Math.min(await all.count().catch(() => 0), MAX_CHOICES + 1);
        for (let i = 0; i < n && tried < MAX_CHOICES && !over; i++) {
          const one = all.nth(i);
          const before = await one.evaluate(readChoiceState).catch(() => null);
          // The one already chosen changes nothing when it is clicked.
          if (!before || before.checked || (await one.isDisabled().catch(() => true))) continue;
          tried++;
          const r = await act(one, "variant");
          if (!r) continue;
          if (r.events.length) return { done: true, dataLayer: r.events };
          const after = await one.evaluate(readChoiceState).catch(() => null);
          // A click that chose nothing says nothing: the selector may have matched another control.
          silent ||= r.moved || (!!after && (after.checked || after.state !== before.state));
        }
      }
    if (silent) return { done: true, dataLayer: [] };
    return not(
      tried ? "no variant registered as chosen when it was clicked" : "no other variant to choose was found",
    );
  };

  const asksVariant = async () => {
    const text = await page.locator("body").innerText({ timeout: 1_000 }).catch(() => "");
    return VARIANT_REQUIRED_TEXT_PATTERNS.some((re) => re.test(text));
  };
  const buy = async (): Promise<Done> => {
    const hit = await firstVisibleLocator(page, selFor(flow, "buyButton"));
    if (!hit) return not("no buy button was found");
    if (await hit.locator.isDisabled().catch(() => false)) return not("the buy button is disabled");
    const asked = await asksVariant();
    const r = await act(hit.locator, "buy");
    if (!r) return not("the buy button could not be pressed");
    if (!r.events.length && !asked && (await asksVariant()))
      return not("the page asks for a variant first, and none could be chosen");
    return { done: true, dataLayer: r.events };
  };

  const cart = async (): Promise<Done> => {
    const hit = await firstVisibleLocator(page, selFor(flow, "minicartTrigger"));
    if (!hit) return not("no cart button was found");
    const r = await act(hit.locator, "cart");
    if (!r) return not("the cart button could not be pressed");
    if (r.events.length) return { done: true, dataLayer: r.events };
    // The event may be pushed by the page it leads to, which is not loaded.
    if (r.moved) return not("the cart button opens another page");
    return (await isCartUiVisible(page, flow))
      ? { done: true, dataLayer: [] }
      : not("the cart did not open when its button was pressed");
  };

  const run = { "product-click": productClick, variant, buy, cart };
  const all = (async () => {
    for (const action of asked) {
      if (over) return;
      const r = await run[action]().catch(() => not("the page failed during the action"));
      if (!over) got.push({ action, ...r });
    }
  })();
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    all,
    new Promise<void>((r) => {
      timer = setTimeout(r, budget);
    }),
  ]);
  clearTimeout(timer);
  over = true;
  for (const action of asked.slice(got.length))
    got.push({ action, ...not(`not done in the ${Math.round(budget / 1000)} s all actions have`) });
  return got;
}
