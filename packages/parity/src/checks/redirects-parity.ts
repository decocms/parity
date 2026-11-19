import type { CheckResult, Issue, PageCapture } from "../types/schema.ts";
import type { CheckContext } from "./index.ts";
import { pairCaptures } from "./lib/pairing.ts";

/**
 * Redirect DESTINATION parity. `http-status-parity` already catches a status
 * code mismatch (200 vs 404, etc.), but two pages that both redirect and both
 * end up on some 200 page still pass that check even when they redirect to
 * DIFFERENT destinations — the classic way a migration silently breaks a
 * legacy-URL redirect table and loses accumulated SEO ranking on paths that
 * "still work" (200, just the wrong page).
 *
 * Uses `PageCapture.url` (requested) vs `.finalUrl` (after following
 * redirects) — both already captured, no new capture-side work. Compares
 * PATHS only (query/hash stripped, host ignored) so a prod→cand domain
 * change alone never counts as a destination mismatch. The query gets its
 * own comparison (`droppedQueryParams`), scoped to what the shopper sent.
 *
 * Not covered: 301 vs 302. `PageCapture.status` is the final page's status,
 * not each hop's, so a permanent redirect ported as temporary is invisible
 * here until the capture records the chain. That also keeps the expected 302 (deco v7,
 * prod) vs 307 (deco v8: a temporary redirect keeps the method) difference from ever
 * surfacing as a defect — keep it that way if hops start being recorded.
 */
export function redirectsParity(ctx: CheckContext): CheckResult {
  const start = Date.now();
  if (ctx.prodPages.length === 0) {
    return skip(start, "sem baseline prod — nada para comparar (single-site)");
  }

  const { pairs } = pairCaptures(ctx.prodPages, ctx.candPages);
  const issues: Issue[] = [];
  let redirectsChecked = 0;
  let candOnlyRedirects = 0;

  for (const pair of pairs) {
    const prodRedirected = didRedirect(pair.prod.url, pair.prod.finalUrl);
    if (!prodRedirected) {
      // Prod serves the path in place; a cand that redirects it breaks the URL's compatibility
      // (the legacy slug no longer answers 200). Not certain it is a defect (locale or
      // trailing-slash policy), so it asks a human.
      if (didRedirect(pair.cand.url, pair.cand.finalUrl)) {
        candOnlyRedirects++;
        issues.push({
          id: `redirect:cand-adds:${pair.key}`,
          severity: "medium",
          category: "seo",
          page: pair.key,
          check: "redirects-parity",
          summary: `Candidato redireciona ${pair.key} para ${pathOf(pair.cand.finalUrl)}, prod serve o caminho no lugar (200)`,
          inconclusive: true,
        });
      }
      continue;
    }
    redirectsChecked++;

    const candRedirected = didRedirect(pair.cand.url, pair.cand.finalUrl);
    if (!candRedirected) {
      issues.push({
        id: `redirect:not-preserved:${pair.key}`,
        severity: "high",
        category: "seo",
        page: pair.key,
        check: "redirects-parity",
        summary: `prod redireciona ${pair.key} para ${pathOf(pair.prod.finalUrl)}, candidato não redireciona (serve o próprio caminho)`,
        suggestedFix: "Confirme se a tabela de redirects legada foi migrada para este caminho.",
      });
      continue;
    }

    issues.push(...hopIssues(pair.key, pair.prod, pair.cand));

    const dropped = droppedQueryParams(pair.prod, pair.cand);
    if (dropped.length > 0) {
      issues.push({
        id: `redirect:query-dropped:${pair.key}`,
        severity: "medium",
        category: "seo",
        page: pair.key,
        check: "redirects-parity",
        summary: `Redirect de ${pair.key} perde a query no candidato: ${dropped.join(", ")} (prod mantém no destino)`,
        suggestedFix:
          "Repasse a query string da URL pedida ao destino do redirect (filtros e atribuição de campanha dependem dela).",
      });
    }

    const prodDest = pathOf(pair.prod.finalUrl);
    const candDest = pathOf(pair.cand.finalUrl);
    if (prodDest !== candDest) {
      issues.push({
        id: `redirect:destination-diff:${pair.key}`,
        severity: "medium",
        category: "seo",
        page: pair.key,
        check: "redirects-parity",
        summary: `Destino de redirect diverge em ${pair.key}: prod→${prodDest} cand→${candDest}`,
        inconclusive: true, // both sides are "valid" redirects — flag for a human to confirm intent
      });
    }
  }

  // Nothing redirected on prod means nothing was compared. That used to come back
  // `pass`, which reads exactly like "every redirect survived the migration" — the
  // answer a convergence loop is hoping for, earned by comparing zero redirects.
  if (redirectsChecked === 0 && candOnlyRedirects === 0) {
    return skip(start, "prod não redirecionou nenhuma das páginas capturadas — nada a validar");
  }

  return {
    name: "redirects-parity",
    status: issues.some((i) => i.severity === "high")
      ? "fail"
      : issues.length > 0
        ? "warn"
        : "pass",
    severity: "high",
    durationMs: Date.now() - start,
    summary: `${redirectsChecked} redirect(s) de prod verificado(s)${candOnlyRedirects > 0 ? `, ${candOnlyRedirects} só no candidato` : ""}, ${issues.length} divergência(s)`,
    issues,
  };
}

const PERMANENT = new Set([301, 308]);
const TEMPORARY = new Set([302, 303, 307]);

/** Status class and hop count of both sides' chains; a side with no chain is not judged. */
function hopIssues(key: string, prod: PageCapture, cand: PageCapture): Issue[] {
  const p = prod.redirectChain;
  const c = cand.redirectChain;
  if (!p?.length || !c?.length) return [];
  const out: Issue[] = [];
  const ps = p[0]!.status;
  const cs = c[0]!.status;
  const prodPermanent = PERMANENT.has(ps);
  const candPermanent = PERMANENT.has(cs);
  const known = (n: number) => PERMANENT.has(n) || TEMPORARY.has(n);
  if (known(ps) && known(cs) && prodPermanent !== candPermanent) {
    out.push({
      id: `redirect:status-class:${key}`,
      severity: prodPermanent ? "medium" : "low",
      category: "seo",
      page: key,
      check: "redirects-parity",
      summary: prodPermanent
        ? `Redirect de ${key} é permanente em prod (${ps}) e temporário no candidato (${cs}): buscadores não transferem o ranking`
        : `Redirect de ${key} é temporário em prod (${ps}) e permanente no candidato (${cs}): navegadores o cacheiam`,
      suggestedFix: prodPermanent
        ? "Responda 301/308 neste redirect."
        : "Confirme que o redirect deveria ser permanente.",
      ...(prodPermanent ? {} : { inconclusive: true }),
    });
  }
  if (c.length > p.length) {
    out.push({
      id: `redirect:extra-hops:${key}`,
      severity: "low",
      category: "seo",
      page: key,
      check: "redirects-parity",
      summary: `Redirect de ${key} leva ${c.length} saltos no candidato contra ${p.length} em prod`,
    });
  }
  return out;
}

/**
 * Query params the shopper sent that prod carries to the redirect destination and
 * the candidate loses. Paths are compared without the query (see `pathOf`), so a
 * redirect that drops `?color=black` or `?utm_source=…` used to pass as identical:
 * the filter and the campaign attribution vanish with no visible difference.
 *
 * Only params from the REQUESTED URL count, and only those prod itself kept. A
 * param prod's own hop appended (platforms add markers on the way through) is not
 * the shopper's, and a param prod also dropped is pre-existing behaviour, not a
 * migration regression. Compared by key and value, order-insensitive.
 */
function droppedQueryParams(prod: PageCapture, cand: PageCapture): string[] {
  const requested = paramsOf(prod.url);
  const prodKept = paramsOf(prod.finalUrl);
  const candKept = paramsOf(cand.finalUrl);
  const dropped: string[] = [];
  for (const [key, value] of requested) {
    if (!prodKept.getAll(key).includes(value)) continue;
    if (candKept.getAll(key).includes(value)) continue;
    if (!dropped.includes(key)) dropped.push(key);
  }
  return dropped;
}

function paramsOf(url: string): URLSearchParams {
  try {
    return new URL(url).searchParams;
  } catch {
    return new URLSearchParams();
  }
}

function didRedirect(requested: string, final: string): boolean {
  if (!requested || !final) return false;
  return pathOf(requested) !== pathOf(final);
}

function pathOf(url: string): string {
  try {
    const u = new URL(url);
    return u.pathname.replace(/\/+$/, "") || "/";
  } catch {
    return url;
  }
}

function skip(start: number, summary: string): CheckResult {
  return {
    name: "redirects-parity",
    status: "skipped",
    severity: "high",
    durationMs: Date.now() - start,
    summary,
    issues: [],
  };
}
