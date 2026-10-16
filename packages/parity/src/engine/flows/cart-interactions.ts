import type { Page } from "playwright";
import type { PageCapture, StepCapture } from "../../types/schema.ts";
import { capturePage } from "../collect.ts";
import {
  type CartTotals,
  detectEmptyCartBanner,
  openMinicart,
  parseCartTotals,
  parsePriceBRL,
  readCartCount,
  waitForCartHydration,
  waitForCartMutation,
} from "./cart-helpers.ts";
import { selectVariant } from "./purchase-journey.ts";
import type { FlowContext, FlowResult } from "./shared.ts";
import {
  captureInpSnapshot,
  collectCandidateLinks,
  findCategoryUrl,
  findElement,
  findProductUrl,
  firstVisibleLocator,
  makeSkipStep,
  screenshotPath,
  screenshotStable,
  selFor,
  withCap,
} from "./shared.ts";

const STEP_NAMES = [
  "seed-cart",
  "add-second-item",
  "validate-multi-item",
  "read-baseline",
  "verify-cart-persistence",
  "increment-qty",
  "decrement-qty",
  "set-qty-input",
  "apply-invalid-coupon",
  "apply-valid-coupon",
  "seller-code-null",
  "remove-item",
  "verify-empty-state",
] as const;
const TOTAL_STEPS = STEP_NAMES.length;

/**
 * Pure helper: pick the first product href from a PLP candidate list that
 * differs from the one already added to the cart. Returns null when the
 * PLP only surfaces one distinct product (e.g. a very narrow category) —
 * the caller should treat that as a "skipped", not a "failed", outcome.
 */
export function pickDifferentProductHref(hrefs: string[], exclude: string): string | null {
  for (const href of hrefs) {
    if (href !== exclude) return href;
  }
  return null;
}

/**
 * Seed an item into the cart by replaying a slim version of PJ steps 1-6
 * (home → PLP → PDP → add-to-cart) + step 7 (open-minicart). Returns the
 * pages captured + the minicart open status, plus the PLP URL and the
 * first product's href — both needed by `add-second-item` to pick a
 * DIFFERENT product on the same PLP.
 *
 * This is best-effort: any failure (no PDP found, etc) surfaces as a
 * "skipped" step. Variant selection is now handled via `selectVariant`
 * (same heuristic purchase-journey uses) so apparel/variant-gated stores
 * no longer skip this whole flow.
 */
export async function seedCartForInteractions(
  page: Page,
  ctx: FlowContext,
): Promise<{
  pages: PageCapture[];
  opened: boolean;
  note?: string;
  plpUrl?: string;
  firstProductHref?: string;
}> {
  const pages: PageCapture[] = [];
  // Home
  const homeCap = await capturePage(page, {
    url: ctx.baseUrl,
    side: ctx.side,
    viewport: ctx.viewport,
    screenshotPath: screenshotPath(ctx, "cart-seed-home"),
  });
  pages.push(homeCap);
  if (homeCap.status >= 400) return { pages, opened: false, note: `home HTTP ${homeCap.status}` };

  // PLP
  const plpHit = ctx.rc.plpUrlHint
    ? { url: new URL(ctx.rc.plpUrlHint, ctx.baseUrl).toString(), selector: "__hint__" }
    : await findCategoryUrl(page, ctx);
  if (!plpHit) return { pages, opened: false, note: "no category link found" };
  const plpCap = await capturePage(page, {
    url: plpHit.url,
    side: ctx.side,
    viewport: ctx.viewport,
    screenshotPath: screenshotPath(ctx, "cart-seed-plp"),
  });
  pages.push(plpCap);
  if (plpCap.status >= 400) return { pages, opened: false, note: `plp HTTP ${plpCap.status}` };

  // PDP
  const pdpHit = await findProductUrl(page, ctx);
  if (!pdpHit) return { pages, opened: false, note: "no product card on PLP", plpUrl: plpHit.url };
  const pdpCap = await capturePage(page, {
    url: pdpHit.url,
    side: ctx.side,
    viewport: ctx.viewport,
    screenshotPath: screenshotPath(ctx, "cart-seed-pdp"),
  });
  pages.push(pdpCap);
  if (pdpCap.status >= 400) {
    return {
      pages,
      opened: false,
      note: `pdp HTTP ${pdpCap.status}`,
      plpUrl: plpHit.url,
      firstProductHref: pdpHit.url,
    };
  }

  // Select a variant BEFORE clicking buy — same heuristic purchase-journey
  // uses (variant rows / size-swatch / color-swatch / zero-qty-increment).
  // Previously this flow skipped entirely on variant-required PDPs; now it
  // unlocks cart-interactions testing for apparel/variant-heavy stores.
  await selectVariant(page, ctx).catch(() => undefined);

  // Add to cart
  const buyHit = await firstVisibleLocator(page, selFor(ctx, "buyButton"));
  if (!buyHit) {
    return {
      pages,
      opened: false,
      note: "no buy button on PDP",
      plpUrl: plpHit.url,
      firstProductHref: pdpHit.url,
    };
  }
  await buyHit.locator.click({ timeout: 5_000 }).catch(() => undefined);
  await waitForCartMutation(page, ctx, (t) => (t.qty ?? 0) > 0 || (t.items ?? 0) > 0);

  // Open minicart
  const miniHit = await firstVisibleLocator(page, selFor(ctx, "minicartTrigger"));
  if (!miniHit) {
    return {
      pages,
      opened: false,
      note: "minicart trigger not found",
      plpUrl: plpHit.url,
      firstProductHref: pdpHit.url,
    };
  }
  await miniHit.locator.click({ timeout: 5_000 }).catch(() => undefined);
  await page.waitForTimeout(1_000);

  // Heuristic confirmation: at least one cart item row visible
  const rowHit = await firstVisibleLocator(page, selFor(ctx, "cartItemRow"));
  return {
    pages,
    opened: !!rowHit,
    note: rowHit ? undefined : "no cart item visible after add-to-cart",
    plpUrl: plpHit.url,
    firstProductHref: pdpHit.url,
  };
}

export async function flowCartInteractions(ctx: FlowContext): Promise<FlowResult> {
  const pages: PageCapture[] = [];
  const steps: StepCapture[] = [];
  const total = TOTAL_STEPS;
  const budget = { remaining: ctx.recoveryBudget ?? 3 };
  const reportStart = (idx: number, name: string) =>
    ctx.onStep?.({ phase: "start", name, index: idx, total });
  const reportEnd = (
    idx: number,
    name: string,
    status: StepCapture["status"],
    durationMs: number,
    note?: string,
  ) => ctx.onStep?.({ phase: "end", name, index: idx, total, status, durationMs, note });

  const page = await ctx.ctx.newPage();
  try {
    // Step 1: seed-cart (home → PLP → PDP → select-variant → add → open minicart)
    reportStart(1, "seed-cart");
    const t1 = Date.now();
    const seed = await seedCartForInteractions(page, ctx);
    pages.push(...seed.pages);
    const step1Status: StepCapture["status"] = seed.opened ? "ok" : "skipped";
    steps.push({
      step: 1,
      name: "seed-cart",
      side: ctx.side,
      viewport: ctx.viewport,
      status: step1Status,
      durationMs: Date.now() - t1,
      url: page.url(),
      screenshotPath: screenshotPath(ctx, "cart-seed-end"),
      note: seed.note,
      actionDescription: seed.opened
        ? "Carrinho aberto com 1 item (home → PLP → PDP → variante → add → minicart)"
        : `Não conseguiu semear carrinho: ${seed.note ?? "razão desconhecida"}`,
    });
    if (seed.opened) await screenshotStable(page, { path: screenshotPath(ctx, "cart-seed-end") });
    reportEnd(1, "seed-cart", step1Status, Date.now() - t1, seed.note);
    if (!seed.opened) {
      for (let i = 2; i <= total; i++) {
        steps.push(makeSkipStep(i, STEP_NAMES[i - 1]!, ctx, "cart-not-seeded"));
      }
      return { pages, steps };
    }

    // Single-item baseline — captured right here (BEFORE we navigate away
    // to add a second item) so `validate-multi-item` has something to
    // compare the post-second-add total against. `read-baseline` (step 4)
    // now runs AFTER the multi-item steps, so it captures the 2-item
    // state instead and can't serve this purpose.
    const singleItemBaseline = await parseCartTotals(page, ctx);
    const singleItemPrice = singleItemBaseline.price
      ? parsePriceBRL(singleItemBaseline.price)
      : null;

    // Step 2: add-second-item — navigate back to the seeded PLP, pick a
    // DIFFERENT product, add it too. Skipped (not failed) when the PLP
    // only has one distinct product.
    reportStart(2, "add-second-item");
    const t2 = Date.now();
    let secondItemAfter: CartTotals | undefined;
    let secondItemStatus: StepCapture["status"] = "skipped";
    let secondItemNote: string | undefined;
    if (!seed.plpUrl || !seed.firstProductHref) {
      secondItemNote = "PLP/first-product URL não disponível a partir do seed";
    } else {
      const plpCap2 = await capturePage(page, {
        url: seed.plpUrl,
        side: ctx.side,
        viewport: ctx.viewport,
        screenshotPath: screenshotPath(ctx, "cart-2b-plp-second"),
      });
      pages.push(plpCap2);
      const candidates = await collectCandidateLinks(page, selFor(ctx, "productCard"), 12);
      const secondHref = pickDifferentProductHref(
        candidates.map((c) => c.href),
        seed.firstProductHref,
      );
      if (!secondHref) {
        secondItemNote = "PLP só tem um produto distinto — não dá pra testar multi-item";
      } else {
        const pdpCap2 = await capturePage(page, {
          url: secondHref,
          side: ctx.side,
          viewport: ctx.viewport,
          screenshotPath: screenshotPath(ctx, "cart-2c-pdp-second"),
        });
        pages.push(pdpCap2);
        if (pdpCap2.status >= 400) {
          secondItemNote = `pdp (2º produto) HTTP ${pdpCap2.status}`;
          secondItemStatus = "failed";
        } else {
          await selectVariant(page, ctx).catch(() => undefined);
          const buyHit2 = await firstVisibleLocator(page, selFor(ctx, "buyButton"));
          if (!buyHit2) {
            secondItemNote = "sem buy button no 2º PDP";
            secondItemStatus = "failed";
          } else {
            await buyHit2.locator.click({ timeout: 5_000 }).catch(() => undefined);
            await waitForCartMutation(
              page,
              ctx,
              (t) => (t.items ?? 0) >= 2 || (t.totalQty ?? 0) >= 2,
            );
            const miniHit2 = await firstVisibleLocator(page, selFor(ctx, "minicartTrigger"));
            if (miniHit2) {
              await openMinicart(page, miniHit2, ctx, null);
            }
            secondItemAfter = await waitForCartMutation(
              page,
              ctx,
              (t) => (t.items ?? 0) >= 2 || (t.totalQty ?? 0) >= 2,
            );
            const countAfter2 = await readCartCount(page, ctx);
            secondItemStatus =
              (secondItemAfter.items ?? 0) >= 2 ||
              (secondItemAfter.totalQty ?? 0) >= 2 ||
              countAfter2 >= 2
                ? "ok"
                : "failed";
            secondItemNote =
              secondItemStatus === "ok" ? undefined : "2º item não refletiu no carrinho";
          }
        }
      }
    }
    steps.push({
      step: 2,
      name: "add-second-item",
      side: ctx.side,
      viewport: ctx.viewport,
      status: secondItemStatus,
      durationMs: Date.now() - t2,
      url: page.url(),
      screenshotPath: screenshotPath(ctx, "cart-2-second-item"),
      note: secondItemNote,
      actionDescription:
        secondItemStatus === "ok"
          ? `2º produto adicionado — items=${secondItemAfter?.items ?? "?"}, totalQty=${secondItemAfter?.totalQty ?? "?"}`
          : `Add-second-item ${secondItemStatus}: ${secondItemNote ?? ""}`,
      cartItemValidation: {
        action: "add-second-item",
        before: singleItemBaseline,
        after: secondItemAfter,
        succeeded: secondItemStatus === "ok",
      },
    });
    if (secondItemStatus !== "skipped") {
      await screenshotStable(page, { path: screenshotPath(ctx, "cart-2-second-item") });
    }
    reportEnd(2, "add-second-item", secondItemStatus, Date.now() - t2, secondItemNote);

    // Step 3: validate-multi-item — items>=2 OR totalQty>=2, AND minicart
    // badge >=2, AND total price strictly greater than the single-item
    // baseline captured before step 2.
    reportStart(3, "validate-multi-item");
    const t3 = Date.now();
    let multiStatus: StepCapture["status"];
    let multiNote: string | undefined;
    let multiTotals: CartTotals | undefined;
    if (secondItemStatus !== "ok") {
      multiStatus = "skipped";
      multiNote = "add-second-item não completou — nada pra validar";
    } else {
      multiTotals = await parseCartTotals(page, ctx);
      const countNow = await readCartCount(page, ctx);
      const priceNow = multiTotals.price ? parsePriceBRL(multiTotals.price) : null;
      const itemsOk = (multiTotals.items ?? 0) >= 2 || (multiTotals.totalQty ?? 0) >= 2;
      const badgeOk = countNow >= 2;
      const priceOk =
        singleItemPrice !== null && priceNow !== null ? priceNow > singleItemPrice : false;
      multiStatus = itemsOk && badgeOk && priceOk ? "ok" : "failed";
      if (multiStatus === "failed") {
        multiNote = `itemsOk=${itemsOk} badgeOk=${badgeOk}(count=${countNow}) priceOk=${priceOk}(${singleItemPrice}→${priceNow})`;
      }
    }
    steps.push({
      step: 3,
      name: "validate-multi-item",
      side: ctx.side,
      viewport: ctx.viewport,
      status: multiStatus,
      durationMs: Date.now() - t3,
      screenshotPath: screenshotPath(ctx, "cart-3-multi-item"),
      note: multiNote,
      actionDescription:
        multiStatus === "ok"
          ? `Multi-item confirmado: items=${multiTotals?.items ?? "?"}, totalQty=${multiTotals?.totalQty ?? "?"}`
          : `validate-multi-item ${multiStatus}: ${multiNote ?? ""}`,
      cartItemValidation: {
        action: "validate-multi-item",
        before: singleItemBaseline,
        after: multiTotals,
        succeeded: multiStatus === "ok",
      },
    });
    if (multiStatus !== "skipped") {
      await screenshotStable(page, { path: screenshotPath(ctx, "cart-3-multi-item") });
    }
    reportEnd(3, "validate-multi-item", multiStatus, Date.now() - t3, multiNote);

    // Step 4: read-baseline (now reflects whatever cart state we're in —
    // 1 or 2 items depending on whether add-second-item succeeded)
    reportStart(4, "read-baseline");
    const t4 = Date.now();
    const baseline = await parseCartTotals(page, ctx);
    steps.push({
      step: 4,
      name: "read-baseline",
      side: ctx.side,
      viewport: ctx.viewport,
      status: "ok",
      durationMs: Date.now() - t4,
      screenshotPath: screenshotPath(ctx, "cart-4-baseline"),
      actionDescription: `Baseline: qty=${baseline.qty ?? "?"}, price=${baseline.price ?? "?"}`,
      detail: { baseline },
    });
    await screenshotStable(page, { path: screenshotPath(ctx, "cart-4-baseline") });
    reportEnd(4, "read-baseline", "ok", Date.now() - t4);

    // Step 5: verify-cart-persistence — reload the page and confirm the
    // cart survived. Classic migration regression: orderForm moved from a
    // persistent cookie to volatile client state, so a reload silently
    // empties the cart. We reuse `baseline` (step 4) as the "before"
    // snapshot instead of re-reading it, since nothing mutated the cart
    // between the two steps.
    reportStart(5, "verify-cart-persistence");
    const t4b = Date.now();
    // Steps 1-2 (seed add-to-cart, second add-to-cart, minicart opens) all
    // clicked real elements on the current document — sample the INP they
    // produced now, before the reload below reinstalls a fresh collector.
    await captureInpSnapshot(page, pages[pages.length - 1]!);
    await page.reload({ waitUntil: "load" }).catch(() => undefined);
    await waitForCartHydration(page).catch(() => undefined);
    let persistRowVisible = await firstVisibleLocator(page, selFor(ctx, "cartItemRow"));
    if (!persistRowVisible) {
      // Cart UI collapsed on reload (common for drawer-style minicarts) —
      // try to reopen it before giving up on reading post-reload totals.
      const reopenTrigger = await firstVisibleLocator(page, selFor(ctx, "minicartTrigger"));
      if (reopenTrigger) {
        await openMinicart(page, reopenTrigger, ctx, null).catch(() => undefined);
        persistRowVisible = await firstVisibleLocator(page, selFor(ctx, "cartItemRow"));
      }
    }
    const persistAfter = await waitForCartMutation(page, ctx, () => true, 2_500);
    const persistBeforeQty = baseline.totalQty ?? baseline.qty ?? 0;
    const persistBeforeItems = baseline.items ?? 0;
    const persistAfterQty = persistAfter.totalQty ?? persistAfter.qty ?? 0;
    const persistAfterItems = persistAfter.items ?? 0;
    let persistStatus: StepCapture["status"];
    let persistNote: string | undefined;
    if (persistBeforeQty === 0 && persistBeforeItems === 0) {
      persistStatus = "skipped";
      persistNote = "baseline vazio — nada pra validar persistência";
    } else {
      const qtyOk = persistBeforeQty > 0 ? persistAfterQty >= persistBeforeQty : true;
      const itemsOk = persistBeforeItems > 0 ? persistAfterItems >= persistBeforeItems : true;
      persistStatus = qtyOk && itemsOk ? "ok" : "failed";
      persistNote =
        persistStatus === "ok"
          ? undefined
          : `qty ${persistBeforeQty}→${persistAfterQty}, items ${persistBeforeItems}→${persistAfterItems}${persistRowVisible ? "" : " (cart row not visible after reload)"}`;
    }
    steps.push({
      step: 5,
      name: "verify-cart-persistence",
      side: ctx.side,
      viewport: ctx.viewport,
      status: persistStatus,
      durationMs: Date.now() - t4b,
      url: page.url(),
      screenshotPath: screenshotPath(ctx, "cart-4b-persistence"),
      note: persistNote,
      actionDescription:
        persistStatus === "ok"
          ? `Carrinho sobreviveu ao reload: qty ${persistBeforeQty}→${persistAfterQty}, items ${persistBeforeItems}→${persistAfterItems}`
          : persistStatus === "skipped"
            ? "Baseline vazio — nada pra validar persistência"
            : `Carrinho NÃO sobreviveu ao reload: ${persistNote ?? ""}`,
      cartItemValidation: {
        action: "verify-persistence",
        before: baseline,
        after: persistAfter,
        succeeded: persistStatus === "ok",
      },
    });
    if (persistStatus !== "skipped") {
      await screenshotStable(page, { path: screenshotPath(ctx, "cart-4b-persistence") });
    }
    reportEnd(5, "verify-cart-persistence", persistStatus, Date.now() - t4b, persistNote);

    // Step 6: increment-qty
    reportStart(6, "increment-qty");
    const t5 = Date.now();
    const incHit = await findElement(page, ctx, {
      key: "cartQuantityIncrement",
      intent:
        "Encontrar o botão '+' / 'aumentar quantidade' dentro de um item do carrinho aberto (minicart drawer ou /cart). Não confundir com botão de promoção/cupom.",
      budget,
      stepName: "cart-increment",
    });
    let incAfter: CartTotals = {};
    let incOk = false;
    if (incHit) {
      await incHit.locator.click({ timeout: 3_000 }).catch(() => undefined);
      incAfter = await waitForCartMutation(page, ctx, (t) => (t.qty ?? 0) > (baseline.qty ?? 0));
      incOk = (incAfter.qty ?? 0) > (baseline.qty ?? 0);
    }
    steps.push({
      step: 6,
      name: "increment-qty",
      side: ctx.side,
      viewport: ctx.viewport,
      status: incHit ? (incOk ? "ok" : "failed") : "skipped",
      durationMs: Date.now() - t5,
      screenshotPath: screenshotPath(ctx, "cart-5-increment"),
      selectorKey: "cartQuantityIncrement",
      usedSelector: incHit?.selector,
      actionDescription: incHit
        ? `Click increment → qty ${baseline.qty ?? "?"} → ${incAfter.qty ?? "?"}`
        : "Increment button não encontrado",
      cartItemValidation: {
        action: "increment",
        before: baseline,
        after: incAfter,
        succeeded: incOk,
      },
    });
    await screenshotStable(page, { path: screenshotPath(ctx, "cart-5-increment") });
    reportEnd(6, "increment-qty", incHit ? (incOk ? "ok" : "failed") : "skipped", Date.now() - t5);

    // Step 7: decrement-qty
    reportStart(7, "decrement-qty");
    const t6 = Date.now();
    const decHit = await findElement(page, ctx, {
      key: "cartQuantityDecrement",
      intent: "Encontrar o botão '-' / 'diminuir quantidade' dentro de um item do carrinho aberto.",
      budget,
      stepName: "cart-decrement",
    });
    let decAfter: CartTotals = {};
    let decOk = false;
    if (decHit) {
      await decHit.locator.click({ timeout: 3_000 }).catch(() => undefined);
      decAfter = await waitForCartMutation(
        page,
        ctx,
        (t) => (t.qty ?? 0) < (incAfter.qty ?? Number.POSITIVE_INFINITY),
      );
      decOk = (decAfter.qty ?? 0) < (incAfter.qty ?? Number.POSITIVE_INFINITY);
    }
    steps.push({
      step: 7,
      name: "decrement-qty",
      side: ctx.side,
      viewport: ctx.viewport,
      status: decHit ? (decOk ? "ok" : "failed") : "skipped",
      durationMs: Date.now() - t6,
      screenshotPath: screenshotPath(ctx, "cart-6-decrement"),
      selectorKey: "cartQuantityDecrement",
      usedSelector: decHit?.selector,
      actionDescription: decHit
        ? `Click decrement → qty ${incAfter.qty ?? "?"} → ${decAfter.qty ?? "?"}`
        : "Decrement button não encontrado",
      cartItemValidation: {
        action: "decrement",
        before: incAfter,
        after: decAfter,
        succeeded: decOk,
      },
    });
    await screenshotStable(page, { path: screenshotPath(ctx, "cart-6-decrement") });
    reportEnd(7, "decrement-qty", decHit ? (decOk ? "ok" : "failed") : "skipped", Date.now() - t6);

    // Step 8: set-qty-input — fill the quantity <input> directly with "3"
    // instead of clicking +/- repeatedly. Many minicarts render quantity
    // as read-only text (not an <input>) — that's expected and should be
    // "skipped", not "failed".
    reportStart(8, "set-qty-input");
    const t6b = Date.now();
    const qtyInputHit = await firstVisibleLocator(page, selFor(ctx, "quantityInput"));
    let qtyInputStatus: StepCapture["status"] = "skipped";
    let qtyInputNote: string | undefined;
    let qtyInputAfter: CartTotals = {};
    if (!qtyInputHit) {
      qtyInputNote =
        "quantidade renderizada como texto (sem <input>) — não dá pra setar diretamente";
    } else {
      await qtyInputHit.locator.fill("3").catch(() => undefined);
      await qtyInputHit.locator.press("Enter").catch(() => undefined);
      qtyInputAfter = await waitForCartMutation(
        page,
        ctx,
        (t) => (t.qty ?? 0) === 3 || (t.totalQty ?? 0) === 3,
      );
      const gotThree = (qtyInputAfter.qty ?? 0) === 3 || (qtyInputAfter.totalQty ?? 0) === 3;
      qtyInputStatus = gotThree ? "ok" : "failed";
      qtyInputNote = gotThree
        ? undefined
        : `qty após fill('3') = ${qtyInputAfter.qty ?? qtyInputAfter.totalQty ?? "?"}`;
    }
    steps.push({
      step: 8,
      name: "set-qty-input",
      side: ctx.side,
      viewport: ctx.viewport,
      status: qtyInputStatus,
      durationMs: Date.now() - t6b,
      screenshotPath: screenshotPath(ctx, "cart-6b-set-qty"),
      selectorKey: "quantityInput",
      usedSelector: qtyInputHit?.selector,
      note: qtyInputNote,
      actionDescription:
        qtyInputStatus === "ok"
          ? `Fill('3') no quantity input → qty=${qtyInputAfter.qty ?? qtyInputAfter.totalQty ?? "?"}`
          : qtyInputStatus === "skipped"
            ? qtyInputNote
            : `set-qty-input failed: ${qtyInputNote ?? ""}`,
    });
    if (qtyInputStatus !== "skipped") {
      await screenshotStable(page, { path: screenshotPath(ctx, "cart-6b-set-qty") });
    }
    reportEnd(8, "set-qty-input", qtyInputStatus, Date.now() - t6b, qtyInputNote);

    // Step 9: apply-invalid-coupon
    reportStart(9, "apply-invalid-coupon");
    const t7 = Date.now();
    const couponInputHit = await findElement(page, ctx, {
      key: "cartCouponInput",
      intent:
        "Encontrar o <input> de CUPOM / código promocional no carrinho aberto (placeholder costuma ser 'Digite seu cupom', 'Insira o código'). NÃO confundir com input de CEP/frete.",
      budget,
      stepName: "cart-coupon-input",
    });
    const before7 = await parseCartTotals(page, ctx);
    let couponErrorShown = false;
    let couponSubmitted = false;
    const invalidCode = ctx.rc.coupon?.invalidCode ?? "INVALIDCOUPON123-XYZ";
    if (couponInputHit) {
      await couponInputHit.locator.fill(invalidCode).catch(() => undefined);
      const submitHit = await findElement(page, ctx, {
        key: "cartCouponSubmit",
        intent:
          "Encontrar o botão de submeter cupom — 'Aplicar', 'Apply', 'Validar' — junto ao input de cupom no carrinho.",
        budget,
        stepName: "cart-coupon-submit",
      });
      if (submitHit) {
        couponSubmitted = true;
        await submitHit.locator.click({ timeout: 3_000 }).catch(() => undefined);
        await waitForCartMutation(page, ctx, () => false, 2_000);
        // Detect error: page text mentions inválido/invalid/não encontrado
        const text = await withCap(
          page
            .locator("body")
            .innerText()
            .catch(() => ""),
          1_500,
          "",
        );
        couponErrorShown = /(inv[aá]lid|n[aã]o encontrado|n[aã]o existe|expired|expirado)/i.test(
          text,
        );
      }
    }
    const after7 = await parseCartTotals(page, ctx);
    const totalUnchanged = before7.price === after7.price;
    const couponStatus: StepCapture["status"] = couponInputHit
      ? couponSubmitted
        ? couponErrorShown && totalUnchanged
          ? "ok"
          : "failed"
        : "skipped"
      : "skipped";
    steps.push({
      step: 9,
      name: "apply-invalid-coupon",
      side: ctx.side,
      viewport: ctx.viewport,
      status: couponStatus,
      durationMs: Date.now() - t7,
      screenshotPath: screenshotPath(ctx, "cart-7-coupon"),
      selectorKey: "cartCouponInput",
      usedSelector: couponInputHit?.selector,
      actionDescription: couponInputHit
        ? couponSubmitted
          ? `Cupom inválido aplicado — erro visível: ${couponErrorShown}, total inalterado: ${totalUnchanged}`
          : "Coupon input encontrado, submit button ausente"
        : "Coupon input não encontrado",
      cartItemValidation: {
        action: "apply-coupon",
        before: before7,
        after: after7,
        succeeded: couponStatus === "ok",
      },
    });
    await screenshotStable(page, { path: screenshotPath(ctx, "cart-7-coupon") });
    reportEnd(9, "apply-invalid-coupon", couponStatus, Date.now() - t7);

    // Step 10: apply-valid-coupon — only when rc.coupon.validCode is
    // configured (parity has no way to know a real discount code on its
    // own); otherwise skipped. Passes when the total drops or a discount
    // totalizer/row appears — either signal is enough since some stores
    // apply the discount to a sub-line rather than the grand total shown
    // by `cartTotalPrice`.
    reportStart(10, "apply-valid-coupon");
    const t8b = Date.now();
    const validCode = ctx.rc.coupon?.validCode;
    let validCouponStatus: StepCapture["status"] = "skipped";
    let validCouponNote: string | undefined;
    let before8b: CartTotals | undefined;
    let after8b: CartTotals | undefined;
    if (!validCode) {
      validCouponNote = "rc.coupon.validCode não configurado";
    } else {
      const couponInputHit2 = await findElement(page, ctx, {
        key: "cartCouponInput",
        intent: "Encontrar o <input> de CUPOM no carrinho aberto (mesmo campo do cupom inválido).",
        budget,
        stepName: "cart-coupon-input-valid",
      });
      if (!couponInputHit2) {
        validCouponNote = "coupon input não encontrado";
      } else {
        before8b = await parseCartTotals(page, ctx);
        await couponInputHit2.locator.fill(validCode).catch(() => undefined);
        const submitHit2 = await findElement(page, ctx, {
          key: "cartCouponSubmit",
          intent: "Encontrar o botão de submeter cupom junto ao input de cupom no carrinho.",
          budget,
          stepName: "cart-coupon-submit-valid",
        });
        if (!submitHit2) {
          validCouponNote = "submit button não encontrado";
        } else {
          await submitHit2.locator.click({ timeout: 3_000 }).catch(() => undefined);
          await waitForCartMutation(page, ctx, () => false, 2_000);
          after8b = await parseCartTotals(page, ctx);
          const priceBefore = before8b.price ? parsePriceBRL(before8b.price) : null;
          const priceAfter = after8b.price ? parsePriceBRL(after8b.price) : null;
          const priceDropped =
            priceBefore !== null && priceAfter !== null ? priceAfter < priceBefore : false;
          const discountText = await withCap(
            page
              .locator("body")
              .innerText()
              .catch(() => ""),
            1_500,
            "",
          );
          const discountRowShown = /(desconto|discount|cupom aplicado|coupon applied)/i.test(
            discountText,
          );
          validCouponStatus = priceDropped || discountRowShown ? "ok" : "failed";
          validCouponNote =
            validCouponStatus === "ok"
              ? undefined
              : `priceDropped=${priceDropped}(${priceBefore}→${priceAfter}) discountRowShown=${discountRowShown}`;
        }
      }
    }
    steps.push({
      step: 10,
      name: "apply-valid-coupon",
      side: ctx.side,
      viewport: ctx.viewport,
      status: validCouponStatus,
      durationMs: Date.now() - t8b,
      screenshotPath: screenshotPath(ctx, "cart-8b-valid-coupon"),
      selectorKey: "cartCouponInput",
      note: validCouponNote,
      actionDescription:
        validCouponStatus === "ok"
          ? "Cupom válido aplicado — desconto refletido"
          : `apply-valid-coupon ${validCouponStatus}: ${validCouponNote ?? ""}`,
      cartItemValidation: validCode
        ? {
            action: "apply-valid-coupon",
            before: before8b,
            after: after8b,
            succeeded: validCouponStatus === "ok",
          }
        : undefined,
    });
    if (validCouponStatus !== "skipped") {
      await screenshotStable(page, { path: screenshotPath(ctx, "cart-8b-valid-coupon") });
    }
    reportEnd(10, "apply-valid-coupon", validCouponStatus, Date.now() - t8b, validCouponNote);

    // Step 11: seller-code-null — VTEX-only, informational orderForm probe.
    // Typing "null" (the literal string) into a seller-code field is a
    // known VTEX quirk: the platform accepts it and resolves the seller
    // itself, so this validates the cart/orderForm accepts the mutation
    // without the flow needing to know a real seller id. Gated to
    // vtex/vtex-fs; NEVER fails the run — status is only ok/skipped/warn,
    // and any anomaly surfaces as a low-severity, inconclusive note (see
    // src/checks/cart-interactions-flow.ts, which must never escalate this
    // step to critical/high).
    reportStart(11, "seller-code-null");
    const t7b = Date.now();
    let sellerStatus: StepCapture["status"] = "skipped";
    let sellerNote: string | undefined;
    if (ctx.platform !== "vtex" && ctx.platform !== "vtex-fs") {
      sellerNote = `plataforma "${ctx.platform ?? "custom"}" não é VTEX — probe pulado`;
    } else {
      const sellerHit = await findElement(page, ctx, {
        key: "sellerCodeInput",
        intent:
          "Encontrar um campo de CÓDIGO DE VENDEDOR ('seller code') no carrinho/checkout — raro, geralmente um recurso de debug/backoffice VTEX. Retornar vazio se não existir.",
        budget,
        stepName: "cart-seller-code",
      });
      if (!sellerHit) {
        sellerNote = "campo de código de vendedor não encontrado nesta loja";
      } else {
        const before9 = await parseCartTotals(page, ctx);
        await sellerHit.locator.fill("null").catch(() => undefined);
        const submitHit9 = await findElement(page, ctx, {
          key: "cartCouponSubmit",
          intent:
            "Botão de submeter próximo ao campo de código de vendedor (mesmo padrão de submit do cupom).",
          budget,
          stepName: "cart-seller-code-submit",
        });
        if (submitHit9) {
          await submitHit9.locator.click({ timeout: 3_000 }).catch(() => undefined);
        } else {
          await sellerHit.locator.press("Enter").catch(() => undefined);
        }
        await waitForCartMutation(page, ctx, () => false, 1_500);
        const after9 = await parseCartTotals(page, ctx);
        // "Accepted" = cart still intact (no crash/blank state). This is a
        // health probe, not a functional assertion — a cart that stays
        // populated after the mutation is the only signal we look for.
        // NOTE: status is deliberately ALWAYS "ok" here (StepCapture has no
        // "warn" status) — an anomaly is surfaced only via `note`, and the
        // comparative check (cart-interactions-flow.ts) must treat this
        // step as informational-only regardless of note content.
        const cartIntact = (after9.items ?? after9.qty ?? 0) > 0 || (before9.items ?? 0) === 0;
        sellerStatus = "ok";
        sellerNote = cartIntact
          ? "seller=null aceito, carrinho intacto"
          : "seller=null aceito, mas carrinho pareceu esvaziar — anomalia não-bloqueante, investigar";
      }
    }
    steps.push({
      step: 11,
      name: "seller-code-null",
      side: ctx.side,
      viewport: ctx.viewport,
      status: sellerStatus,
      durationMs: Date.now() - t7b,
      screenshotPath: screenshotPath(ctx, "cart-7b-seller-null"),
      selectorKey: "sellerCodeInput",
      note: sellerNote,
      actionDescription: `seller-code-null (probe informativo VTEX): ${sellerNote ?? ""}`,
    });
    reportEnd(11, "seller-code-null", sellerStatus, Date.now() - t7b, sellerNote);

    // Step 12: remove-item — loop until the cart has no rows left (max 3
    // iterations) so `verify-empty-state` still passes even when the cart
    // now holds 2 items (add-second-item).
    reportStart(12, "remove-item");
    const t8 = Date.now();
    const before8 = after7;
    let removeHit = await findElement(page, ctx, {
      key: "cartRemoveItem",
      intent:
        "Encontrar o botão de REMOVER ITEM (ícone de lixeira, 'Remover', 'Excluir') dentro de um item do carrinho. Não confundir com fechar minicart drawer.",
      budget,
      stepName: "cart-remove-item",
    });
    let removed = false;
    let removeIterations = 0;
    const foundRemoveButton = !!removeHit;
    if (removeHit) {
      for (let i = 0; i < 3; i++) {
        removeIterations++;
        await removeHit.locator.click({ timeout: 3_000 }).catch(() => undefined);
        await waitForCartMutation(page, ctx, () => false, 1_800);
        const stillThere = await firstVisibleLocator(page, selFor(ctx, "cartItemRow"));
        if (!stillThere) {
          removed = true;
          break;
        }
        removeHit = await findElement(page, ctx, {
          key: "cartRemoveItem",
          intent: "Encontrar o botão de REMOVER ITEM do próximo item ainda presente no carrinho.",
          budget,
          stepName: "cart-remove-item",
        });
        if (!removeHit) break;
      }
    }
    steps.push({
      step: 12,
      name: "remove-item",
      side: ctx.side,
      viewport: ctx.viewport,
      status: foundRemoveButton ? (removed ? "ok" : "failed") : "skipped",
      durationMs: Date.now() - t8,
      screenshotPath: screenshotPath(ctx, "cart-8-remove"),
      selectorKey: "cartRemoveItem",
      usedSelector: removeHit?.selector,
      actionDescription: foundRemoveButton
        ? removed
          ? `Item(ns) removido(s) em ${removeIterations} iteração(ões) — carrinho vazio`
          : "Click no remove mas item ainda visível"
        : "Remove button não encontrado",
      cartItemValidation: {
        action: "remove",
        before: before8,
        after: { qty: removed ? 0 : (before8.qty ?? undefined) },
        succeeded: removed,
      },
    });
    await screenshotStable(page, { path: screenshotPath(ctx, "cart-8-remove") });
    reportEnd(
      12,
      "remove-item",
      foundRemoveButton ? (removed ? "ok" : "failed") : "skipped",
      Date.now() - t8,
    );

    // Step 13: verify-empty-state
    reportStart(13, "verify-empty-state");
    const t9 = Date.now();
    const emptyText = await detectEmptyCartBanner(page);
    const emptyStatus: StepCapture["status"] = emptyText ? "ok" : removed ? "failed" : "skipped";
    steps.push({
      step: 13,
      name: "verify-empty-state",
      side: ctx.side,
      viewport: ctx.viewport,
      status: emptyStatus,
      durationMs: Date.now() - t9,
      screenshotPath: screenshotPath(ctx, "cart-9-empty"),
      actionDescription: emptyText
        ? `Empty state visível: "${emptyText.slice(0, 80)}"`
        : "Empty state não detectado",
      note: emptyText ?? undefined,
    });
    await screenshotStable(page, { path: screenshotPath(ctx, "cart-9-empty") });
    reportEnd(13, "verify-empty-state", emptyStatus, Date.now() - t9);

    // Steps 6-13 (qty +/-, coupon, remove-item) all clicked real elements
    // on this same post-reload document — sample the INP they produced.
    await captureInpSnapshot(page, pages[pages.length - 1]!);
  } finally {
    await page.close().catch(() => undefined);
  }

  return { pages, steps };
}
