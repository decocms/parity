import type * as cheerio from "cheerio";
import { normalizeHref } from "./inventory.ts";
import { loadHtml } from "./load-html.ts";

/**
 * `parity inventory`: what a listing (PLP) or product (PDP) page is made of, read from its HTML,
 * and the STRUCTURAL diff between two sides. Pure: no browser, so a recording and a live capture go
 * through one implementation, and the false-positive fixtures are plain strings.
 *
 * The bug class this exists for (#483): a throwaway script counted `article` or `[class*=product-card]`,
 * the candidate's card was a `div.card`, and a page that rendered fine scored 7. So nothing here
 * keys on a class name for the thing being COUNTED. A product card is found by what it is: a
 * repeated block that holds an image, a link to ONE product and some text. Class and data hints are
 * used only for the secondary questions (is there a badge, which facet group), where being wrong
 * costs a finding's wording, not the count.
 *
 * What the diff does NOT judge: prices, product identity, option counts, sort order. Two catalogs
 * legitimately differ in all four. It judges presence: a feature most prod cards have that cand's
 * cards lack, a facet group prod has and cand does not, a sort option, a pager, an above-grid
 * banner, a buy button. Order and product identity are opt-in (`ordered`).
 */

type Q = ReturnType<cheerio.CheerioAPI>;

const PRICE = /(?:R\$|US\$|\$|€|£)\s*\d|\d[\d.,]*\s*(?:reais|BRL)\b/i;
const INSTALLMENT = /\b\d{1,2}\s*x\b|\bem até\b|parcel|installment|sem juros|interest[- ]free/i;
const BADGE_TEXT =
  /(?:^|\s)-?\d{1,2}\s*%\s*(?:off|de desconto)?|\boff\b|\bnovo\b|\bnew\b|lançamento|\bsale\b|promo|frete gr[aá]tis|\bbest\b|mais vendido/i;
const BADGE_HINT =
  '[class*="badge" i],[class*="flag" i],[class*="selo" i],[data-badge],[class*="tag-" i]';
const MORE_TEXT = /carregar mais|ver mais|mostrar mais|load more|show more|ver todos os produtos/i;
const BUY_TEXT =
  /comprar|adicionar (?:ao|à|a) (?:carrinho|sacola)|add to (?:cart|bag|basket)|\bbuy\b|^compre/i;
const SHIPPING_TEXT =
  /calcul\w* (?:o )?frete|simular|consultar (?:o )?cep|shipping|delivery|\bcep\b/i;
const OUTSIDE = "header,nav,footer,aside,[role=navigation],[role=banner],[role=contentinfo]";

const clean = (s: string): string => s.replace(/\s+/g, " ").trim();
/** Text with a space between adjacent elements: `.text()` glues `199,00` to `6x de` and breaks `\\b`. */
const spaced = (q: Q): string =>
  clean(
    q
      .find("*")
      .addBack()
      .contents()
      .toArray()
      .filter((n) => n.type === "text")
      .map((n) => (n as unknown as { data: string }).data)
      .join(" "),
  );
const norm = (s: string): string => clean(s).toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");

export interface CardRead {
  /** What identifies it: a product id / sku attribute, else the normalised href path. */
  key: string;
  href: string;
  price: boolean;
  installment: boolean;
  badge: boolean;
  swatches: boolean;
  image: boolean;
}

export interface FacetGroup {
  name: string;
  options: number;
}

export interface PlpInventory {
  kind: "plp";
  cards: CardRead[];
  /** Repeated image+link groups that are not the grid (shelves, carousels, banners). */
  otherGroups: number;
  h1: boolean;
  breadcrumb: boolean;
  /** Images before the first card, outside header/nav/footer: the campaign banner. */
  aboveGridImages: number;
  seoText: boolean;
  facets: FacetGroup[];
  sort: string[];
  /** `pager` (page links), `load-more` (a button) or `none-detected` (infinite scroll looks the same). */
  pagination: { mode: "pager" | "load-more" | "none-detected"; pageLinks: number };
}

export interface PdpInventory {
  kind: "pdp";
  h1: boolean;
  gallery: number;
  price: boolean;
  installment: boolean;
  variants: FacetGroup[];
  buy: string[];
  shipping: boolean;
  rating: boolean;
}

export type PageInventory = PlpInventory | PdpInventory;

// ---- PLP ---------------------------------------------------------------------------------------

/**
 * `ownHosts` (prod + cand hosts) makes an absolute link to the same site share a key with the
 * relative one: prod renders `https://www.shop.com/p1/p`, a localhost cand renders `/p1/p`, and
 * without it the card keys, and the "links to ONE product" climb, disagree for the same product.
 */
function hrefKey(href: string | undefined, ownHosts: string[]): string | null {
  if (!href || /^(#|javascript:|mailto:|tel:)/i.test(href)) return null;
  const n = normalizeHref(href, ownHosts);
  if (!n) return null;
  return n.split("?")[0] || null;
}

/**
 * Cards: for every image link, climb while the parent still holds links to ONE product only; the
 * top of that climb is the card. The grid is the largest set of cards sharing a parent.
 */
function findCards(
  $: cheerio.CheerioAPI,
  ownHosts: string[],
): { grid: Q[]; other: number; firstIndex: number; indexOf: Map<unknown, number> } {
  const all = $("body *").toArray();
  const indexOf = new Map<unknown, number>(all.map((e, i) => [e, i]));
  const groups = new Map<unknown, Q[]>();
  const seen = new Set<unknown>();
  $("a[href]").each((_, a) => {
    const link = $(a);
    if (
      !link.find("img, picture, [style*=background]").length &&
      !link.closest("a").find("img").length
    )
      return;
    if (link.closest(OUTSIDE).length) return;
    const own = hrefKey(link.attr("href"), ownHosts);
    if (!own) return;
    let card: Q = link;
    for (let i = 0; i < 6; i++) {
      const up = card.parent();
      if (!up.length || up.is("body, main, html")) break;
      const hrefs = new Set(
        up
          .find("a[href]")
          .toArray()
          .map((x) => hrefKey($(x).attr("href"), ownHosts))
          .filter((h): h is string => !!h),
      );
      if (hrefs.size > 1) break;
      card = up;
    }
    const el = card.get(0);
    if (!el || seen.has(el)) return;
    seen.add(el);
    const t = spaced(card);
    const hasText = t.length >= 8 || PRICE.test(t);
    if (!hasText) return;
    const parent = card.parent().get(0);
    groups.set(parent, [...(groups.get(parent) ?? []), card]);
  });
  const sets = [...groups.values()]
    .filter((g) => g.length >= 2)
    .sort((a, b) => b.length - a.length);
  const grid = sets[0] ?? [];
  const first = grid[0]?.get(0);
  return {
    grid,
    other: Math.max(0, sets.length - 1),
    firstIndex: first ? (indexOf.get(first) ?? -1) : -1,
    indexOf,
  };
}

function readCard($: cheerio.CheerioAPI, card: Q, ownHosts: string[]): CardRead {
  const text = spaced(card);
  const id = card
    .find("[data-product-id],[data-sku],[data-productid],[data-id]")
    .addBack("[data-product-id],[data-sku],[data-productid],[data-id]")
    .first();
  const idValue =
    id.attr("data-product-id") ??
    id.attr("data-sku") ??
    id.attr("data-productid") ??
    id.attr("data-id");
  const href =
    hrefKey(card.find("a[href]").first().attr("href") ?? card.attr("href"), ownHosts) ?? "";
  // Leaf text that looks like a badge: a whole short element, not a sentence that mentions "new".
  const badgeText = card
    .find("*")
    .toArray()
    .some((e) => {
      const t = clean($(e).children().length === 0 ? $(e).text() : "");
      return t.length > 0 && t.length <= 24 && BADGE_TEXT.test(t) && !PRICE.test(t);
    });
  return {
    key: idValue ? `id:${idValue}` : href,
    href,
    price: PRICE.test(text),
    installment: INSTALLMENT.test(text),
    badge: card.find(BADGE_HINT).length > 0 || badgeText,
    swatches: card.find('[class*="swatch" i],[data-swatch],[class*="color-option" i]').length > 0,
    image: card.find("img, picture").length > 0,
  };
}

function groupName(g: Q): string {
  const head = g
    .find("summary, legend, h2, h3, h4, h5, [class*=title i], [class*=name i], button")
    .first();
  return norm(head.text() || g.attr("aria-label") || g.attr("data-testid") || "");
}

const OPTION =
  'input[type="checkbox"],input[type="radio"],[role="checkbox"],[role="option"],[role="radio"]';

function readFacets($: cheerio.CheerioAPI): FacetGroup[] {
  const box = $(
    '[data-testid*="facet" i],[class*="facet" i],[data-testid*="filter" i],[class*="filter" i],aside',
  )
    .toArray()
    .map((e) => $(e))
    // The outermost container with at least two options wins; nested matches are its groups.
    .find((c) => c.find(OPTION).length >= 2 && !c.find("header,footer,nav").length);
  if (!box) return [];
  const groups = box.find("details, fieldset, [class*='facet-group' i], [class*='filter-group' i]");
  const rows: FacetGroup[] = [];
  const parts = groups.length ? groups.toArray().map((g) => $(g)) : [box];
  for (const g of parts) {
    const options = g.find(OPTION).length || g.find("li").length;
    const name = groupName(g) || "(unnamed)";
    if (options > 0 && !rows.some((r) => r.name === name)) rows.push({ name, options });
  }
  return rows;
}

function readSort($: cheerio.CheerioAPI): string[] {
  const hint = /sort|order|ordena|classif/i;
  const sel = $("select")
    .toArray()
    .map((e) => $(e))
    .find((s) => {
      const meta = `${s.attr("name") ?? ""} ${s.attr("id") ?? ""} ${s.attr("class") ?? ""} ${s.attr("aria-label") ?? ""}`;
      return (
        hint.test(meta) ||
        /pre[cç]o|price|relev|menor|maior|mais vend/i.test(s.find("option").text())
      );
    });
  if (sel)
    return sel
      .find("option")
      .toArray()
      .map((o) => norm($(o).text()))
      .filter(Boolean);
  return $('[class*="sort" i] [role="option"],[class*="sort" i] li,[class*="sort" i] button')
    .toArray()
    .map((e) => norm($(e).text()))
    .filter(Boolean);
}

function readPlp($: cheerio.CheerioAPI, ownHosts: string[]): PlpInventory {
  const { grid, other, firstIndex, indexOf } = findCards($, ownHosts);
  const at = (e: unknown): number => indexOf.get(e) ?? -1;
  const above = $("body img, body picture")
    .toArray()
    .filter((e) => {
      const i = at(e);
      const img = $(e);
      return (
        firstIndex >= 0 &&
        i >= 0 &&
        i < firstIndex &&
        !img.closest(OUTSIDE).length &&
        !img.closest("a[href]").is("[href^='#']") &&
        // A logo or icon is not a banner.
        !/logo|icon|sprite/i.test(`${img.attr("src") ?? ""} ${img.attr("class") ?? ""}`)
      );
    }).length;
  const pageLinks = $(
    '[class*="pagination" i] a[href],nav[aria-label*="pag" i] a[href],a[rel="next"],a[href*="page="],a[href*="pagina="]',
  ).length;
  const loadMore = $("button, a")
    .toArray()
    .some((e) => MORE_TEXT.test(clean($(e).text())));
  const lastCard = grid[grid.length - 1]?.get(0);
  const lastIndex = lastCard ? at(lastCard) : -1;
  const seoText =
    $('[class*="seo" i]').filter((_, e) => clean($(e).text()).length > 150).length > 0 ||
    $("main p, body p")
      .toArray()
      .some(
        (e) => clean($(e).text()).length >= 300 && lastIndex >= 0 && at(e) > lastIndex,
      );
  return {
    kind: "plp",
    cards: grid.map((c) => readCard($, c, ownHosts)),
    otherGroups: other,
    h1: clean($("h1").first().text()).length > 0,
    breadcrumb:
      $('nav[aria-label*="bread" i],[class*="breadcrumb" i],[itemtype*="BreadcrumbList"]').length >
      0,
    aboveGridImages: above,
    seoText,
    facets: readFacets($),
    sort: readSort($),
    pagination: {
      mode: pageLinks > 0 ? "pager" : loadMore ? "load-more" : "none-detected",
      pageLinks,
    },
  };
}

// ---- PDP ---------------------------------------------------------------------------------------

/**
 * What a variant group IS, from its option labels, never from the class or `name` that platform
 * chose: VTEX IO says `skuSelectorItem`, a Deco site says `<select name="size">`, and both are
 * "size". Unrecognised groups are `other`, compared by how many there are.
 */
export type VariantRole = "size" | "color" | "voltage" | "other";
const SIZE_LABEL =
  /^(?:x{0,3}[sml]|x{1,3}l|pp|p|m|g|gg|xg|xgg|eg|u|un|unico|unica|tamanho unico|one size|\d{2}(?:[.,]5)?|\d{1,2}\s*(?:m|cm|anos?|meses))$/;
const COLOR_LABEL =
  /^(?:preto|branco|azul|vermelho|verde|amarelo|rosa|roxo|cinza|marrom|bege|laranja|nude|dourado|prata|marinho|off ?white|black|white|blue|red|green|yellow|pink|purple|gr[ae]y|brown|beige|orange|gold|silver|navy)\b/;
const VOLTAGE_LABEL = /\b(?:110|127|220)\s*v\b|bivolt/;

export function variantRole(labels: string[]): VariantRole {
  const ls = labels.map(norm).filter(Boolean);
  if (!ls.length) return "other";
  const most = (re: RegExp) => ls.filter((l) => re.test(l)).length * 2 >= ls.length;
  if (ls.some((l) => VOLTAGE_LABEL.test(l))) return "voltage";
  if (most(SIZE_LABEL)) return "size";
  if (most(COLOR_LABEL)) return "color";
  return "other";
}

/**
 * The buy box: climb from the h1 until an ancestor holds both a price and a CTA, so a deep VTEX IO
 * tree does not stop short of the button. Bounded by main/body; falling off the top means "the
 * whole main" (related shelves then repeat the price pattern, which only makes this side MORE
 * likely to have one: a miss is still a miss).
 */
function buyBoxScope($: cheerio.CheerioAPI, h1: Q): Q {
  let scope: Q = h1;
  while (scope.length && !scope.is("main, body, html")) {
    if (PRICE.test(spaced(scope)) && scope.find("button, [role=button], input[type=submit]").length)
      return scope;
    scope = scope.parent();
  }
  return $("main").length ? $("main").first() : $("body");
}

/** The product area (gallery + buy box, no related shelves): the nearest ancestor of the buy box that holds an image. */
function productArea($: cheerio.CheerioAPI, scope: Q): Q {
  let area: Q = scope;
  while (area.length && !area.is("main, body, html")) {
    if (area.find("img, picture").filter((_, e) => !$(e).closest(OUTSIDE).length).length)
      return area;
    area = area.parent();
  }
  return $("main").length ? $("main").first() : $("body");
}

function readPdp($: cheerio.CheerioAPI): PdpInventory {
  const h1 = $("h1").first();
  const scope = buyBoxScope($, h1);
  const area = productArea($, scope);
  const text = spaced(scope);
  const variants: FacetGroup[] = [];
  const seen = new Set<string>();
  const add = (labels: string[]) => {
    const ls = labels.map(norm).filter(Boolean);
    const role = variantRole(ls);
    // A swatch container wrapping radios is read twice (as a swatch group, as a radio group).
    const sig = `${role}|${[...ls].sort().join(",")}`;
    if (ls.length < 1 || seen.has(sig)) return;
    seen.add(sig);
    variants.push({ name: role, options: ls.length });
  };
  const labelOf = (e: Q): string =>
    clean(
      e.attr("aria-label") ||
        e.attr("title") ||
        e.attr("data-value") ||
        spaced(e) ||
        e.find("img").first().attr("alt") ||
        "",
    );
  scope.find("select").each((_, e) => {
    const s = $(e);
    const meta = `${s.attr("name") ?? ""} ${s.attr("id") ?? ""} ${s.attr("aria-label") ?? ""}`;
    if (/qty|quant|sort|order/i.test(meta)) return;
    add(
      s
        .find("option")
        .filter((_, o) => !!$(o).attr("value"))
        .toArray()
        .map((o) => clean($(o).text()) || ($(o).attr("value") ?? "")),
    );
  });
  const radios = new Map<string, string[]>();
  scope.find('input[type="radio"]').each((_, e) => {
    const r = $(e);
    const id = r.attr("id");
    const label =
      (id ? clean(scope.find(`label[for="${id}"]`).first().text()) : "") ||
      clean(r.closest("label").text()) ||
      r.attr("aria-label") ||
      r.attr("value") ||
      "";
    const n = r.attr("name") ?? "(unnamed)";
    radios.set(n, [...(radios.get(n) ?? []), label]);
  });
  for (const labels of radios.values()) add(labels);
  const GROUP =
    '[class*="swatch" i],[class*="sku-selector" i],[class*="skuselector" i],[class*="variant" i]';
  scope.find(GROUP).each((_, e) => {
    const g = $(e);
    if (g.parents(GROUP).length) return;
    const items = g.find("button, a, li, [role=radio]").toArray();
    if (items.length > 1) add(items.map((i) => labelOf($(i))));
  });
  const buy = scope
    .find("button, a[href], [role=button], input[type=submit]")
    .toArray()
    .map((e) => norm($(e).text() || $(e).attr("value") || $(e).attr("aria-label") || ""))
    .filter((t) => t.length > 0 && t.length <= 40 && BUY_TEXT.test(t));
  return {
    kind: "pdp",
    h1: clean(h1.text()).length > 0,
    gallery: area.find("img").filter((_, e) => !$(e).closest(OUTSIDE).length).length,
    price: PRICE.test(text),
    installment: INSTALLMENT.test(text),
    variants,
    buy: [...new Set(buy)],
    shipping:
      scope.find(
        'input[name*="cep" i],input[placeholder*="cep" i],[class*="shipping" i],[class*="frete" i]',
      ).length > 0 || SHIPPING_TEXT.test(text),
    rating:
      area.find(
        '[class*="rating" i],[class*="review" i],[itemprop="aggregateRating"],[class*="stars" i]',
      ).length > 0 ||
      scope.find('[class*="rating" i],[class*="review" i],[class*="stars" i]').length > 0,
  };
}

/**
 * `ownHosts`: the hosts of the two sides, so same-site absolute and relative links share a key.
 * Script/style/noscript/template are dropped first: their text is code, and a price or "cep" inside
 * an inline JSON blob is not on the page.
 */
export function readInventory(
  html: string,
  kind: "plp" | "pdp",
  ownHosts: string[] = [],
): PageInventory {
  const $ = loadHtml(html);
  $("script, style, noscript, template").remove();
  return kind === "plp" ? readPlp($, ownHosts) : readPdp($);
}

/** Fewer cards than this on a side is not a grid we can say anything about (a shelf, a stub). */
const MIN_CATALOG_CARDS = 4;
/** Share of the smaller grid's products that must appear on the other side to call it the same catalog. */
const MIN_CATALOG_OVERLAP = 0.1;

/**
 * Do these two listing pages show different products? Read from the cards' identity (product id /
 * sku, else the product path), which is exactly what the structural diff refuses to judge. A pixel
 * diff of two different catalogs is dominated by different images and text (#482), so the visual
 * module uses this to say "not comparable" instead of filing the noise as layout regressions.
 *
 * Conservative on purpose — a false "diverges" hides a real layout defect behind "inconclusive":
 *  - `null` when either side has fewer than MIN_CATALOG_CARDS cards: not a grid we can read, no claim;
 *  - needs under 10% of the smaller grid's products in common, so a site that merely re-slugged a
 *    few products, or two syncs a day apart, still compares.
 * A catalog whose product URLs were all rewritten reads as diverging; the note says why and points
 * at `parity inventory`, which keys on the same identity, so the reader can check.
 */
export function catalogsDiverge(
  prodHtml: string,
  candHtml: string,
  ownHosts: string[] = [],
): { prodCards: number; candCards: number; shared: number } | null {
  const cards = (html: string) => {
    const inv = readInventory(html, "plp", ownHosts);
    return inv.kind === "plp" ? inv.cards.map((c) => c.key) : [];
  };
  const prod = cards(prodHtml);
  const cand = cards(candHtml);
  if (prod.length < MIN_CATALOG_CARDS || cand.length < MIN_CATALOG_CARDS) return null;
  const candSet = new Set(cand);
  const shared = new Set(prod.filter((k) => candSet.has(k))).size;
  const smaller = Math.min(new Set(prod).size, candSet.size);
  if (shared / smaller >= MIN_CATALOG_OVERLAP) return null;
  return { prodCards: prod.length, candCards: cand.length, shared };
}

/**
 * The page answered but is not the page: a non-2xx, or a soft 404 (the not-found template served
 * with 200, or noindexed). Reading its anatomy would report "no cards" as a regression on a page
 * that was never a listing.
 */
const NOT_FOUND =
  /(?:^|\W)404(?:\W|$)|not found|page (?:does ?n.t|not) exist|n[aã]o (?:foi )?encontrad[oa]|p[aá]gina inexistente|nada encontrado/i;
export function unreadablePage(status: number, html: string): string | null {
  if (status < 200 || status >= 300) return `HTTP ${status}: not a page to inventory`;
  const $ = loadHtml(html);
  $("script, style, noscript, template").remove();
  const heads = `${$("title").first().text()} ${$("h1").first().text()}`;
  if (NOT_FOUND.test(clean(heads)))
    return `soft 404: title/h1 reads "${clean(heads).slice(0, 60)}"`;
  const noindex = /noindex/i.test($('meta[name="robots" i]').attr("content") ?? "");
  const body = clean($("body").text());
  if (noindex && body.length < 800 && NOT_FOUND.test(body))
    return "soft 404: noindex template saying not found";
  return null;
}

// ---- the empty read ----------------------------------------------------------------------------

/** A page with nothing to inventory is `inconclusive`, never clean: a selector miss and a broken page look the same. */
export function emptyReason(inv: PageInventory): string | null {
  if (inv.kind === "plp")
    return inv.cards.length === 0
      ? "no product card found (needs a repeated block with an image, a product link and text)"
      : null;
  return !inv.h1 && !inv.price && inv.buy.length === 0
    ? "no title, price or buy button found: not a product page, or it did not render"
    : null;
}

// ---- diff --------------------------------------------------------------------------------------

export interface Finding {
  code: string;
  severity: "high" | "medium" | "low";
  message: string;
  prod?: unknown;
  cand?: unknown;
}

const share = (cards: CardRead[], f: (c: CardRead) => boolean): number =>
  cards.length ? cards.filter(f).length / cards.length : 0;

/** What differs structurally. Order and product identity only with `ordered`. */
export function diffInventory(
  prod: PageInventory,
  cand: PageInventory,
  o: {
    ordered?: boolean;
    /** Each side's grid is the whole grid (scrolled to the end, or a pager page). */
    prodFull?: boolean;
    candFull?: boolean;
    candLocal?: boolean;
    /** Receives why something could not be judged; a finding is never made from it. */
    inconclusive?: string[];
  } = {},
): Finding[] {
  const out: Finding[] = [];
  // Present on prod, absent on cand is a regression; the reverse is not reported.
  const flag = (code: string, what: string, p: unknown, c: unknown) => {
    if (p && !c)
      out.push({
        code,
        severity: "high",
        message: `${what}: present on prod, absent on cand`,
        prod: p,
        cand: c,
      });
  };
  if (prod.kind === "plp" && cand.kind === "plp") {
    const count = cardCountDivergence({
      prod: prod.cards.length,
      cand: cand.cards.length,
      prodFull: !!o.prodFull,
      candFull: !!o.candFull,
      candLocal: !!o.candLocal,
    });
    if (count.verdict === "inconclusive") o.inconclusive?.push(`card-count: ${count.why}`);
    else if (count.verdict === "differs")
      out.push({
        code: "card-count",
        severity: cand.cards.length < prod.cards.length ? "high" : "medium",
        message: `product cards: prod ${prod.cards.length}, cand ${cand.cards.length} (${count.why})`,
        prod: prod.cards.length,
        cand: cand.cards.length,
      });
    for (const [name, f] of [
      ["price", (c: CardRead) => c.price],
      ["installment", (c: CardRead) => c.installment],
      ["badge", (c: CardRead) => c.badge],
      ["swatches", (c: CardRead) => c.swatches],
      ["image", (c: CardRead) => c.image],
    ] as const) {
      const p = share(prod.cards, f);
      const c = share(cand.cards, f);
      // A quarter of the cards is tolerance for a catalog that has a few sold-out or unpromoted items.
      if (Math.abs(p - c) > 0.25)
        out.push({
          code: `card-${name}`,
          severity: p > c ? "high" : "low",
          message: `card ${name}: on ${Math.round(p * 100)}% of prod cards, ${Math.round(c * 100)}% of cand cards`,
          prod: p,
          cand: c,
        });
    }
    if (o.ordered) {
      const pk = prod.cards.map((x) => x.key);
      const ck = cand.cards.map((x) => x.key);
      const i = pk.findIndex((k, n) => k !== ck[n]);
      if (i >= 0 || pk.length !== ck.length)
        out.push({
          code: "card-order",
          severity: "medium",
          message: `card order diverges at index ${i >= 0 ? i : Math.min(pk.length, ck.length)}`,
          prod: pk.slice(Math.max(i, 0), Math.max(i, 0) + 5),
          cand: ck.slice(Math.max(i, 0), Math.max(i, 0) + 5),
        });
    }
    flag("h1", "page title (h1)", prod.h1, cand.h1);
    flag("breadcrumb", "breadcrumb", prod.breadcrumb, cand.breadcrumb);
    flag("banner", "above-grid banner", prod.aboveGridImages > 0, cand.aboveGridImages > 0);
    flag("seo-text", "SEO text block", prod.seoText, cand.seoText);
    const pf = new Map(prod.facets.map((f) => [f.name, f.options]));
    const cf = new Map(cand.facets.map((f) => [f.name, f.options]));
    for (const [n] of pf)
      if (!cf.has(n))
        out.push({
          code: "facet-missing",
          severity: "high",
          message: `facet group "${n}" missing on cand`,
          prod: pf.get(n),
        });
    for (const [n, c] of cf)
      if (!pf.has(n))
        out.push({
          code: "facet-extra",
          severity: "low",
          message: `facet group "${n}" only on cand`,
          cand: c,
        });
    const cs = new Set(cand.sort);
    const missing = prod.sort.filter((s) => !cs.has(s));
    if (missing.length)
      out.push({
        code: "sort-missing",
        severity: "high",
        message: `sort options missing on cand: ${missing.join(", ")}`,
        prod: prod.sort,
        cand: cand.sort,
      });
    if (prod.pagination.mode !== cand.pagination.mode)
      out.push({
        code: "pagination",
        severity: "medium",
        message: `pagination: prod ${prod.pagination.mode}, cand ${cand.pagination.mode}`,
        prod: prod.pagination,
        cand: cand.pagination,
      });
  } else if (prod.kind === "pdp" && cand.kind === "pdp") {
    flag("h1", "product title (h1)", prod.h1, cand.h1);
    flag("price", "price block", prod.price, cand.price);
    flag("installment", "installments", prod.installment, cand.installment);
    flag("shipping", "shipping simulation", prod.shipping, cand.shipping);
    flag("rating", "rating / reviews", prod.rating, cand.rating);
    flag("gallery", "gallery images", prod.gallery > 0, cand.gallery > 0);
    // By role and how many groups of it, never by the class or name a platform gave the group.
    const byRole = (inv: PdpInventory) => {
      const m = new Map<string, number>();
      for (const v of inv.variants) m.set(v.name, (m.get(v.name) ?? 0) + 1);
      return m;
    };
    const pr = byRole(prod);
    const cr = byRole(cand);
    for (const [role, n] of pr)
      if ((cr.get(role) ?? 0) < n)
        out.push({
          code: "variant-missing",
          severity: "high",
          message: `variant selector (${role}) missing on cand: prod ${n} group(s), cand ${cr.get(role) ?? 0}`,
          prod: n,
          cand: cr.get(role) ?? 0,
        });
    const cb = new Set(cand.buy);
    const miss = prod.buy.filter((b) => !cb.has(b));
    if (miss.length && cand.buy.length === 0)
      out.push({
        code: "buy-missing",
        severity: "high",
        message: `buy box CTA missing on cand: ${miss.join(", ")}`,
        prod: prod.buy,
        cand: cand.buy,
      });
  }
  return out;
}

/** Compact text for one side. */
export function describeInventory(inv: PageInventory): string {
  if (inv.kind === "pdp")
    return `h1:${+inv.h1} price:${+inv.price} installment:${+inv.installment} gallery:${inv.gallery} variants:[${inv.variants.map((v) => `${v.name}(${v.options})`).join(", ")}] buy:[${inv.buy.join("|")}] shipping:${+inv.shipping} rating:${+inv.rating}`;
  const n = inv.cards.length;
  const pct = (f: (c: CardRead) => boolean) => `${Math.round(share(inv.cards, f) * 100)}%`;
  return `cards:${n} (price ${pct((c) => c.price)}, installment ${pct((c) => c.installment)}, badge ${pct((c) => c.badge)}, swatches ${pct((c) => c.swatches)}) other-groups:${inv.otherGroups} h1:${+inv.h1} breadcrumb:${+inv.breadcrumb} banner-imgs:${inv.aboveGridImages} seo:${+inv.seoText} facets:[${inv.facets.map((f) => `${f.name}(${f.options})`).join(", ")}] sort:[${inv.sort.join("|")}] pagination:${inv.pagination.mode}`;
}

/**
 * A card-count gap is a regression only when both sides were read to the end of the grid. A dev
 * candidate on localhost renders its grid client-side, so a shallow scroll sees fewer cards than
 * prod's SSR; and a side that is only partway down (depth scroll, load-more, infinite scroll) holds
 * however many cards the scroll happened to trigger. Either way the gap measures the read, not the
 * page, so it is `inconclusive`, never a finding and never "same".
 *
 * Tolerance: the larger of 2 cards or 10%. Two catalogs synced at different moments differ by a few
 * sold-out or new products without anything being broken.
 */
export function cardCountDivergence(o: {
  prod: number;
  cand: number;
  prodFull: boolean;
  candFull: boolean;
  candLocal: boolean;
}): { verdict: "same" } | { verdict: "inconclusive" | "differs"; why: string } {
  if (o.prod === o.cand) return { verdict: "same" };
  if (o.candLocal && !o.candFull)
    return {
      verdict: "inconclusive",
      why: "localhost candidate renders the grid client-side and was not scrolled to the end (--scroll full)",
    };
  if (!o.prodFull || !o.candFull)
    return {
      verdict: "inconclusive",
      why: `${o.prodFull ? "cand" : "prod"} grid not read to the end (use --scroll full or a paginated page)`,
    };
  const tol = Math.max(2, Math.round(Math.max(o.prod, o.cand) * 0.1));
  return Math.abs(o.prod - o.cand) <= tol
    ? { verdict: "same" }
    : { verdict: "differs", why: `beyond a tolerance of ${tol}, both grids read in full` };
}
