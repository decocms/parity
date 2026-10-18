import type { Page } from "playwright";
import type { Issue } from "../types/schema.ts";
import { launchBrowser, newContext } from "./browser.ts";
import { isErrorPageText } from "./flows/sweep-probe.ts";
import { MENU_JUNK, openMenu } from "./menu-links.ts";
import { classifyPath } from "./sitemap-discover.ts";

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
  listingUi: boolean;
  textLength: number;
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

async function visit(page: Page, link: MenuLink): Promise<MenuLinkVisit> {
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
        textLength: text.length,
      };
    })
    .catch(() => null);
  const pdps = new Set((info?.hrefs ?? []).filter((p) => classifyPath(p) === "pdp"));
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
    listingUi: info?.listingUi ?? false,
    textLength: info?.textLength ?? 0,
  };
}

/** Open the menu on desktop and mobile, collect its links, open each one. */
export async function probeMenuLinks(url: string): Promise<MenuLinkVisit[]> {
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
        for (const l of found) {
          const key = l.href.replace(/\/+$/, "");
          if (!links.has(key)) links.set(key, { ...l, menu });
        }
      } finally {
        await ctx.close().catch(() => undefined);
      }
    }
    const ctx = await newContext(browser, { viewport: "desktop" });
    const page = await ctx.newPage();
    const out: MenuLinkVisit[] = [];
    try {
      for (const link of [...links.values()].slice(0, MAX_LINKS)) out.push(await visit(page, link));
    } finally {
      await ctx.close().catch(() => undefined);
    }
    return out;
  } finally {
    await browser.close().catch(() => undefined);
  }
}

const STOP = new Set(
  "de da do das dos e a o as os em para com the and of for in na no nas nos por ver todos todas tudo all shop loja comprar".split(
    " ",
  ),
);

/** Lowercase, accent-free, singular-ish word set. */
function words(s: string): Set<string> {
  return new Set(
    s
      .normalize("NFD")
      .replace(/\p{Diacritic}/gu, "")
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length > 2 && !STOP.has(w))
      .map((w) => w.replace(/(es|s)$/, "")),
  );
}

/** Does the page say it is what the link promised? Any shared word in heading/title/breadcrumb/path. */
export function labelMatches(
  v: Pick<MenuLinkVisit, "link" | "heading" | "title" | "breadcrumb" | "finalPath">,
): boolean {
  const want = words(v.link.text);
  if (want.size === 0) return true; // an icon link promises nothing checkable
  const got = words(`${v.heading} ${v.title} ${v.breadcrumb} ${v.finalPath.replace(/[-/]/g, " ")}`);
  for (const w of want) if (got.has(w)) return true;
  return false;
}

/** Visits → report issues. Pure, exported for the test. */
export function menuLinkIssues(visits: MenuLinkVisit[]): Issue[] {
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
    if (v.listingUi && v.products === 0) {
      issues.push({
        ...base,
        id: `sweep:menu:${path}:empty`,
        severity: "high",
        summary: `${tag} Categoria do menu "${label}" abre sem nenhum produto (${path})`,
        details: `Esperado: produtos de "${label}". Observado: a página tem filtros/ordenação mas nenhum link de produto, mesmo após rolar. Causas comuns: coleção vazia no catálogo, query/coleção errada no CMS, ou o loader da listagem falhando.`,
      });
      continue;
    }
    if (!labelMatches(v)) {
      issues.push({
        ...base,
        id: `sweep:menu:${path}:mismatch`,
        severity: "medium",
        summary: `${tag} Link do menu "${label}" abre uma página que não fala de "${label}" (h1: "${v.heading || v.title}")`,
        details: `Esperado: página de "${label}". Observado: h1 "${v.heading}", título "${v.title}", breadcrumb "${v.breadcrumb}", caminho ${v.finalPath} — nenhuma palavra em comum com o rótulo. Pode ser link trocado no menu ou sinônimo (ex.: "Ofertas" → "Promoções"); confirmar antes de corrigir.`,
      });
    }
  }
  return issues;
}
