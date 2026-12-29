import { join } from "node:path";
import type { Page } from "playwright";
import { productPathShape } from "../checks/lib/product-evidence.ts";
import type { Issue } from "../types/schema.ts";
import { launchBrowser, newContext } from "./browser.ts";
import { isErrorPageText } from "./flows/sweep-probe.ts";
import { MENU_JUNK, openMenu } from "./menu-links.ts";

/**
 * Every link in the store's menu, desktop and mobile, opened and judged.
 *
 * `nav-links-health` only probes header links when it has a prod to compare against, and reads
 * the home's SSR HTML — so a sweep never opened a single menu item, never saw the mobile drawer,
 * and could not tell "Vestidos" opening an empty or wrong page from a working one. A shopper
 * finds that in one tap; this is the tap, for every item.
 *
 * Links are collected after hydration (mega menus often render their items client-side) and,
 * on mobile, after opening the drawer — the mobile menu is a different component and drifts
 * from the desktop one. Each link is opened in a real page, not fetched: a CSR category that
 * answers 200 with "0 results" is exactly the defect a status code hides.
 *
 * This is a tool, not the judge. It files only what is a fact — a 404, an error screen, a
 * redirect to the home, a listing with no product — and records the rest (screenshot, heading,
 * product cards with prices) for the `sweeper` agent, which decides whether "Ofertas" shows
 * discounts or "Vestidos" shows dresses. Word overlap was tried for that and cannot tell a
 * synonym from a wrong page.
 */

export interface MenuLink {
  href: string;
  text: string;
  menu: "desktop" | "mobile";
}

export interface MenuLinkVisit {
  link: MenuLink;
  status: number;
  finalPath: string;
  title: string;
  heading: string;
  breadcrumb: string;
  products: number;
  errorPage: boolean;
  /** The content (header/nav/footer stripped) opens with "not found"-style text: a soft 404. */
  softNotFound: boolean;
  listingUi: boolean;
  textLength: number;
  /** Text of the first product cards (name, prices) as rendered — evidence for the agent. */
  cards: string[];
  /** Viewport screenshot of the opened page, when a directory was given. */
  screenshot?: string;
}

// ~10s per link on a slow store; 40 covers a full mega menu's top two levels.
const MAX_LINKS = 40;

async function collectLinks(page: Page, origin: string, scope: string): Promise<MenuLink[]> {
  const raw = await page
    .evaluate((sel) => {
      const visible = (el: Element) => {
        const r = el.getBoundingClientRect();
        const s = getComputedStyle(el);
        return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none";
      };
      return Array.from(document.querySelectorAll<HTMLAnchorElement>(sel))
        .filter((a) => a.getAttribute("href") && (sel.includes("header") || visible(a)))
        .map((a) => ({
          href: a.href,
          text: (a.innerText || a.getAttribute("aria-label") || a.title || "").trim(),
        }));
    }, scope)
    .catch(() => [] as { href: string; text: string }[]);
  return raw
    .filter((l) => {
      try {
        const u = new URL(l.href);
        return u.origin === origin && !/^(mailto|tel|javascript):/i.test(l.href);
      } catch {
        return false;
      }
    })
    .map((l) => ({ href: l.href.split("#")[0]!, text: l.text.replace(/\s+/g, " ").slice(0, 80) }))
    .filter((l) => new URL(l.href).pathname !== "/") as MenuLink[];
}

/**
 * The links of a menu destination that are products. A path whose shape is only ambiguous
 * (`/produtos/camisas`) is not one when the menu itself links to it: that is a category, and
 * counting it hid an empty listing behind the store's own menu. Pure, exported for the test.
 */
export function productPathsOnPage(paths: string[], menuPaths: Set<string>): Set<string> {
  return new Set(
    paths.filter((p) => {
      const shape = productPathShape(p);
      return shape === "product" || (shape !== null && !menuPaths.has(p.replace(/\/+$/, "")));
    }),
  );
}

async function visit(
  page: Page,
  link: MenuLink,
  menuPaths: Set<string>,
  shotPath?: string,
): Promise<MenuLinkVisit> {
  const res = await page
    .goto(link.href, { waitUntil: "domcontentloaded", timeout: 30_000 })
    .catch(() => null);
  await page.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => undefined);
  // Listings are often CSR or lazy sections; give them a beat and one scroll to render.
  await page.waitForTimeout(1_000);
  await page.mouse.wheel(0, 1200).catch(() => undefined);
  await page.waitForTimeout(800);
  const info = await page
    .evaluate(() => {
      const text = (document.body?.innerText ?? "").replace(/\s+/g, " ");
      const crumbs = Array.from(
        document.querySelectorAll(
          "nav[aria-label*='breadcrumb' i] a, nav[aria-label*='breadcrumb' i] span, [class*='breadcrumb' i] a, [class*='breadcrumb' i] span",
        ),
      )
        .map((e) => (e as HTMLElement).innerText.trim())
        .filter(Boolean);
      return {
        title: document.title,
        heading: (document.querySelector("h1") as HTMLElement | null)?.innerText.trim() ?? "",
        breadcrumb: crumbs[crumbs.length - 1] ?? "",
        hrefs: Array.from(
          document.querySelectorAll<HTMLAnchorElement>("main a[href], body a[href]"),
        ).map((a) => a.pathname),
        listingUi:
          /\b(filtr|ordenar|sort by|order by|resultados|results|produtos encontrados)/i.test(text),
        head: text.slice(0, 4000).toLowerCase(),
        // Chrome stripped: the store's header usually sits inside <main>, so "Not Found!" is
        // never at the top of the body text. textContent, because a detached clone has no layout.
        content: (() => {
          const c = document.body.cloneNode(true) as HTMLElement;
          for (const el of c.querySelectorAll(
            "header, nav, footer, aside, dialog, [role='dialog'], script, style, noscript",
          ))
            el.remove();
          return (c.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 300);
        })(),
        textLength: text.length,
        // Every link's card; which ones are products is decided outside the page, by the same rule
        // that counts them.
        cards: Array.from(document.querySelectorAll<HTMLAnchorElement>("a[href]")).map((a) => {
          const card = a.closest("article, li, [class*='card' i], [class*='product' i]") ?? a;
          return {
            path: a.pathname,
            text: (card as HTMLElement).innerText.replace(/\s+/g, " ").trim().slice(0, 160),
          };
        }),
      };
    })
    .catch(() => null);
  let screenshot: string | undefined;
  if (shotPath) {
    await page.mouse.wheel(0, -1200).catch(() => undefined);
    screenshot = await page
      .screenshot({ path: shotPath, type: "jpeg", quality: 60 })
      .then(() => shotPath)
      .catch(() => undefined);
  }
  const pdps = productPathsOnPage(info?.hrefs ?? [], menuPaths);
  const cards = (info?.cards ?? []).filter((c) => c.text && pdps.has(c.path)).map((c) => c.text);
  return {
    link,
    status: res?.status() ?? 0,
    finalPath: (() => {
      try {
        return new URL(page.url()).pathname;
      } catch {
        return "";
      }
    })(),
    title: info?.title ?? "",
    heading: info?.heading ?? "",
    breadcrumb: info?.breadcrumb ?? "",
    products: pdps.size,
    errorPage: info ? isErrorPageText(info.head) : false,
    softNotFound: info ? isNotFoundText(info.content) : false,
    listingUi: info?.listingUi ?? false,
    textLength: info?.textLength ?? 0,
    cards: [...new Set(cards)].slice(0, 8),
    ...(screenshot ? { screenshot } : {}),
  };
}

/**
 * "Not Found!" answered with HTTP 200 — the store's 404 component rendered on a live route. The
 * status check passes it, and so did isErrorPageText (that one is for 5xx screens). Found by the
 * sweeper on storefront-tanstack: four menu items opened this page. Pure, exported for the test.
 */
export function isNotFoundText(content: string): boolean {
  return /\b(page not found|not found|p[aá]gina n[aã]o encontrada|n[aã]o encontramos (a|essa|esta) p[aá]gina|erro 404|error 404|404)\b/i.test(
    content.slice(0, 200),
  );
}

/** Open the menu on desktop and mobile, collect its links, open each one. */
import { type RoutesScope, filterInScope } from "../scope/routes.ts";

export async function probeMenuLinks(
  url: string,
  opts: { screenshotsDir?: string; routes?: RoutesScope | null } = {},
): Promise<MenuLinkVisit[]> {
  const origin = new URL(url).origin;
  const browser = await launchBrowser({ headless: true });
  const links = new Map<string, MenuLink>();
  try {
    for (const menu of ["desktop", "mobile"] as const) {
      const ctx = await newContext(browser, { viewport: menu });
      const page = await ctx.newPage();
      try {
        await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 }).catch(() => null);
        await page.waitForLoadState("networkidle", { timeout: 8_000 }).catch(() => undefined);
        await page.waitForTimeout(1_500);
        let found = await collectLinks(page, origin, "header a[href], nav a[href]");
        if (menu === "mobile" && (await openMenu(page))) {
          // The drawer usually lives outside <header>: take every link that became visible.
          found = [
            ...found,
            ...(await collectLinks(
              page,
              origin,
              "[role='dialog'] a[href], .drawer-side a[href], aside a[href], nav a[href]",
            )),
          ];
        }
        // The menu lists the whole storefront; only the allow-list's links are ever navigated.
        for (const l of filterInScope(found, opts.routes, (x) => x.href).kept) {
          const key = l.href.replace(/\/+$/, "");
          if (!links.has(key)) links.set(key, { ...l, menu });
        }
      } finally {
        await ctx.close().catch(() => undefined);
      }
    }
    const ctx = await newContext(browser, { viewport: "desktop" });
    const page = await ctx.newPage();
    const menuPaths = new Set(
      [...links.values()].map((l) => new URL(l.href).pathname.replace(/\/+$/, "")),
    );
    const out: MenuLinkVisit[] = [];
    try {
      for (const link of [...links.values()].slice(0, MAX_LINKS)) {
        const slug = new URL(link.href).pathname.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "");
        const shot = opts.screenshotsDir
          ? join(opts.screenshotsDir, `menu-${slug || "root"}.jpg`)
          : undefined;
        out.push(await visit(page, link, menuPaths, shot));
      }
    } finally {
      await ctx.close().catch(() => undefined);
    }
    return out;
  } finally {
    await browser.close().catch(() => undefined);
  }
}

/**
 * Visits → the issues that are facts. Whether a working page is the RIGHT page for its label is
 * the sweeper's call (see menu-links.json). Pure, exported for the test.
 */
export function menuLinkIssues(
  visits: MenuLinkVisit[],
  // A page with filters and no product links is an empty category only on a store; on a content
  // site it is a list of specialties or posts. Broken links and soft 404s hold on any site.
  opts: { store?: boolean } = {},
): Issue[] {
  const store = opts.store ?? true;
  // Not one product link in the whole menu says as much about our URL rule as about the store: its
  // products may have a shape we do not know, and then every category would be filed as empty.
  const productsSeen = visits.some((v) => v.products > 0);
  const issues: Issue[] = [];
  for (const v of visits) {
    const path = new URL(v.link.href).pathname;
    const label = v.link.text || path;
    const base = {
      category: "functional" as const,
      check: "menu-links",
      page: path,
      reproduction: `1. Abrir a home (${v.link.menu === "mobile" ? "mobile, abrir o menu" : "desktop"}).\n2. Clicar em "${label}" no menu.\n3. Observar a página que abre.`,
    };
    const tag = `[${v.link.menu}]`;
    if (v.status === 0) {
      issues.push({
        ...base,
        id: `sweep:menu:${path}:unreachable`,
        severity: "medium",
        summary: `${tag} Link do menu "${label}" não carregou (sem resposta em 30s)`,
        inconclusive: true,
      });
      continue;
    }
    if (v.status >= 400 || v.errorPage) {
      issues.push({
        ...base,
        id: `sweep:menu:${path}:broken`,
        severity: "high",
        summary: `${tag} Link do menu "${label}" abre ${v.status >= 400 ? `HTTP ${v.status}` : "tela de erro"} (${path})`,
        details: `Esperado: a página de "${label}". Observado: ${v.status >= 400 ? `HTTP ${v.status}` : "texto de erro na página"}.`,
      });
      continue;
    }
    if (v.softNotFound && v.products === 0) {
      issues.push({
        ...base,
        id: `sweep:menu:${path}:soft-404`,
        severity: "high",
        summary: `${tag} Link do menu "${label}" abre a página "não encontrada" (HTTP 200) — ${path}`,
        details: `Esperado: a página de "${label}". Observado: o conteúdo da página é a mensagem de página não encontrada, servida com HTTP 200 (soft 404). A rota não existe no CMS/roteador ou a página foi removida, e o link do menu ficou.`,
      });
      continue;
    }
    if (v.finalPath === "/" && path !== "/") {
      issues.push({
        ...base,
        id: `sweep:menu:${path}:to-home`,
        severity: "medium",
        summary: `${tag} Link do menu "${label}" redireciona para a home (${path} → /)`,
        details: `Esperado: a página de "${label}". Observado: redirect para a home — a página de destino não existe mais ou o link está errado.`,
      });
      continue;
    }
    const institutional = MENU_JUNK.test(`${label} ${path}`);
    if (institutional) continue;
    if (store && v.listingUi && v.products === 0 && !productsSeen) {
      issues.push({
        ...base,
        id: `sweep:menu:${path}:empty`,
        severity: "low",
        inconclusive: true,
        summary: `${tag} Categoria do menu "${label}": nenhum link de produto reconhecido (${path}), nem em outro item do menu — não dá para dizer se está vazia`,
        details:
          "Nenhuma página do menu teve link com formato de URL de produto conhecido. Ou a loja usa outro formato, ou nenhuma listagem carrega produtos: confira uma categoria no navegador.",
      });
      continue;
    }
    if (store && v.listingUi && v.products === 0) {
      issues.push({
        ...base,
        id: `sweep:menu:${path}:empty`,
        severity: "high",
        summary: `${tag} Categoria do menu "${label}" abre sem nenhum produto (${path})`,
        details: `Esperado: produtos de "${label}". Observado: a página tem filtros/ordenação mas nenhum link de produto, mesmo após rolar. Causas comuns: coleção vazia no catálogo, query/coleção errada no CMS, ou o loader da listagem falhando.`,
      });
    }
  }
  return issues;
}
