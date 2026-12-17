/**
 * Adversarial flow — tries to break the store the way a bored shopper or a bot would, with
 * inputs the happy-path flows never send: hostile search terms, absurd quantities, malformed
 * URLs, double clicks, history navigation, invalid form values.
 *
 * Every probe is an entry in `PROBES`; adding one is adding an object. A probe's job is to
 * observe, not to assert: it returns a `ProbeOutcome` and `probeStep` records it. Probes that
 * cannot find what they need return `inconclusive` — see `sweep-probe.ts` for why that is a
 * separate verdict from `ok`.
 *
 * Order matters a little: the URL probes come first because they need no page state; the cart
 * probes come last because they mutate the cart and the flow does not clean up after them (the
 * sweep runs in its own browser context, which is thrown away).
 */

import type { Locator, Page } from "playwright";
import type { PageCapture, StepCapture } from "../../types/schema.ts";
import { capturePage } from "../collect.ts";
import { seedCartForInteractions } from "./cart-interactions.ts";
import {
  parseCartTotals,
  parsePriceBRL,
  readCartCount,
  waitForCartMutation,
} from "./cart-helpers.ts";
import type { FlowContext, FlowResult } from "./shared.ts";
import {
  dismissOverlays,
  findCategoryUrl,
  findProductUrl,
  firstVisibleLocator,
  screenshotPath,
  selFor,
  withCap,
} from "./shared.ts";
import {
  type PageErrorCollector,
  type ProbeOutcome,
  attachPageErrorCollector,
  looksLikeErrorPage,
  probeStep,
  safeGoto,
  visibleTextLength,
} from "./sweep-probe.ts";

/** What the probes discovered about the store before running — shared so each probe is cheap. */
interface SweepTargets {
  plpUrl: string | null;
  pdpUrl: string | null;
  /** `https://host/s?q=__TERM__` — learned from one benign search; null when the URL doesn't carry the term. */
  searchUrlTemplate: string | null;
  /** True once the cart has at least one item (set by the cart seed probe). */
  cartSeeded: boolean;
}

interface Probe {
  name: string;
  /** Per-probe wall-clock cap. Default 45s; the cart seed walks home → PLP → PDP and needs more. */
  capMs?: number;
  run(
    page: Page,
    ctx: FlowContext,
    t: SweepTargets,
    errors: PageErrorCollector,
  ): Promise<ProbeOutcome>;
}

const SEARCH_TERM_PLACEHOLDER = "__TERM__";
const XSS_PAYLOAD = `<img src=x onerror="alert('parity-xss')">`;

/** A response (or a rendered page) that means the server fell over. */
async function serverFell(
  page: Page,
  r: { status: number; error?: string },
): Promise<string | null> {
  if (r.status >= 500) return `HTTP ${r.status}`;
  if (await looksLikeErrorPage(page)) return "página renderizou uma tela de erro";
  return null;
}

function probeUrl(
  name: string,
  describe: string,
  build: (t: SweepTargets, base: string) => string | null,
  opts: { blankIsBug?: boolean; expect?: string } = {},
): Probe {
  return {
    name,
    async run(page, ctx, t, errors) {
      const url = build(t, ctx.baseUrl);
      if (!url)
        return {
          verdict: "inconclusive",
          summary: `${describe}: sem URL base para montar a sonda`,
        };
      errors.reset();
      const r = await safeGoto(page, url);
      // The browser refusing the URL (or the network dropping) says nothing about the site.
      if (r.status === 0) {
        return {
          verdict: "inconclusive",
          summary: `${describe}: navegação não concluiu (${r.error ?? "sem resposta"})`,
          url,
        };
      }
      const fell = await serverFell(page, r);
      const repro = [`Abrir ${url}`];
      if (fell) {
        return {
          verdict: "bug",
          severity: "high",
          summary: `${describe}: ${fell}`,
          expected:
            opts.expect ??
            "Página responde 2xx/3xx/404 com conteúdo (ou redireciona para uma página válida)",
          actual: fell,
          reproduction: repro,
          url,
          suggestedFix:
            "Validar/sanear o parâmetro no loader e cair num fallback (página 1, 404 amigável) em vez de propagar o erro.",
        };
      }
      if (errors.novel().length) {
        return {
          verdict: "bug",
          severity: "medium",
          summary: `${describe}: ${errors.novel().length} erro(s) de runtime no browser`,
          expected: "Nenhum erro não tratado no console",
          actual: errors.novel()[0],
          reproduction: repro,
          url,
        };
      }
      if (opts.blankIsBug && r.status < 400 && (await visibleTextLength(page)) < 80) {
        return {
          verdict: "bug",
          severity: "medium",
          summary: `${describe}: página em branco (HTTP ${r.status}, quase nenhum texto visível)`,
          expected: opts.expect ?? "Conteúdo ou uma mensagem explicando o estado",
          actual: "Página sem conteúdo visível",
          reproduction: repro,
          url,
        };
      }
      return { verdict: "ok", summary: `${describe}: HTTP ${r.status}`, url };
    },
  };
}

function withQuery(url: string | null, q: Record<string, string>): string | null {
  if (!url) return null;
  const u = new URL(url);
  for (const [k, v] of Object.entries(q)) u.searchParams.set(k, v);
  return u.toString();
}

/** Open the search input, via trigger if needed. Null when the store has no detectable search. */
async function openSearchInput(page: Page, ctx: FlowContext): Promise<Locator | null> {
  // Defaults + overrides + learned only — the search flow already spent the LLM recovery budget
  // on this very input, and a probe that cannot find it reports `inconclusive`, not a guess.
  let hit = await firstVisibleLocator(page, selFor(ctx, "searchInput"));
  if (!hit) {
    const trigger = await firstVisibleLocator(page, selFor(ctx, "searchTrigger"));
    if (trigger) {
      await withCap(
        trigger.locator.click({ timeout: 3_000 }).catch(() => undefined),
        4_000,
        undefined,
      );
      await page.waitForTimeout(400);
      hit = await firstVisibleLocator(page, selFor(ctx, "searchInput"));
    }
  }
  return hit?.locator ?? null;
}

async function submitSearch(page: Page, input: Locator, term: string): Promise<void> {
  await input.fill("").catch(() => undefined);
  await input.fill(term).catch(() => undefined);
  await Promise.all([
    page.waitForLoadState("domcontentloaded", { timeout: 10_000 }).catch(() => undefined),
    input.press("Enter").catch(() => undefined),
  ]);
  await page.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => undefined);
}

/** Learn the search URL shape from a benign term so the hostile ones can go straight to it. */
const learnSearch: Probe = {
  name: "learn-search-url",
  async run(page, ctx, t, errors) {
    await safeGoto(page, ctx.baseUrl);
    await dismissOverlays(page, ctx).catch(() => undefined);
    const input = await openSearchInput(page, ctx);
    if (!input)
      return {
        verdict: "inconclusive",
        summary: "Busca: input não detectado — sondas de busca não verificadas",
      };
    const term = `parity${Date.now().toString(36).slice(-4)}`;
    await submitSearch(page, input, term);
    // A benign search is the baseline for the hostile ones.
    errors.markBaseline();
    const url = page.url();
    if (url.includes(term)) {
      t.searchUrlTemplate = url.replace(term, SEARCH_TERM_PLACEHOLDER);
      return { verdict: "ok", summary: `Busca navega por URL (${new URL(url).pathname})`, url };
    }
    // SPA search that keeps the term off the URL: hostile probes type instead of navigating.
    t.searchUrlTemplate = null;
    return {
      verdict: "ok",
      summary: "Busca não expõe o termo na URL — sondas vão digitar no input",
      url,
    };
  },
};

function searchProbe(
  name: string,
  describe: string,
  term: string,
  check: {
    /** Extra condition on top of "no 5xx, no runtime error". */
    extra?: (page: Page, errors: PageErrorCollector) => Promise<ProbeOutcome | null>;
  },
): Probe {
  return {
    name,
    async run(page, ctx, t, errors) {
      errors.reset();
      let url: string;
      if (t.searchUrlTemplate) {
        url = t.searchUrlTemplate.replace(SEARCH_TERM_PLACEHOLDER, encodeURIComponent(term));
        const r = await safeGoto(page, url);
        const fell = await serverFell(page, r);
        if (fell) {
          return {
            verdict: "bug",
            severity: "high",
            summary: `${describe}: ${fell}`,
            expected: "Resultados ou estado vazio amigável",
            actual: fell,
            reproduction: [`Abrir ${url}`],
            url,
          };
        }
      } else {
        await safeGoto(page, ctx.baseUrl);
        const input = await openSearchInput(page, ctx);
        if (!input)
          return { verdict: "inconclusive", summary: `${describe}: input de busca não detectado` };
        await submitSearch(page, input, term);
        url = page.url();
        if (await looksLikeErrorPage(page)) {
          return {
            verdict: "bug",
            severity: "high",
            summary: `${describe}: página de erro após a busca`,
            reproduction: [`Abrir ${ctx.baseUrl}`, `Buscar por: ${JSON.stringify(term)}`],
            url,
          };
        }
      }
      const extra = check.extra ? await check.extra(page, errors) : null;
      if (extra) return { ...extra, url, reproduction: extra.reproduction ?? [`Abrir ${url}`] };
      if (errors.novel().length) {
        return {
          verdict: "bug",
          severity: "medium",
          summary: `${describe}: ${errors.novel().length} erro(s) de runtime`,
          actual: errors.novel()[0],
          reproduction: [`Abrir ${url}`],
          url,
        };
      }
      return { verdict: "ok", summary: `${describe}: sem erro`, url };
    },
  };
}

const xssExtra = async (page: Page, errors: PageErrorCollector): Promise<ProbeOutcome | null> => {
  if (errors.dialogs.some((d) => d.includes("parity-xss"))) {
    return {
      verdict: "bug",
      severity: "critical",
      summary: "Busca: termo com HTML executou script (XSS refletido)",
      expected: "Termo renderizado como texto (escapado)",
      actual: "alert() disparou a partir do termo buscado",
      suggestedFix:
        "Escapar o termo ao ecoar no título/breadcrumb/H1 da página de busca; nunca usar dangerouslySetInnerHTML com input do usuário.",
    };
  }
  const injected = await page
    .evaluate(() => document.querySelectorAll("img[onerror*='parity-xss']").length)
    .catch(() => 0);
  if (injected > 0) {
    return {
      verdict: "bug",
      severity: "critical",
      summary: "Busca: termo com HTML foi inserido no DOM sem escape",
      expected: "Termo renderizado como texto (escapado)",
      actual: `${injected} elemento(s) injetado(s) a partir do termo`,
      suggestedFix: "Escapar o termo ao ecoar na página de busca.",
    };
  }
  return null;
};

/** Seed the cart (home → PLP → PDP → add → minicart). Records PLP/PDP for the URL probes too. */
const seedCart: Probe = {
  name: "seed-cart",
  capMs: 180_000,
  async run(page, ctx, t) {
    const seed = await seedCartForInteractions(page, ctx);
    t.cartSeeded = seed.opened;
    t.plpUrl = t.plpUrl ?? seed.plpUrl ?? null;
    t.pdpUrl = t.pdpUrl ?? seed.firstProductHref ?? null;
    return seed.opened
      ? { verdict: "ok", summary: "Carrinho semeado com 1 item", url: page.url() }
      : {
          verdict: "inconclusive",
          summary: `Carrinho não semeado (${seed.note ?? "?"}) — sondas de carrinho não verificadas`,
        };
  },
};

function cartQtyProbe(name: string, value: string, describe: string): Probe {
  return {
    name,
    async run(page, ctx, t, errors) {
      if (!t.cartSeeded)
        return { verdict: "inconclusive", summary: `${describe}: carrinho não semeado` };
      // The minicart opens over the PDP, whose own quantity input is also visible: look inside
      // a cart row first, and only then fall back to the generic quantity selectors.
      const scoped = selFor(ctx, "cartItemRow").flatMap((row) => [
        `${row} input[type='number']`,
        `${row} input[inputmode='numeric']`,
        `${row} input[name*='quant' i]`,
      ]);
      const input = await firstVisibleLocator(page, [...scoped, ...selFor(ctx, "quantityInput")]);
      if (!input)
        return {
          verdict: "inconclusive",
          summary: `${describe}: input de quantidade não detectado no carrinho`,
        };
      errors.reset();
      const before = await parseCartTotals(page, ctx);
      await input.locator.fill(value).catch(() => undefined);
      await input.locator.press("Enter").catch(() => undefined);
      await input.locator.blur().catch(() => undefined);
      const after = await waitForCartMutation(
        page,
        ctx,
        (x) => x.qty !== before.qty || x.price !== before.price,
        3_000,
      );
      const price = after.price ? parsePriceBRL(after.price) : null;
      const repro = [
        "Adicionar um produto ao carrinho e abrir o minicart",
        `Digitar ${JSON.stringify(value)} no campo de quantidade e confirmar`,
      ];
      if (errors.novel().length) {
        return {
          verdict: "bug",
          severity: "high",
          summary: `${describe}: erro de runtime (${errors.novel()[0]})`,
          expected: "Quantidade rejeitada ou normalizada, sem erro",
          actual: errors.novel()[0],
          reproduction: repro,
        };
      }
      if (price !== null && price < 0) {
        return {
          verdict: "bug",
          severity: "critical",
          summary: `${describe}: total do carrinho ficou negativo (${after.price})`,
          expected: "Quantidade mínima 1; total nunca negativo",
          actual: `total ${after.price}`,
          reproduction: repro,
          suggestedFix: "Clampar a quantidade no handler (min 1) antes de chamar o orderForm.",
        };
      }
      if (after.qty !== undefined && after.qty <= 0 && Number(value) <= 0) {
        return {
          verdict: "bug",
          severity: "medium",
          summary: `${describe}: carrinho aceitou quantidade ${after.qty}`,
          expected: "Quantidade ≤ 0 remove o item ou volta para 1",
          actual: `quantidade exibida: ${after.qty}`,
          reproduction: repro,
        };
      }
      if (await looksLikeErrorPage(page)) {
        return {
          verdict: "bug",
          severity: "high",
          summary: `${describe}: página de erro`,
          reproduction: repro,
        };
      }
      return {
        verdict: "ok",
        summary: `${describe}: qty=${after.qty ?? "?"} total=${after.price ?? "?"}`,
      };
    },
  };
}

const doubleAdd: Probe = {
  name: "double-click-add-to-cart",
  async run(page, ctx, t, errors) {
    if (!t.pdpUrl)
      return { verdict: "inconclusive", summary: "Duplo clique no comprar: nenhum PDP conhecido" };
    const r = await safeGoto(page, t.pdpUrl);
    if (r.status >= 400)
      return { verdict: "inconclusive", summary: `Duplo clique no comprar: PDP HTTP ${r.status}` };
    await dismissOverlays(page, ctx).catch(() => undefined);
    const buy = await firstVisibleLocator(page, selFor(ctx, "buyButton"));
    if (!buy)
      return {
        verdict: "inconclusive",
        summary: "Duplo clique no comprar: botão comprar não detectado",
      };
    errors.reset();
    const countBefore = await readCartCount(page, ctx);
    await buy.locator.dblclick({ timeout: 5_000, delay: 40 }).catch(() => undefined);
    await waitForCartMutation(page, ctx, (x) => (x.qty ?? 0) > 0, 4_000);
    const countAfter = await readCartCount(page, ctx);
    const repro = [`Abrir ${t.pdpUrl}`, "Clicar duas vezes rapidamente em comprar"];
    if (errors.novel().length) {
      return {
        verdict: "bug",
        severity: "medium",
        summary: `Duplo clique no comprar: erro de runtime (${errors.novel()[0]})`,
        expected: "Segundo clique ignorado ou quantidade +2, sem erro",
        actual: errors.novel()[0],
        reproduction: repro,
        url: t.pdpUrl,
      };
    }
    if (await looksLikeErrorPage(page)) {
      return {
        verdict: "bug",
        severity: "high",
        summary: "Duplo clique no comprar: página de erro",
        reproduction: repro,
        url: t.pdpUrl,
      };
    }
    return {
      verdict: "ok",
      summary: `Duplo clique no comprar: badge ${countBefore} → ${countAfter}`,
      url: t.pdpUrl,
    };
  },
};

const historyNav: Probe = {
  name: "cart-survives-back-forward",
  async run(page, ctx, t) {
    if (!t.cartSeeded || !t.plpUrl)
      return { verdict: "inconclusive", summary: "Back/forward: carrinho não semeado" };
    await safeGoto(page, t.plpUrl);
    await page.goBack({ waitUntil: "domcontentloaded", timeout: 10_000 }).catch(() => undefined);
    await page.goForward({ waitUntil: "domcontentloaded", timeout: 10_000 }).catch(() => undefined);
    await page.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => undefined);
    const count = await readCartCount(page, ctx);
    const trigger = await firstVisibleLocator(page, selFor(ctx, "minicartTrigger"));
    if (count === 0 && trigger) {
      await trigger.locator.click({ timeout: 3_000 }).catch(() => undefined);
      await page.waitForTimeout(800);
      const row = await firstVisibleLocator(page, selFor(ctx, "cartItemRow"));
      if (!row) {
        return {
          verdict: "bug",
          severity: "medium",
          summary: "Carrinho vazio após navegar com voltar/avançar",
          expected: "Item continua no carrinho",
          actual: "Minicart sem itens e badge 0",
          reproduction: [
            "Adicionar item ao carrinho",
            "Ir para uma categoria",
            "Voltar e avançar no histórico",
            "Abrir o minicart",
          ],
          suggestedFix:
            "Reidratar o carrinho do orderForm/cookie no mount, não só no evento de add.",
        };
      }
    }
    return { verdict: "ok", summary: `Back/forward: carrinho preservado (badge ${count})` };
  },
};

const newsletterInvalid: Probe = {
  name: "newsletter-invalid-email",
  async run(page, ctx, _t, errors) {
    await safeGoto(page, ctx.baseUrl);
    const input = page
      .locator(
        "footer input[type='email'], footer input[name*='mail' i], [class*='newsletter' i] input",
      )
      .first();
    if (!(await input.isVisible({ timeout: 2_000 }).catch(() => false))) {
      return { verdict: "inconclusive", summary: "Newsletter: input não detectado" };
    }
    errors.reset();
    await input.scrollIntoViewIfNeeded().catch(() => undefined);
    await input.fill("nao-e-um-email").catch(() => undefined);
    const nativeInvalid = await input
      .evaluate((el) => !(el as HTMLInputElement).validity.valid)
      .catch(() => false);
    await input.press("Enter").catch(() => undefined);
    await page.waitForTimeout(1_500);
    if (nativeInvalid)
      return {
        verdict: "ok",
        summary: "Newsletter: browser bloqueou email inválido (validação nativa)",
      };
    const text = await page
      .evaluate(() => (document.body?.innerText ?? "").toLowerCase())
      .catch(() => "");
    if (/inv[aá]lid|verifique|e-?mail v[aá]lido/.test(text))
      return { verdict: "ok", summary: "Newsletter: mensagem de email inválido exibida" };
    if (/obrigado|sucesso|cadastrad|inscri/.test(text)) {
      return {
        verdict: "bug",
        severity: "low",
        summary: "Newsletter aceitou email inválido",
        expected: "Mensagem de validação",
        actual: "Mensagem de sucesso após enviar 'nao-e-um-email'",
        reproduction: ["Rolar até o rodapé", "Digitar 'nao-e-um-email' na newsletter e enviar"],
      };
    }
    return {
      verdict: "inconclusive",
      summary: "Newsletter: sem feedback detectável após email inválido",
    };
  },
};

const cepInvalid: Probe = {
  name: "cep-invalid",
  async run(page, ctx, t, errors) {
    if (!t.pdpUrl)
      return { verdict: "inconclusive", summary: "CEP inválido: nenhum PDP conhecido" };
    await safeGoto(page, t.pdpUrl);
    const input = await firstVisibleLocator(page, selFor(ctx, "cepInputPdp"));
    if (!input)
      return {
        verdict: "inconclusive",
        summary: "CEP inválido: input de CEP não detectado no PDP",
      };
    errors.reset();
    await input.locator.fill("00000000").catch(() => undefined);
    await input.locator.press("Enter").catch(() => undefined);
    await page.waitForTimeout(2_500);
    const repro = [`Abrir ${t.pdpUrl}`, "Digitar 00000-000 no cálculo de frete e confirmar"];
    if (errors.novel().length) {
      return {
        verdict: "bug",
        severity: "medium",
        summary: `CEP inválido: erro de runtime (${errors.novel()[0]})`,
        expected: "Mensagem 'CEP inválido/não encontrado'",
        actual: errors.novel()[0],
        reproduction: repro,
        url: t.pdpUrl,
      };
    }
    const text = await page
      .evaluate(() => (document.body?.innerText ?? "").toLowerCase())
      .catch(() => "");
    if (
      /cep inv[aá]lido|n[aã]o encontrado|n[aã]o atendemos|indispon[ií]vel|inv[aá]lido/.test(text)
    ) {
      return { verdict: "ok", summary: "CEP inválido: mensagem de erro exibida", url: t.pdpUrl };
    }
    return {
      verdict: "inconclusive",
      summary: "CEP inválido: sem feedback detectável",
      url: t.pdpUrl,
    };
  },
};

const PROBES: Probe[] = [
  learnSearch,
  searchProbe("search-xss", "Busca com HTML/script", XSS_PAYLOAD, { extra: xssExtra }),
  searchProbe("search-long", "Busca com 500 caracteres", "a".repeat(500), {}),
  searchProbe("search-unicode", "Busca com unicode/emoji", "açaí 🍇 日本語 ß", {}),
  searchProbe("search-whitespace", "Busca só com espaços", "     ", {}),
  seedCart,
  probeUrl("plp-page-overflow", "PLP ?page=9999", (t) => withQuery(t.plpUrl, { page: "9999" }), {
    blankIsBug: true,
    expect: "Página vazia amigável ou redirect para a última página",
  }),
  probeUrl("plp-page-negative", "PLP ?page=-1", (t) => withQuery(t.plpUrl, { page: "-1" })),
  probeUrl("plp-page-nan", "PLP ?page=abc", (t) => withQuery(t.plpUrl, { page: "abc" })),
  probeUrl("pdp-sku-invalid", "PDP ?skuId=abc", (t) => withQuery(t.pdpUrl, { skuId: "abc" }), {
    blankIsBug: true,
  }),
  probeUrl("pdp-nonexistent", "PDP inexistente", (_t, base) =>
    new URL("/produto-que-nao-existe-parity-sweep/p", base).toString(),
  ),
  probeUrl("path-null-byte", "Path com %00", (_t, base) => `${base.replace(/\/$/, "")}/%00`),
  probeUrl(
    "checkout-direct",
    "/checkout aberto direto pela URL",
    (_t, base) => new URL("/checkout", base).toString(),
    { expect: "Checkout (vazio ou não) ou redirect para a home — nunca 5xx" },
  ),
  cartQtyProbe("cart-qty-zero", "0", "Quantidade 0 no carrinho"),
  cartQtyProbe("cart-qty-negative", "-1", "Quantidade -1 no carrinho"),
  cartQtyProbe("cart-qty-huge", "9999", "Quantidade 9999 no carrinho"),
  doubleAdd,
  historyNav,
  newsletterInvalid,
  cepInvalid,
];

/**
 * Probes that need a catalogue, a cart or a checkout to mean anything. On a content site they can
 * only come back "not applicable", and a sweep turned those into cards (a third of one sweep's).
 * Search, newsletter and the malformed-path probe stay: they apply to any site. Exported so the
 * sweep can list what it left out instead of letting a probe that never ran read as a pass.
 */
export const STORE_PROBES: ReadonlySet<string> = new Set([
  "seed-cart",
  "plp-page-overflow",
  "plp-page-negative",
  "plp-page-nan",
  "pdp-sku-invalid",
  "pdp-nonexistent",
  "checkout-direct",
  "cart-qty-zero",
  "cart-qty-negative",
  "cart-qty-huge",
  "double-click-add-to-cart",
  "cart-survives-back-forward",
  "cep-invalid",
]);

/** Probe names, for the test that keeps `STORE_PROBES` in step with `PROBES` (a rename must not silently unfilter). */
export const probeNames = (): string[] => PROBES.map((p) => p.name);

export async function flowAdversarial(ctx: FlowContext): Promise<FlowResult> {
  const pages: PageCapture[] = [];
  const steps: StepCapture[] = [];
  const probes = ctx.rc.profile === "content" ? PROBES.filter((p) => !STORE_PROBES.has(p.name)) : PROBES;
  const total = probes.length + 1;
  const page = await ctx.ctx.newPage();
  const errors = attachPageErrorCollector(page);
  const targets: SweepTargets = {
    plpUrl: null,
    pdpUrl: null,
    searchUrlTemplate: null,
    cartSeeded: false,
  };
  try {
    // One real capture so the flow contributes a page to the audit checks and a baseline shot.
    ctx.onStep?.({ phase: "start", name: "visit-home", index: 1, total });
    const home = await capturePage(page, {
      url: ctx.baseUrl,
      side: ctx.side,
      viewport: ctx.viewport,
      screenshotPath: screenshotPath(ctx, "sweep-adversarial-home"),
    });
    pages.push(home);
    steps.push({
      step: 1,
      name: "visit-home",
      side: ctx.side,
      viewport: ctx.viewport,
      status: home.status < 400 ? "ok" : "failed",
      durationMs: home.durationMs,
      url: home.finalUrl,
      screenshotPath: home.screenshotPath,
      actionDescription: `Home HTTP ${home.status}`,
    });
    ctx.onStep?.({
      phase: "end",
      name: "visit-home",
      index: 1,
      total,
      status: home.status < 400 ? "ok" : "failed",
      durationMs: home.durationMs,
    });
    if (home.status >= 400) return { pages, steps };
    // What the store throws on a plain home load is noise for every probe below.
    errors.markBaseline();

    // Discover a PLP/PDP up front; the cart seed may refine them.
    const plp = ctx.rc.plpUrlHint
      ? { url: new URL(ctx.rc.plpUrlHint, ctx.baseUrl).toString() }
      : await findCategoryUrl(page, ctx).catch(() => null);
    targets.plpUrl = plp?.url ?? null;
    if (targets.plpUrl) {
      await safeGoto(page, targets.plpUrl);
      targets.pdpUrl = (await findProductUrl(page, ctx).catch(() => null))?.url ?? null;
    }

    for (const [i, probe] of probes.entries()) {
      const index = i + 2;
      ctx.onStep?.({ phase: "start", name: probe.name, index, total });
      const startedAt = Date.now();
      let outcome: ProbeOutcome;
      try {
        // Every probe is capped: a wedged page must cost one probe, not the flow.
        // ponytail: the capped promise keeps running on the shared page; a probe that times out
        // can disturb the next one. Give each probe its own page if that shows up in practice.
        const capMs = probe.capMs ?? 45_000;
        outcome = await withCap(probe.run(page, ctx, targets, errors), capMs, {
          verdict: "inconclusive",
          summary: `${probe.name}: excedeu ${Math.round(capMs / 1000)}s`,
        } as ProbeOutcome);
      } catch (err) {
        outcome = {
          verdict: "inconclusive",
          summary: `${probe.name}: ${(err as Error).message.slice(0, 160)}`,
        };
      }
      steps.push(
        await probeStep({ ctx, page, index, total, name: probe.name, outcome, startedAt, errors }),
      );
    }
  } finally {
    await page.close().catch(() => undefined);
  }
  return { pages, steps };
}
