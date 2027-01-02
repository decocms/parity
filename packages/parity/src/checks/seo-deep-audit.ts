import { type RoutesScope, inScope } from "../scope/routes.ts";
import { snapshotDom } from "../diff/dom.ts";
import {
  diffBreadcrumbSchema,
  diffJsonLdShape,
  diffOrganizationSchema,
  diffProductSchema,
  extractJsonLd,
  jsonLdEntities,
} from "../diff/jsonld.ts";
import { diffRobots, fetchRobots, parseRobots } from "../diff/robots.ts";
import { diffSitemap, resolveSitemapUrls } from "../diff/sitemap.ts";
import type {
  CheckResult,
  Issue,
  PageCapture,
  SeoPageMeta,
  SeoRobotsTxt,
  SeoSitemap,
  SeoSummary,
  Severity,
} from "../types/schema.ts";
import type { CheckContext } from "./index.ts";
import { normPath } from "../migrate/coverage.ts";
import { pairCaptures } from "./lib/pairing.ts";
import { STAGING_NOTE, isCandOnStagingHost } from "./lib/staging.ts";
import { TOLERANCES } from "./tolerances.ts";

const SEVERITY_ORDER: Record<Severity, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
};

function maxSeverity(issues: Issue[]): Severity | null {
  if (issues.length === 0) return null;
  let best: Severity = "low";
  for (const i of issues) {
    if (SEVERITY_ORDER[i.severity] < SEVERITY_ORDER[best]) best = i.severity;
  }
  return best;
}

function labelForPageKey(key: string): string {
  const [path = "/", viewport = ""] = key.split("::");
  const niceName = path === "/" || path === "" ? "Home" : path;
  return viewport ? `${niceName} · ${viewport}` : niceName;
}

interface SeoState {
  prodBaseUrl: string;
  candBaseUrl: string;
  scope?: RoutesScope | null;
  waitingPaths?: CheckContext["waitingPaths"];
}

export async function seoDeepAudit(ctx: CheckContext): Promise<CheckResult> {
  const start = Date.now();
  const issues: Issue[] = [];
  const { pairs } = pairCaptures(ctx.prodPages, ctx.candPages);
  if (pairs.length === 0) {
    return emptyResult(start);
  }

  const sample = pairs[0]!;
  const state: SeoState = {
    prodBaseUrl: originOf(sample.prod.url),
    candBaseUrl: originOf(sample.cand.url),
    scope: ctx.scope,
    waitingPaths: ctx.waitingPaths,
  };

  const staging = isCandOnStagingHost(ctx.prodPages, ctx.candPages, ctx.candIsProduction);

  // Per-page sub-checks + collect structured page snapshot
  const pageSnapshots: SeoPageMeta[] = [];
  for (const pair of pairs) {
    const pageIssues: Issue[] = [];
    const robotsIssues = [...checkMetaRobots(pair), ...checkXRobotsHeader(pair)];
    pageIssues.push(...(staging ? robotsIssues.map(asStagingExpected) : robotsIssues));
    pageIssues.push(...checkCanonical(pair));
    pageIssues.push(...checkHreflang(pair));
    pageIssues.push(...checkJsonLd(pair));
    issues.push(...pageIssues);

    const prodSnap = snapshotDom(pair.prod.html ?? "");
    const candSnap = snapshotDom(pair.cand.html ?? "");
    pageSnapshots.push({
      pageKey: pair.key,
      pageLabel: labelForPageKey(pair.key),
      prodTitle: prodSnap.meta.title,
      candTitle: candSnap.meta.title,
      prodDescription: prodSnap.meta.description,
      candDescription: candSnap.meta.description,
      prodCanonical: prodSnap.meta.canonical,
      candCanonical: candSnap.meta.canonical,
      prodRobots: prodSnap.meta.robots,
      candRobots: candSnap.meta.robots,
      prodXRobotsTag: pair.prod.xRobotsTag ?? null,
      candXRobotsTag: pair.cand.xRobotsTag ?? null,
      prodJsonLdTypes: prodSnap.meta.jsonLdTypes,
      candJsonLdTypes: candSnap.meta.jsonLdTypes,
      maxSeverity: maxSeverity(pageIssues),
      issueCount: pageIssues.length,
    });
  }

  // Run-wide sub-checks (only once per run)
  const { issues: robotsIssues, robotsTxt } = await checkRobotsTxtStructured(state);
  issues.push(...robotsIssues);
  const { issues: sitemapIssues, sitemap } = await checkSitemapStructured(
    state,
    pairs.map((p) => p.cand),
  );
  issues.push(...sitemapIssues);
  issues.push(...(await checkLlmsTxt(state)));

  const seo: SeoSummary = {
    pages: pageSnapshots,
    robotsTxt,
    sitemap,
    issues,
    pagesWithIssues: pageSnapshots.filter((p) => p.issueCount > 0).length,
  };

  return {
    name: "seo-deep-audit",
    status: issues.some((i) => i.severity === "critical")
      ? "fail"
      : issues.length > 0
        ? "warn"
        : "pass",
    severity: "high",
    durationMs: Date.now() - start,
    summary: `${issues.length} divergência(s) de SEO em ${pairs.length} página(s)`,
    issues,
    data: { pages: pairs.length, seo },
  };
}

/**
 * On a staging host the robots directive is the host's, not the migration's: it cannot be judged
 * until the domain points there. Kept visible as inconclusive (severity dropped — the verdict counts
 * severities of inconclusive issues too) rather than dropped, so the re-check is not forgotten.
 */
function asStagingExpected(issue: Issue): Issue {
  return {
    ...issue,
    severity: "low",
    inconclusive: true,
    summary: `${issue.summary.replace(/ — página sairá do Google$/, "")} — esperado em host de staging`,
    details: `${issue.details ?? ""}\n\n${STAGING_NOTE}`.trim(),
  };
}

function checkMetaRobots(pair: { prod: PageCapture; cand: PageCapture; key: string }): Issue[] {
  const prodMeta = snapshotDom(pair.prod.html ?? "").meta.robots ?? "";
  const candMeta = snapshotDom(pair.cand.html ?? "").meta.robots ?? "";
  const prodIndexable = !/\bnoindex\b/i.test(prodMeta);
  const candIndexable = !/\bnoindex\b/i.test(candMeta);
  const prodFollowable = !/\bnofollow\b/i.test(prodMeta);
  const candFollowable = !/\bnofollow\b/i.test(candMeta);

  const out: Issue[] = [];
  if (prodIndexable && !candIndexable) {
    out.push({
      id: `seo:noindex-introduced:${pair.key}`,
      severity: "critical",
      category: "seo",
      page: pair.key,
      check: "seo-deep-audit",
      summary: `cand introduziu 'noindex' em ${pair.key} (prod era indexável) — página sairá do Google`,
      details: `prod meta robots: "${prodMeta || "—"}"\ncand meta robots: "${candMeta || "—"}"`,
    });
  }
  if (prodFollowable && !candFollowable) {
    out.push({
      id: `seo:nofollow-introduced:${pair.key}`,
      severity: "high",
      category: "seo",
      page: pair.key,
      check: "seo-deep-audit",
      summary: `cand introduziu 'nofollow' em ${pair.key} (prod era follow)`,
      details: `prod meta robots: "${prodMeta || "—"}"\ncand meta robots: "${candMeta || "—"}"`,
    });
  }
  return out;
}

function checkXRobotsHeader(pair: { prod: PageCapture; cand: PageCapture; key: string }): Issue[] {
  const p = (pair.prod.xRobotsTag ?? "").toLowerCase();
  const c = (pair.cand.xRobotsTag ?? "").toLowerCase();
  const prodIndexable = !/noindex/.test(p);
  const candIndexable = !/noindex/.test(c);
  if (prodIndexable && !candIndexable) {
    return [
      {
        id: `seo:x-robots-noindex:${pair.key}`,
        severity: "critical",
        category: "seo",
        page: pair.key,
        check: "seo-deep-audit",
        summary: `Header X-Robots-Tag em cand contém 'noindex' (prod=indexável) em ${pair.key}`,
        details: `prod X-Robots-Tag: "${pair.prod.xRobotsTag ?? "—"}"\ncand X-Robots-Tag: "${pair.cand.xRobotsTag ?? "—"}"`,
      },
    ];
  }
  if (p !== c && (p || c)) {
    return [
      {
        id: `seo:x-robots-diff:${pair.key}`,
        severity: "high",
        category: "seo",
        page: pair.key,
        check: "seo-deep-audit",
        summary: `Header X-Robots-Tag diverge em ${pair.key}`,
        details: `prod: "${pair.prod.xRobotsTag ?? "—"}"\ncand: "${pair.cand.xRobotsTag ?? "—"}"`,
      },
    ];
  }
  return [];
}

function checkCanonical(pair: { prod: PageCapture; cand: PageCapture; key: string }): Issue[] {
  const prodSnap = snapshotDom(pair.prod.html ?? "");
  const candSnap = snapshotDom(pair.cand.html ?? "");
  const prodCanon = prodSnap.meta.canonical;
  const candCanon = candSnap.meta.canonical;
  const out: Issue[] = [];

  if (prodCanon && !candCanon) {
    out.push({
      id: `seo:canonical-missing:${pair.key}`,
      severity: "high",
      category: "seo",
      page: pair.key,
      check: "seo-deep-audit",
      summary: `Canonical sumiu em cand (${pair.key}) — prod tinha "${prodCanon}"`,
    });
    return out;
  }
  if (candCanon) {
    if (!isAbsoluteUrl(candCanon)) {
      out.push({
        id: `seo:canonical-relative:${pair.key}`,
        severity: "high",
        category: "seo",
        page: pair.key,
        check: "seo-deep-audit",
        summary: `Canonical em cand não é URL absoluta: "${candCanon}"`,
      });
    }
    // canonical points-self
    try {
      const candUrlPath = new URL(pair.cand.url).pathname;
      const canonPath = new URL(candCanon, pair.cand.url).pathname;
      if (canonPath !== candUrlPath && canonPath === "/" && candUrlPath !== "/") {
        out.push({
          id: `seo:canonical-home:${pair.key}`,
          severity: "medium",
          category: "seo",
          page: pair.key,
          check: "seo-deep-audit",
          summary: `Canonical aponta para home (/) em uma página interna (${pair.key}): "${candCanon}"`,
        });
      }
    } catch {
      /* skip */
    }
  }
  return out;
}

function checkHreflang(pair: { prod: PageCapture; cand: PageCapture; key: string }): Issue[] {
  const re = /<link[^>]+rel=["']alternate["'][^>]+hreflang=["']([^"']+)["']/gi;
  const prodLangs = [...(pair.prod.html ?? "").matchAll(re)]
    .map((m) => m[1])
    .filter(Boolean)
    .sort();
  const candLangs = [...(pair.cand.html ?? "").matchAll(re)]
    .map((m) => m[1])
    .filter(Boolean)
    .sort();
  const prodSet = new Set(prodLangs);
  const candSet = new Set(candLangs);
  const onlyProd = [...prodSet].filter((l) => !candSet.has(l));
  if (onlyProd.length > 0) {
    return [
      {
        id: `seo:hreflang-missing:${pair.key}`,
        severity: "medium",
        category: "seo",
        page: pair.key,
        check: "seo-deep-audit",
        summary: `hreflang(s) ausentes em cand (${pair.key}): ${onlyProd.join(", ")}`,
      },
    ];
  }
  return [];
}

function checkJsonLd(pair: { prod: PageCapture; cand: PageCapture; key: string }): Issue[] {
  const out: Issue[] = [];
  const prodLd = extractJsonLd(pair.prod.html ?? "");
  const candLd = extractJsonLd(pair.cand.html ?? "");

  const productDiff = diffProductSchema(prodLd, candLd);
  if (productDiff.prodOnly) {
    out.push({
      id: `seo:jsonld-product-missing:${pair.key}`,
      severity: "high",
      category: "seo",
      page: pair.key,
      check: "seo-deep-audit",
      summary: `Product JSON-LD sumiu em cand (${pair.key}) — rich snippet de produto será perdido`,
    });
  } else if (productDiff.bothPresent) {
    if (productDiff.missingFieldsInCand.length > 0) {
      out.push({
        id: `seo:jsonld-product-fields:${pair.key}`,
        severity: "high",
        category: "seo",
        page: pair.key,
        check: "seo-deep-audit",
        summary: `Campos críticos do Product JSON-LD ausentes em cand (${pair.key}): ${productDiff.missingFieldsInCand.join(", ")}`,
      });
    }
    if (productDiff.changedFields.length > 0) {
      out.push({
        id: `seo:jsonld-product-changed:${pair.key}`,
        severity: "medium",
        category: "seo",
        page: pair.key,
        check: "seo-deep-audit",
        summary: `Campos do Product JSON-LD mudaram em ${pair.key}: ${productDiff.changedFields.map((c) => c.field).join(", ")}`,
        details: productDiff.changedFields
          .map(
            (c) =>
              `• ${c.field}\n  prod: ${JSON.stringify(c.prod)}\n  cand: ${JSON.stringify(c.cand)}`,
          )
          .join("\n"),
      });
    }
  }

  const breadcrumbDiff = diffBreadcrumbSchema(prodLd, candLd);
  if (breadcrumbDiff.prodOnly) {
    out.push({
      id: `seo:jsonld-breadcrumb-missing:${pair.key}`,
      severity: "medium",
      category: "seo",
      page: pair.key,
      check: "seo-deep-audit",
      summary: `BreadcrumbList JSON-LD sumiu em cand (${pair.key})`,
    });
  } else if (
    breadcrumbDiff.bothPresent &&
    breadcrumbDiff.prodItemCount !== breadcrumbDiff.candItemCount
  ) {
    out.push({
      id: `seo:jsonld-breadcrumb-count:${pair.key}`,
      severity: "medium",
      category: "seo",
      page: pair.key,
      check: "seo-deep-audit",
      summary: `Breadcrumb itens divergem em ${pair.key}: prod=${breadcrumbDiff.prodItemCount}, cand=${breadcrumbDiff.candItemCount}`,
    });
  }

  const orgDiff = diffOrganizationSchema(prodLd, candLd);
  if (orgDiff.prodPresent && !orgDiff.candPresent) {
    out.push({
      id: `seo:jsonld-organization-missing:${pair.key}`,
      severity: "low",
      category: "seo",
      page: pair.key,
      check: "seo-deep-audit",
      summary: `Organization JSON-LD sumiu em cand (${pair.key})`,
    });
  }

  const shape = diffJsonLdShape(
    jsonLdEntities(pair.prod.html ?? ""),
    jsonLdEntities(pair.cand.html ?? ""),
  );
  // Product/BreadcrumbList/Organization absence is already reported above; the rest of the graph is not.
  const covered = new Set(["Product", "BreadcrumbList", "Organization"]);
  const lostTypes = shape.missingTypes.filter((t) => !covered.has(t));
  if (lostTypes.length > 0) {
    out.push({
      id: `seo:jsonld-types-missing:${pair.key}`,
      severity: "medium",
      category: "seo",
      page: pair.key,
      check: "seo-deep-audit",
      summary: `JSON-LD @type ausente(s) em cand (${pair.key}): ${lostTypes.join(", ")}`,
    });
  }
  if (shape.orderOnly) {
    // Same types, other order: informative only, never scores.
    out.push({
      id: `seo:jsonld-type-order:${pair.key}`,
      severity: "low",
      inconclusive: true,
      category: "seo",
      page: pair.key,
      check: "seo-deep-audit",
      summary: `Sequência de @type do JSON-LD difere em ${pair.key} (mesmos tipos, ordem diferente)`,
    });
  }
  for (const { type, key } of shape.missingKeys) {
    out.push({
      id: `seo:jsonld-key:${type}.${key}:${pair.key}`,
      severity: "medium",
      category: "seo",
      page: pair.key,
      check: "seo-deep-audit",
      summary: `${type} JSON-LD sem a chave "${key}" em cand (${pair.key})`,
    });
  }

  return out;
}

async function checkRobotsTxt(state: SeoState): Promise<Issue[]> {
  const [prodTxt, candTxt] = await Promise.all([
    fetchRobots(state.prodBaseUrl),
    fetchRobots(state.candBaseUrl),
  ]);
  const out: Issue[] = [];

  if (prodTxt && !candTxt) {
    out.push({
      id: "seo:robots-txt-missing",
      severity: "high",
      category: "seo",
      check: "seo-deep-audit",
      summary: "/robots.txt presente em prod mas ausente em cand",
    });
    return out;
  }
  if (!prodTxt && candTxt) {
    out.push({
      id: "seo:robots-txt-new",
      severity: "low",
      category: "seo",
      check: "seo-deep-audit",
      summary: "/robots.txt presente em cand mas ausente em prod (verifique se intencional)",
    });
  }
  if (!prodTxt || !candTxt) return out;

  const diff = diffRobots(parseRobots(prodTxt), parseRobots(candTxt));
  for (const ua of diff.uaDiffs) {
    const detailParts: string[] = [];
    if (ua.disallowOnlyCand.length > 0) {
      detailParts.push(`Novos Disallow em cand: ${ua.disallowOnlyCand.join(", ")}`);
    }
    if (ua.disallowOnlyProd.length > 0) {
      detailParts.push(`Disallow removidos em cand: ${ua.disallowOnlyProd.join(", ")}`);
    }
    if (ua.allowOnlyCand.length > 0) {
      detailParts.push(`Novos Allow em cand: ${ua.allowOnlyCand.join(", ")}`);
    }
    if (ua.allowOnlyProd.length > 0) {
      detailParts.push(`Allow removidos em cand: ${ua.allowOnlyProd.join(", ")}`);
    }
    if (ua.crawlDelayProd !== ua.crawlDelayCand) {
      detailParts.push(
        `Crawl-delay: prod=${ua.crawlDelayProd ?? "—"}, cand=${ua.crawlDelayCand ?? "—"}`,
      );
    }
    out.push({
      id: `seo:robots-txt-ua:${ua.userAgent}`,
      severity: ua.disallowOnlyCand.length > 0 ? "high" : "medium",
      category: "seo",
      check: "seo-deep-audit",
      summary: `robots.txt divergente para User-agent "${ua.userAgent}"`,
      details: detailParts.join("\n"),
    });
  }
  if (diff.sitemapDiff.onlyProd.length > 0) {
    out.push({
      id: "seo:robots-sitemap-missing",
      severity: "high",
      category: "seo",
      check: "seo-deep-audit",
      summary: `robots.txt em prod declara sitemap(s) ausente(s) em cand: ${diff.sitemapDiff.onlyProd.join(", ")}`,
    });
  }
  // Absolute insight: cand's robots.txt declares no `Sitemap:` at all. Crawlers
  // use that line to locate the sitemap; without it discovery is weaker. The
  // migration is the chance to add one.
  if (parseRobots(candTxt).sitemaps.length === 0) {
    out.push({
      id: "seo:robots-no-sitemap-directive",
      severity: "low",
      category: "seo",
      check: "seo-deep-audit",
      summary: "robots.txt do cand não declara nenhum Sitemap:",
      details:
        "Adicione `Sitemap: https://<host>/sitemap.xml` ao robots.txt para acelerar a descoberta por crawlers.",
    });
  }
  return out;
}

/** Production's addresses missing on cand, by path (the hosts differ): those that count, and those that wait. */
function missingFromSitemap(state: SeoState, prodUrls: string[], candUrls: string[]) {
  const onCand = new Set(candUrls.map(normPath));
  const missing = prodUrls.filter((u) => !onCand.has(normPath(u)));
  const pageOf = (u: string) => state.waitingPaths?.[normPath(u)];
  const byPage = new Map<string, number>();
  for (const u of missing) {
    const page = pageOf(u);
    if (page) byPage.set(page, (byPage.get(page) ?? 0) + 1);
  }
  return {
    counted: missing.filter((u) => !pageOf(u)),
    waiting: [...byPage].map(([page, urls]) => ({ page, urls })),
  };
}

async function checkSitemap(state: SeoState, candPages: PageCapture[]): Promise<Issue[]> {
  const out: Issue[] = [];
  // decoFallback:false — the audit must see the TRUE sitemap state. With the
  // fallback on, a site that serves no sitemap.xml would look like it has one
  // (deco pages loader), masking the SEO gap this check exists to catch.
  const [prodUrls, candUrls] = await Promise.all([
    resolveSitemapUrls(state.prodBaseUrl, undefined, { decoFallback: false, scope: state.scope }),
    resolveSitemapUrls(state.candBaseUrl, undefined, { decoFallback: false, scope: state.scope }),
  ]);

  // Absolute insight: neither side serves a sitemap.xml at all. Not a parity
  // regression (both lack it), but a real SEO gap — crawlers fall back to link
  // discovery, and the migration is the moment to publish one. Worth surfacing
  // even though prod is "reference".
  // Under a scope an empty list can mean "the sitemap lists only other routes", not "no sitemap":
  // nothing was compared, which is not a finding.
  if (state.scope && prodUrls.length === 0 && candUrls.length === 0) return out;
  if (prodUrls.length === 0 && candUrls.length === 0) {
    out.push({
      id: "seo:sitemap-absent",
      severity: "medium",
      category: "seo",
      check: "seo-deep-audit",
      summary: "Nenhum dos lados serve /sitemap.xml — lacuna de SEO",
      details:
        "Nem prod nem cand respondem em /sitemap.xml. Crawlers dependem de descoberta por links (menos confiável para páginas profundas). Publique um sitemap.xml no cand e declare-o no robots.txt — a migração é a hora de corrigir.",
    });
    return out;
  }

  if (prodUrls.length > 0 && candUrls.length === 0) {
    out.push({
      id: "seo:sitemap-missing",
      severity: "high",
      category: "seo",
      check: "seo-deep-audit",
      summary: `sitemap.xml presente em prod (${prodUrls.length} URLs) mas ausente em cand`,
    });
    return out;
  }
  if (prodUrls.length === 0) return out;

  const { counted, waiting } = missingFromSitemap(state, prodUrls, candUrls);
  const waits = waiting.reduce((n, w) => n + w.urls, 0);
  const expected = prodUrls.length - waits;
  const drop = expected > 0 ? (candUrls.length - expected) / expected : 0;
  if (waits > 0) {
    // Said, and not judged: these addresses were not compared, which is no pass.
    out.push({
      id: "seo:sitemap-waiting",
      severity: "low",
      inconclusive: true,
      category: "seo",
      check: "seo-deep-audit",
      summary: `${waits} de ${prodUrls.length} URL(s) do sitemap de prod faltam em cand e esperam páginas ainda não migradas: não contam agora, contam quando a página for migrada e na verificação final`,
      details: waiting.map((w) => `${w.page}: ${w.urls} URL(s)`).join("\n"),
    });
  }
  if (drop < TOLERANCES.network.sitemapCountDrop.value) {
    out.push({
      id: "seo:sitemap-url-count",
      severity: "medium",
      category: "seo",
      check: "seo-deep-audit",
      summary: `sitemap cand tem ${(Math.abs(drop) * 100).toFixed(0)}% menos URLs que prod (${candUrls.length} vs ${expected}${waits ? `, fora ${waits} de páginas ainda não migradas` : ""})`,
      details: `Exemplos faltando em cand (primeiros 20):\n${counted.slice(0, 20).join("\n")}`,
    });
  }

  // priority pages: pages we actually visited in cand must be in sitemap
  const candHostedPaths = new Set(
    candPages
      .map((p) => {
        try {
          return new URL(p.url).pathname;
        } catch {
          return null;
        }
      })
      .filter((p): p is string => !!p),
  );
  const sitemapPaths = new Set(
    candUrls
      .map((u) => {
        try {
          return new URL(u).pathname;
        } catch {
          return null;
        }
      })
      .filter((p): p is string => !!p),
  );
  const missingPriority = [...candHostedPaths].filter(
    (p) => !sitemapPaths.has(p) && !state.waitingPaths?.[normPath(p)],
  );
  if (missingPriority.length > 0) {
    out.push({
      id: "seo:sitemap-priority-pages",
      severity: "high",
      category: "seo",
      check: "seo-deep-audit",
      summary: `${missingPriority.length} página(s) crítica(s) navegada(s) na jornada não estão no sitemap cand`,
      details: missingPriority.join("\n"),
    });
  }
  return out;
}

/**
 * `/llms.txt` (https://llmstxt.org) is the manifest that steers LLM crawlers to
 * a site's key content. Flag when cand doesn't serve one — an SEO-for-AI gap the
 * migration can close. HTML bodies are rejected: SPA fallbacks serve index.html
 * for unknown routes, which would otherwise read as a false positive.
 */
async function checkLlmsTxt(state: SeoState): Promise<Issue[]> {
  if (state.scope && !inScope("/llms.txt", state.scope)) return [];
  const [prod, cand] = await Promise.all([
    hasLlmsTxt(state.prodBaseUrl),
    hasLlmsTxt(state.candBaseUrl),
  ]);
  if (cand) return [];
  return [
    {
      id: "seo:llms-txt-absent",
      severity: "low",
      category: "seo",
      check: "seo-deep-audit",
      summary: prod
        ? "/llms.txt presente em prod mas ausente em cand"
        : "Nenhum dos lados serve /llms.txt — oportunidade de SEO para IA",
      details:
        "llms.txt orienta crawlers de LLM sobre o conteúdo do site (https://llmstxt.org). Publicá-lo no cand melhora a descoberta por assistentes de IA — a migração é a hora de adicionar.",
    },
  ];
}

async function hasLlmsTxt(baseUrl: string, timeoutMs = 10_000): Promise<boolean> {
  const url = new URL("/llms.txt", baseUrl).toString();
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      redirect: "follow",
      headers: { "User-Agent": "parity-cli/0.1" },
    });
    if (!res.ok) return false;
    const ct = res.headers.get("content-type") ?? "";
    const body = await res.text();
    // Reject SPA index.html fallbacks served for unknown routes.
    if (ct.includes("text/html") || body.trimStart().startsWith("<")) return false;
    return body.trim().length > 0;
  } catch {
    return false;
  } finally {
    clearTimeout(t);
  }
}

async function checkRobotsTxtStructured(
  state: SeoState,
): Promise<{ issues: Issue[]; robotsTxt: SeoRobotsTxt }> {
  // robots.txt and llms.txt are the DOMAIN's files; when the migration owns only some routes they
  // belong to whatever serves the rest, and judging them is judging a route outside routes.json.
  if (state.scope && !inScope("/robots.txt", state.scope)) {
    return {
      issues: [],
      robotsTxt: { prodPresent: false, candPresent: false, prodSitemaps: [], candSitemaps: [], uaDiffCount: 0, notCompared: true },
    };
  }
  const issues = await checkRobotsTxt(state);
  const [prodTxt, candTxt] = await Promise.all([
    fetchRobots(state.prodBaseUrl),
    fetchRobots(state.candBaseUrl),
  ]);
  const prodParsed = prodTxt ? parseRobots(prodTxt) : null;
  const candParsed = candTxt ? parseRobots(candTxt) : null;
  const diff = diffRobots(prodParsed, candParsed);
  return {
    issues,
    robotsTxt: {
      prodPresent: !!prodTxt,
      candPresent: !!candTxt,
      prodSitemaps: prodParsed?.sitemaps ?? [],
      candSitemaps: candParsed?.sitemaps ?? [],
      uaDiffCount: diff.uaDiffs.length,
      raw: { prod: prodTxt, cand: candTxt },
    },
  };
}

async function checkSitemapStructured(
  state: SeoState,
  candPages: PageCapture[],
): Promise<{ issues: Issue[]; sitemap: SeoSitemap }> {
  const issues = await checkSitemap(state, candPages);
  const [prodUrls, candUrls] = await Promise.all([
    resolveSitemapUrls(state.prodBaseUrl, undefined, { decoFallback: false, scope: state.scope }),
    resolveSitemapUrls(state.candBaseUrl, undefined, { decoFallback: false, scope: state.scope }),
  ]);
  const diff = diffSitemap(prodUrls, candUrls);
  const { waiting } = missingFromSitemap(state, prodUrls, candUrls);
  return {
    issues,
    sitemap: {
      prodPresent: prodUrls.length > 0,
      candPresent: candUrls.length > 0,
      prodCount: diff.prodCount,
      candCount: diff.candCount,
      countDelta: diff.countDelta,
      countPct: diff.countPct,
      onlyProdSample: diff.onlyProdSample,
      onlyCandSample: diff.onlyCandSample,
      ...(waiting.length ? { waiting } : {}),
    },
  };
}

function emptyResult(start: number): CheckResult {
  return {
    name: "seo-deep-audit",
    status: "skipped",
    severity: "high",
    durationMs: Date.now() - start,
    summary: "Nenhum par de páginas para auditar",
    issues: [],
  };
}

function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return url;
  }
}

function isAbsoluteUrl(u: string): boolean {
  try {
    const parsed = new URL(u);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}
