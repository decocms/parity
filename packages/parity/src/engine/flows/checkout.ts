/**
 * Checkout flow — goes where `purchase-journey` stops. `go-checkout` proves the cart reaches
 * `/checkout`; this flow walks the VTEX checkout itself: identification, profile, address,
 * shipping option, payment method (Pix). Then it STOPS, with Pix selected and a screenshot, unless
 * the run was started with `--allow-order` AND `.parityrc.json` has `checkout.placeOrder: true`,
 * in which case it submits and asserts the Pix code/QR rendered.
 *
 * Why two gates for one action: submitting creates a real order in the account's OMS (unpaid Pix,
 * it expires — but it is there, with the test account's data, every month). A config file in a
 * repo must not be enough to make that happen; the operator has to say so on the command line.
 *
 * Selectors are the VTEX checkout-ui ids (`#client-email`, `#ship-postalCode`, …), which are stable
 * across stores because the checkout is VTEX's, not the storefront's. A store with a custom
 * checkout gets `inconclusive` at the first missing element — it is not a bug that we cannot
 * drive a checkout we do not know.
 *
 * Profile data: email from `PARITY_LOGIN_EMAIL`, name from `PARITY_CHECKOUT_NAME` ("First Last"),
 * document (CPF) from `PARITY_CHECKOUT_DOCUMENT`, phone from `PARITY_CHECKOUT_PHONE`. Address from
 * `rc.checkout.address`. The logged-in session usually pre-fills profile fields, so the env vars
 * are only needed when VTEX asks.
 */

import type { Page } from "playwright";
import type { PageCapture, StepCapture } from "../../types/schema.ts";
import { vtexSelectors } from "../platforms/vtex.ts";
import { seedCartForInteractions } from "./cart-interactions.ts";
import { extractCheckoutPanels } from "./checkout-panels.ts";
import type { FlowContext, FlowResult } from "./shared.ts";
import { firstVisibleLocator, selFor, withCap } from "./shared.ts";
import {
  type ProbeOutcome,
  attachPageErrorCollector,
  looksLikeErrorPage,
  probeStep,
  safeGoto,
} from "./sweep-probe.ts";

const STEP_NAMES = [
  "seed-cart",
  "reach-checkout",
  "identify-email",
  "fill-profile",
  "fill-address",
  "choose-shipping",
  "select-payment",
  "place-order",
] as const;

const PANEL_STEPS = new Set<string>(["reach-checkout", "select-payment"]);

/** Fill if visible and empty; a pre-filled field (logged-in profile) is left alone. */
async function fillIfEmpty(
  page: Page,
  selector: string,
  value: string | undefined,
): Promise<boolean> {
  if (!value) return false;
  const el = page.locator(selector).first();
  if (!(await el.isVisible({ timeout: 1_500 }).catch(() => false))) return false;
  const current = await el.inputValue().catch(() => "");
  if (current.trim()) return true;
  await el.fill(value).catch(() => undefined);
  return true;
}

async function clickIfVisible(page: Page, selectors: string[], timeout = 2_000): Promise<boolean> {
  for (const sel of selectors) {
    const el = page.locator(sel).first();
    if (await el.isVisible({ timeout }).catch(() => false)) {
      await el.click({ timeout: 5_000 }).catch(() => undefined);
      return true;
    }
  }
  return false;
}

async function waitVisible(
  page: Page,
  selectors: string[],
  timeoutMs: number,
): Promise<string | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const sel of selectors) {
      if (
        await page
          .locator(sel)
          .first()
          .isVisible({ timeout: 300 })
          .catch(() => false)
      )
        return sel;
    }
    await page.waitForTimeout(400);
  }
  return null;
}

export async function flowCheckout(ctx: FlowContext): Promise<FlowResult> {
  const pages: PageCapture[] = [];
  const steps: StepCapture[] = [];
  const total = STEP_NAMES.length;
  const page = await ctx.ctx.newPage();
  const errors = attachPageErrorCollector(page);
  let index = 0;
  const record = async (base: ProbeOutcome, startedAt: number) => {
    const name = STEP_NAMES[index]!;
    index += 1;
    // The checkout's own words (totals, Pix %, cashback) at the cart and at the payment choice, so
    // `checkout-panels` can compare them across sides. Before place-order: nothing is submitted.
    const outcome: ProbeOutcome =
      base.verdict === "ok" && PANEL_STEPS.has(name)
        ? { ...base, panels: await extractCheckoutPanels(page) }
        : base;
    steps.push(
      await probeStep({
        ctx,
        page,
        index,
        total,
        name,
        outcome,
        startedAt,
        errors,
        screenshot: true,
      }),
    );
    return outcome.verdict;
  };
  const skipRest = (reason: string) => {
    while (index < total) {
      const name = STEP_NAMES[index]!;
      index += 1;
      steps.push({
        step: index,
        name,
        side: ctx.side,
        viewport: ctx.viewport,
        status: "skipped",
        durationMs: 0,
        screenshotPath: "",
        note: reason,
        detail: { verdict: "inconclusive" },
      });
    }
  };
  const cfg = ctx.rc.checkout;
  const address = cfg?.address ?? {};
  const email = process.env.PARITY_LOGIN_EMAIL;
  const [firstName, ...rest] = (process.env.PARITY_CHECKOUT_NAME ?? "").split(" ");
  const lastName = rest.join(" ");
  const document = process.env.PARITY_CHECKOUT_DOCUMENT;
  const phone = process.env.PARITY_CHECKOUT_PHONE;
  const paymentLabel = (cfg?.paymentLabel ?? "pix").toLowerCase();

  try {
    if (!cfg?.enabled) {
      skipRest("checkout.enabled !== true in .parityrc.json");
      return { pages, steps };
    }

    // 1. seed-cart
    let t = Date.now();
    ctx.onStep?.({ phase: "start", name: STEP_NAMES[0], index: 1, total });
    const seed = await seedCartForInteractions(page, ctx);
    pages.push(...seed.pages);
    if (!seed.opened) {
      await record(
        {
          verdict: "inconclusive",
          summary: `Checkout: carrinho não semeado (${seed.note ?? "?"})`,
        },
        t,
      );
      skipRest("cart-not-seeded");
      return { pages, steps };
    }
    await record({ verdict: "ok", summary: "Carrinho semeado com 1 item" }, t);
    errors.markBaseline();

    // 2. reach-checkout
    t = Date.now();
    ctx.onStep?.({ phase: "start", name: STEP_NAMES[1], index: 2, total });
    const checkoutBtn = await firstVisibleLocator(page, selFor(ctx, "checkoutButton"));
    if (!checkoutBtn) {
      await record(
        {
          verdict: "inconclusive",
          summary: "Checkout: botão 'Finalizar compra' não detectado no minicart",
        },
        t,
      );
      skipRest("no-checkout-button");
      return { pages, steps };
    }
    await Promise.all([
      page.waitForURL(/checkout|carrinho|cart/i, { timeout: 20_000 }).catch(() => undefined),
      checkoutBtn.locator.click({ timeout: 5_000 }).catch(() => undefined),
    ]);
    await page.waitForLoadState("networkidle", { timeout: 8_000 }).catch(() => undefined);
    const atCheckout = /checkout|carrinho|cart/i.test(page.url());
    if (!atCheckout || (await looksLikeErrorPage(page))) {
      await record(
        {
          verdict: "bug",
          severity: "critical",
          summary: `Checkout não abriu a partir do minicart (URL atual: ${page.url()})`,
          expected: "Navegar para /checkout com o item no carrinho",
          actual: page.url(),
          reproduction: [
            "Adicionar um produto ao carrinho",
            "Abrir o minicart",
            "Clicar em 'Finalizar compra'",
          ],
        },
        t,
      );
      skipRest("checkout-not-reached");
      return { pages, steps };
    }
    await record(
      { verdict: "ok", summary: `Checkout aberto em ${page.url()}`, url: page.url() },
      t,
    );

    // VTEX cart page (`/checkout/#/cart`) has a "Fechar pedido" button before identification.
    await clickIfVisible(
      page,
      [
        vtexSelectors.checkoutButton,
        "a:has-text('Fechar pedido')",
        "button:has-text('Fechar pedido')",
      ],
      3_000,
    );
    await page.waitForTimeout(1_000);

    // 3. identify-email
    t = Date.now();
    ctx.onStep?.({ phase: "start", name: STEP_NAMES[2], index: 3, total });
    const emailField = await waitVisible(page, ["#client-email", "input[type='email']"], 8_000);
    const profileVisible = await waitVisible(
      page,
      ["#client-first-name", "#ship-postalCode", ".shipping-data", ".payment-group-list-btn"],
      500,
    );
    if (!emailField && !profileVisible) {
      await record(
        {
          verdict: "inconclusive",
          summary: "Checkout: nem identificação nem perfil detectados",
          url: page.url(),
        },
        t,
      );
      skipRest("unknown-checkout");
      return { pages, steps };
    }
    if (emailField) {
      if (!email) {
        await record(
          {
            verdict: "inconclusive",
            summary: "Checkout pede email e PARITY_LOGIN_EMAIL não está definido",
            url: page.url(),
          },
          t,
        );
        skipRest("no-email");
        return { pages, steps };
      }
      await fillIfEmpty(page, emailField, email);
      await clickIfVisible(page, [
        "#btn-client-pre-email",
        "button:has-text('Continuar')",
        "button[type='submit']",
      ]);
      await page.waitForTimeout(2_500);
    }
    await record(
      {
        verdict: "ok",
        summary: emailField ? "Email identificado" : "Email já identificado pela sessão",
        url: page.url(),
      },
      t,
    );

    // 4. fill-profile (only what VTEX asks for and is empty)
    t = Date.now();
    ctx.onStep?.({ phase: "start", name: STEP_NAMES[3], index: 4, total });
    const asksProfile = await waitVisible(
      page,
      ["#client-first-name", "#client-document", "#client-phone"],
      6_000,
    );
    if (asksProfile) {
      const missing: string[] = [];
      if (
        !(await fillIfEmpty(page, "#client-first-name", firstName)) &&
        (await page
          .locator("#client-first-name")
          .isVisible()
          .catch(() => false))
      )
        missing.push("PARITY_CHECKOUT_NAME");
      await fillIfEmpty(page, "#client-last-name", lastName);
      if (
        !(await fillIfEmpty(page, "#client-document", document)) &&
        (await page
          .locator("#client-document")
          .isVisible()
          .catch(() => false))
      )
        missing.push("PARITY_CHECKOUT_DOCUMENT");
      if (
        !(await fillIfEmpty(page, "#client-phone", phone)) &&
        (await page
          .locator("#client-phone")
          .isVisible()
          .catch(() => false))
      )
        missing.push("PARITY_CHECKOUT_PHONE");
      const stillEmpty = [];
      for (const sel of ["#client-first-name", "#client-document", "#client-phone"]) {
        const el = page.locator(sel).first();
        if (
          (await el.isVisible().catch(() => false)) &&
          !(await el.inputValue().catch(() => "")).trim()
        )
          stillEmpty.push(sel);
      }
      if (stillEmpty.length) {
        await record(
          {
            verdict: "inconclusive",
            summary: `Checkout pede dados de perfil que não temos (${stillEmpty.join(", ")}) — defina ${[...new Set(missing)].join(", ")}`,
            url: page.url(),
          },
          t,
        );
        skipRest("profile-incomplete");
        return { pages, steps };
      }
      await clickIfVisible(page, [
        "#go-to-shipping",
        "button:has-text('Ir para a entrega')",
        "button:has-text('Ir para entrega')",
      ]);
      await page.waitForTimeout(2_000);
      await record({ verdict: "ok", summary: "Perfil preenchido", url: page.url() }, t);
    } else {
      await record(
        { verdict: "ok", summary: "Perfil já preenchido pela conta", url: page.url() },
        t,
      );
    }

    // 5. fill-address
    t = Date.now();
    ctx.onStep?.({ phase: "start", name: STEP_NAMES[4], index: 5, total });
    const asksCep = await waitVisible(page, ["#ship-postalCode"], 6_000);
    if (asksCep) {
      const cep = (address.postalCode ?? ctx.rc.cep).replace(/\D/g, "");
      await page
        .locator("#ship-postalCode")
        .first()
        .fill(cep)
        .catch(() => undefined);
      await page.waitForTimeout(3_000); // VTEX looks the CEP up and reveals the street fields
      await fillIfEmpty(page, "#ship-street", address.street);
      await fillIfEmpty(page, "#ship-number", address.number ?? "100");
      await fillIfEmpty(page, "#ship-complement", address.complement);
      await fillIfEmpty(page, "#ship-neighborhood", address.neighborhood);
      await fillIfEmpty(page, "#ship-city", address.city);
      await fillIfEmpty(page, "#ship-state", address.state);
      await fillIfEmpty(
        page,
        "#ship-receiverName",
        address.receiverName ?? process.env.PARITY_CHECKOUT_NAME,
      );
      const unserviced = await page
        .locator("text=/não entregamos|não atendemos|indisponível para o CEP/i")
        .first()
        .isVisible({ timeout: 500 })
        .catch(() => false);
      if (unserviced) {
        await record(
          {
            verdict: "inconclusive",
            summary: `Checkout: loja não entrega no CEP ${cep} — troque checkout.address.postalCode`,
            url: page.url(),
          },
          t,
        );
        skipRest("cep-unserviced");
        return { pages, steps };
      }
      await record(
        { verdict: "ok", summary: `Endereço preenchido (CEP ${cep})`, url: page.url() },
        t,
      );
    } else if (
      await waitVisible(page, [".shipping-data", "#shipping-data", ".address-summary"], 1_000)
    ) {
      await record({ verdict: "ok", summary: "Endereço já salvo na conta", url: page.url() }, t);
    } else {
      await record(
        {
          verdict: "inconclusive",
          summary: "Checkout: etapa de endereço não detectada",
          url: page.url(),
        },
        t,
      );
      skipRest("no-address-step");
      return { pages, steps };
    }

    // 6. choose-shipping (first option is pre-selected by VTEX; just advance)
    t = Date.now();
    ctx.onStep?.({ phase: "start", name: STEP_NAMES[5], index: 6, total });
    errors.reset();
    const shippingOption = await waitVisible(
      page,
      [
        vtexSelectors.shippingOption,
        ".shp-option",
        "#shipping-option-delivery",
        "input[name='shipping-option']",
      ],
      10_000,
    );
    const advanced = await clickIfVisible(
      page,
      [
        "#btn-go-to-payment",
        "button:has-text('Ir para o pagamento')",
        "button:has-text('Ir para pagamento')",
      ],
      3_000,
    );
    await page.waitForTimeout(2_500);
    const noShipping = await page
      .locator("text=/nenhuma opção de entrega|sem opções de frete|não há opções/i")
      .first()
      .isVisible({ timeout: 500 })
      .catch(() => false);
    if (noShipping) {
      await record(
        {
          verdict: "bug",
          severity: "high",
          summary: "Checkout: nenhuma opção de frete para o endereço de teste",
          expected: "Ao menos uma transportadora disponível",
          actual: "Mensagem de 'sem opções de entrega'",
          reproduction: [
            "Adicionar item",
            "Ir ao checkout",
            `Informar o CEP ${address.postalCode ?? ctx.rc.cep}`,
          ],
          url: page.url(),
        },
        t,
      );
      skipRest("no-shipping");
      return { pages, steps };
    }
    await record(
      {
        verdict: shippingOption || advanced ? "ok" : "inconclusive",
        summary: shippingOption
          ? "Opção de frete selecionada"
          : "Etapa de frete não detectada explicitamente — avançou mesmo assim",
        url: page.url(),
      },
      t,
    );

    // 7. select-payment (Pix)
    t = Date.now();
    ctx.onStep?.({ phase: "start", name: STEP_NAMES[6], index: 7, total });
    const paymentList = await waitVisible(
      page,
      [".payment-group-list-btn", "#payment-data", ".payment-group-item"],
      12_000,
    );
    if (!paymentList) {
      await record(
        {
          verdict: "bug",
          severity: "critical",
          summary: "Checkout não chegou à etapa de pagamento",
          expected: "Lista de meios de pagamento",
          actual: `URL ${page.url()}${errors.novel()[0] ? ` · erro: ${errors.novel()[0]}` : ""}`,
          reproduction: [
            "Adicionar item",
            "Ir ao checkout",
            "Preencher email/endereço",
            "Ir para o pagamento",
          ],
          url: page.url(),
        },
        t,
      );
      skipRest("no-payment-step");
      return { pages, steps };
    }
    const pix = page
      .locator(
        ".payment-group-item, .payment-group-list-btn a, .payment-group-list-btn button, [id*='payment-group']",
      )
      .filter({ hasText: new RegExp(paymentLabel, "i") })
      .first();
    if (!(await pix.isVisible({ timeout: 3_000 }).catch(() => false))) {
      await record(
        {
          verdict: "bug",
          severity: "high",
          summary: `Checkout: meio de pagamento "${paymentLabel}" não está disponível`,
          expected: `Opção ${paymentLabel} na lista de pagamentos`,
          actual: "Opção ausente",
          reproduction: ["Adicionar item", "Ir ao checkout até o pagamento"],
          url: page.url(),
          suggestedFix:
            "Conferir a condição de pagamento Pix (afiliação/gateway) para o canal de vendas da loja.",
        },
        t,
      );
      skipRest("no-pix");
      return { pages, steps };
    }
    await pix.click({ timeout: 5_000 }).catch(() => undefined);
    await page.waitForTimeout(1_500);
    await record(
      { verdict: "ok", summary: `Pagamento "${paymentLabel}" selecionado`, url: page.url() },
      t,
    );

    // 8. place-order — doubly gated.
    t = Date.now();
    ctx.onStep?.({ phase: "start", name: STEP_NAMES[7], index: 8, total });
    if (!(cfg.placeOrder && ctx.allowOrder)) {
      await record(
        {
          verdict: "ok",
          summary: cfg.placeOrder
            ? "Pedido NÃO enviado: rode com --allow-order para fechar o pedido Pix"
            : "Pedido NÃO enviado: checkout.placeOrder=false (parou com Pix selecionado)",
          url: page.url(),
        },
        t,
      );
      return { pages, steps };
    }
    errors.reset();
    const submitted = await clickIfVisible(
      page,
      ["#payment-data-submit", "button:has-text('Finalizar compra')", "button:has-text('Pagar')"],
      3_000,
    );
    const landed = await withCap(
      page
        .waitForURL(/orderPlaced|order-placed|pedido|confirmation/i, { timeout: 45_000 })
        .then(() => true)
        .catch(() => false),
      46_000,
      false,
    );
    const pixRendered = await waitVisible(
      page,
      ["img[src*='qr' i]", "canvas", "text=/copia e cola|pix copia|código pix|qr code/i"],
      15_000,
    );
    if (!submitted || (!landed && !pixRendered)) {
      await record(
        {
          verdict: "bug",
          severity: "critical",
          summary: "Pedido Pix não foi concluído",
          expected: "Página de pedido realizado com QR/código Pix",
          actual: `URL ${page.url()}${errors.novel()[0] ? ` · erro: ${errors.novel()[0]}` : ""}`,
          reproduction: ["Checkout até o pagamento", "Selecionar Pix", "Finalizar compra"],
          url: page.url(),
        },
        t,
      );
      return { pages, steps };
    }
    await record(
      {
        verdict: "ok",
        summary: `Pedido Pix gerado${pixRendered ? " (QR/código visível)" : ""} — ${page.url()}`,
        url: page.url(),
      },
      t,
    );
  } finally {
    await page.close().catch(() => undefined);
  }
  return { pages, steps };
}
