import { type RoutesScope, inScope } from "../scope/routes.ts";
import { loadHtml } from "../diff/load-html.ts";
import { politeFetch } from "../engine/noise.ts";
import type { CheckResult, Issue, PageCapture } from "../types/schema.ts";
import type { CheckContext } from "./index.ts";
import { extractFooterLinks } from "./footer-links-health.ts";
import { unitCounts } from "./lib/counts.ts";
import { asDevServerInconclusive, isCandDevServer } from "./lib/dev-server.ts";
import { navLinks } from "./nav-links-health.ts";
import { captureKey, urlPageKey } from "./lib/pairing.ts";
import { probeTimeoutMs } from "./lib/probe-timeout.ts";
import { TOLERANCES } from "./tolerances.ts";

const T = TOLERANCES.linkTarget;

/** Targets that are files, not pages: nothing to count on them. */
const NON_PAGE = /\.(pdf|jpe?g|png|gif|webp|svg|zip|xml|json|txt|mp4|csv)$/i;
/** Never a list of items, however many repeated nodes they hold (dropdown options, line breaks). */
const NOT_ITEMS = new Set(["option", "br", "span", "td", "th", "p", "img", "source", "path", "i", "b", "em", "strong"]);

export interface TargetMeasure {
  /** Characters of visible text in the main content (header, footer, nav, scripts removed). */
  textChars: number;
  /** Size of the largest run of same-shaped siblings: the cards / rows / stores of a listing. */
  items: number;
}

/**
 * What a page holds, as two numbers. The status code says a page answered; these say it answered
 * WITH its content. Exported for the tests.
 */
export function measureTarget(html: string): TargetMeasure {
  const $ = loadHtml(html);
  // `svg`: the shapes of a drawing are same-shaped siblings too. An inlined icon sprite (89 `<g>`) read
  // as 89 cards, and a candidate that ships its icons another way as a listing that lost them.
  $("script,style,noscript,template,svg,header,footer,nav,[role=navigation],[role=banner],[role=contentinfo]").remove();
  const main = $("main,[role=main]").first();
  const scope = main.length ? main : $("body");
  const textChars = scope.text().replace(/\s+/g, " ").trim().length;
  let items = 0;
  scope.find("*").each((_, el) => {
    const groups = new Map<string, number>();
    for (const child of $(el).children().toArray()) {
      const tag = child.type === "tag" ? child.name : "";
      if (!tag || NOT_ITEMS.has(tag)) continue;
      const sig = `${tag}.${($(child).attr("class") ?? "").split(/\s+/).filter(Boolean).sort().join(".")}`;
      groups.set(sig, (groups.get(sig) ?? 0) + 1);
    }
    for (const n of groups.values()) if (n > items) items = n;
  });
  return { textChars, items };
}

interface Target {
  path: string;
  source: "footer" | "nav";
}

/** Internal footer/nav targets of the prod home, bounded, footer first. */
export function collectTargets(home: PageCapture, max: number, scope?: RoutesScope | null): Target[] {
  const out = new Map<string, Target>();
  const host = new URL(home.finalUrl || home.url).host;
  const add = (href: string, source: Target["source"]) => {
    let u: URL;
    try {
      u = new URL(href, home.finalUrl || home.url);
    } catch {
      return;
    }
    if (u.host !== host || !/^https?:$/.test(u.protocol)) return;
    const path = u.pathname + u.search;
    if (u.pathname === "/" || NON_PAGE.test(u.pathname) || out.has(path)) return;
    // Before the `max` cut: a storefront link must not use up a slot the allow-list could have had.
    if (scope && !inScope(u.pathname, scope)) return;
    out.set(path, { path, source });
  };
  for (const href of extractFooterLinks(home, { followExternal: false, maxLinks: 200 })) add(href, "footer");
  for (const l of navLinks(home)) {
    if (l.href.startsWith("#") || /^(mailto|tel|javascript):/.test(l.href)) continue;
    add(l.href, "nav");
  }
  return [...out.values()].slice(0, max);
}

type Fetched = { ok: true; html: string } | { ok: false; why: string };

async function fetchPage(url: string): Promise<Fetched> {
  try {
    const res = await politeFetch(
      url,
      { redirect: "follow", headers: { accept: "text/html" } },
      { timeoutMs: probeTimeoutMs(url, 15_000) },
    );
    if (res.status >= 400) return { ok: false, why: `HTTP ${res.status}` };
    return { ok: true, html: await res.text() };
  } catch (err) {
    return { ok: false, why: (err as Error).message.slice(0, 80) };
  }
}

const pct = (prod: number, cand: number) => Math.round((1 - cand / prod) * 100);

/**
 * A page that answers 200 is not a page that works. The real defect behind this check: a
 * store-locator linked from the footer returned 200 on both sides, with 18 stores on cand against
 * 4612 on prod, and `footer-links-health` (status only) was green. Opens each bounded footer/nav
 * target on both sides and compares what the page holds: main-content size and the repeated items
 * (cards, rows, stores).
 *
 * Reads the server's HTML, not a rendered page: that is what a crawler and a no-JS visitor get,
 * and a listing that only fills in after hydration is a listing the migration lost for them. The
 * one case where that is not the candidate's fault is a dev server (loopback + dev toolchain),
 * which renders client-side: every finding is then `inconclusive`, like the other content checks.
 * A target that did not answer on either side is `inconclusive` too: whether it is broken is
 * `footer-links-health`'s question, this check cannot compare a page it did not get.
 */
export async function linkTargetContent(ctx: CheckContext): Promise<CheckResult> {
  const start = Date.now();
  const name = "link-target-content";
  const home = (pages: PageCapture[]) =>
    pages.find((p) => {
      try {
        return new URL(p.url).pathname === "/";
      } catch {
        return false;
      }
    });
  const prodHome = home(ctx.prodPages);
  const candHome = home(ctx.candPages);
  const skipped = (summary: string): CheckResult => ({
    name,
    status: "skipped",
    severity: "high",
    durationMs: Date.now() - start,
    summary,
    issues: [],
  });
  if (!prodHome || !candHome) return skipped("Sem captura de home nos dois lados: nada a comparar");
  const targets = collectTargets(prodHome, T.maxLinks.value, ctx.scope);
  if (targets.length === 0) return skipped(ctx.scope ? "nothing compared: no footer/nav link of the prod home is inside routes.json" : "Nenhum link interno de footer/nav na home de prod");

  const prodBase = new URL(prodHome.finalUrl || prodHome.url);
  const candBase = new URL(candHome.finalUrl || candHome.url);
  const dev = isCandDevServer(ctx.candPages, ctx.candIsProduction);
  const issues: Issue[] = [];
  const judged: string[] = [];
  const unjudged: string[] = [];

  await Promise.all(
    targets.map(async ({ path, source }) => {
      const prodUrl = new URL(path, prodBase).toString();
      const candUrl = new URL(path, candBase).toString();
      const key = urlPageKey(prodUrl, prodHome.viewport);
      const [prod, cand] = await Promise.all([fetchPage(prodUrl), fetchPage(candUrl)]);
      if (!prod.ok || !cand.ok) {
        unjudged.push(key);
        const bad = [!prod.ok && `prod: ${prod.why}`, !cand.ok && `cand: ${cand.why}`]
          .filter(Boolean)
          .join(", ");
        issues.push({
          id: `link-target:not-fetched:${path}`,
          severity: "low",
          inconclusive: true,
          category: "functional",
          check: name,
          page: key,
          summary: `Conteúdo de "${path}" (${source}) não comparado: página não obtida (${bad})`,
          details: "A status failure is footer-links-health / nav-links-health's finding; this check cannot compare a page it did not get.",
        });
        return;
      }
      judged.push(key);
      const p = measureTarget(prod.html);
      const c = measureTarget(cand.html);
      const lost: string[] = [];
      if (p.items >= T.minProdItems.value && 1 - c.items / p.items > T.dropRatio.value)
        lost.push(`itens repetidos (cards/linhas/lojas): prod ${p.items} → cand ${c.items} (-${pct(p.items, c.items)}%)`);
      if (p.textChars >= T.minProdTextChars.value && 1 - c.textChars / p.textChars > T.dropRatio.value)
        lost.push(`texto do conteúdo principal: prod ${p.textChars} → cand ${c.textChars} caracteres (-${pct(p.textChars, c.textChars)}%)`);
      if (lost.length === 0) return;
      const issue: Issue = {
        id: `link-target:content-drop:${path}`,
        severity: "high",
        category: "functional",
        check: name,
        page: key,
        linkedFrom: captureKey(candHome),
        waitsFor: path,
        summary: `Link de ${source} "${path}" abre mas perdeu o conteúdo em cand: ${lost.join("; ")}`,
        details: `Prod ${prodUrl}\nCand ${candUrl}\nA queda é maior que ${T.dropRatio.value * 100}%. O status é 200 nos dois lados: só o conteúdo mostra o defeito.`,
        suggestedFix: "Conferir o loader/fonte de dados da página (lista truncada, paginação sem carregar mais, resposta vazia da API).",
      };
      issues.push(dev ? asDevServerInconclusive(issue) : issue);
    }),
  );

  issues.sort((a, b) => a.id.localeCompare(b.id)); // Promise.all settles in network order
  const live = issues.filter((i) => !i.inconclusive);
  return {
    name,
    status: live.length ? "fail" : issues.length || judged.length === 0 ? "warn" : "pass",
    severity: "high",
    durationMs: Date.now() - start,
    summary: `${judged.length}/${targets.length} alvo(s) de footer/nav comparado(s), ${live.length} com perda de conteúdo`,
    issues,
    ...unitCounts({ unit: "link-target", judged, unjudged, issues }),
  };
}
