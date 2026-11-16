import type { CheckResult, Issue, NetworkEntry, PageCapture } from "../types/schema.ts";
import type { CheckContext } from "./index.ts";
import { pairCaptures } from "./lib/pairing.ts";
import { isCandOnLoopbackHost } from "./lib/staging.ts";
import {
  GTM_CONTAINER_URL,
  tagManagerAbsentOnCand,
  tagManagerContainerIds,
} from "./lib/tag-manager.ts";

/**
 * Analytics beacon parity — Tier 1 of "events parity". This checks whether
 * the well-known analytics NETWORK CALLS fired (GA4 collect, GTM container
 * load, Meta Pixel, TikTok Pixel), using `PageCapture.network` that's
 * already captured. It does NOT compare `dataLayer.push()` event names or
 * payloads (e.g. `view_item` params matching between prod/cand) — that needs
 * new capture-side instrumentation (injecting a script that observes
 * `window.dataLayer`/`gtag` calls during each flow) which this check
 * deliberately does not attempt. See the parity repo issue tracker for the
 * full dataLayer-diff follow-up; this is the cheap, no-new-capture subset:
 * "did the container/pixel load at all", which already catches the most
 * common migration regression (the tag manager script itself never fires).
 *
 * Patterns are intentionally generic (not deco/Fila-specific) — vendor
 * beacon URLs are stable across sites using the same tool.
 */
interface BeaconPattern {
  id: string;
  label: string;
  match: (url: string) => boolean;
}

const BEACON_PATTERNS: BeaconPattern[] = [
  {
    id: "gtm-container",
    label: "Google Tag Manager (gtm.js)",
    match: (u) => GTM_CONTAINER_URL.test(u),
  },
  {
    id: "gtag-js",
    label: "Google gtag.js / Google Ads",
    match: (u) => /googletagmanager\.com\/gtag\/js/.test(u),
  },
  {
    id: "ga4-collect",
    label: "GA4 collect beacon",
    match: (u) => /google-analytics\.com\/g\/collect|analytics\.google\.com\/g\/collect/.test(u),
  },
  {
    id: "meta-pixel",
    label: "Meta (Facebook) Pixel",
    match: (u) => /connect\.facebook\.(net|com)\/.*\/fbevents\.js|facebook\.com\/tr\//.test(u),
  },
  {
    id: "tiktok-pixel",
    label: "TikTok Pixel",
    match: (u) => /analytics\.tiktok\.com\/i18n\/pixel/.test(u),
  },
  {
    id: "pinterest-tag",
    label: "Pinterest Tag",
    match: (u) => /ct\.pinterest\.com\/v3/.test(u),
  },
];

export function analyticsBeaconParity(ctx: CheckContext): CheckResult {
  const start = Date.now();
  if (ctx.prodPages.length === 0) {
    return skip(start, "sem baseline prod — nada para comparar (single-site)");
  }

  const { pairs } = pairCaptures(ctx.prodPages, ctx.candPages);
  const issues: Issue[] = [];
  let pairsWithAnyBeacon = 0;
  // A dev server is not wired to tracking on purpose; there the consolidated finding below is
  // informational. Narrower than "staging": a real preview host loads the container, so its
  // absence there is a config gap and keeps the full severity.
  const devServer = isCandOnLoopbackHost(ctx.prodPages, ctx.candPages, ctx.candIsProduction);

  for (const pair of pairs) {
    const prodHits = detectedBeacons(pair.prod);
    const candHits = detectedBeacons(pair.cand);
    if (prodHits.size === 0 && candHits.size === 0) continue;
    pairsWithAnyBeacon++;

    // One cause, one finding: when prod loaded the tag manager container and cand did not, every
    // other tag prod fired is attributed to it. The attribution is an assumption, not an
    // observation — request timestamps are not comparable across frames, so a hard-coded snippet
    // in prod's HTML cannot be told from a tag the container injected; the finding says so. With
    // the container present on cand a missing tag is a different defect and stays per-tag below.
    const containerAbsent = tagManagerAbsentOnCand(pair.prod, pair.cand);
    if (containerAbsent) {
      const dependents = BEACON_PATTERNS.filter(
        (p) => p.id !== "gtm-container" && prodHits.has(p.id) && !candHits.has(p.id),
      );
      const containers = tagManagerContainerIds(pair.prod);
      issues.push({
        id: `analytics-beacon:tag-manager-absent:${pair.key}`,
        severity: devServer ? "low" : "high",
        ...(devServer ? { inconclusive: true } : {}),
        category: "network",
        page: pair.key,
        check: "analytics-beacon-parity",
        summary: `Tag manager (${containers.join(", ")}) carregou em prod mas não no candidato em ${pair.key}${
          dependents.length > 0
            ? ` — leva junto: ${dependents.map((d) => d.label).join(", ")}`
            : " — nenhuma outra tag conhecida de prod ficou de fora"
        }`,
        details: `${[
          `Container: ${containers.join(", ")} (gtm.js ausente no candidato).`,
          dependents.length > 0
            ? `Tags de prod ausentes no candidato, atribuídas ao container:\n${dependents.map((d) => `  - ${d.label}`).join("\n")}`
            : "",
          "Atribuição presumida, não observada: um snippet hard-coded em prod não se distingue de uma tag injetada pelo container. Corrija o ID do container no candidato e rode de novo antes de procurar cada tag.",
          devServer
            ? "cand é um dev server local, onde o rastreamento não é ligado de propósito: informativo. Reconfira num host de preview."
            : "",
        ]
          .filter(Boolean)
          .join("\n\n")}`,
        suggestedFix:
          "Configure o container ID do tag manager no candidato — sem ele, todo o rastreamento a jusante some junto.",
      });
    }

    for (const pattern of BEACON_PATTERNS) {
      const inProd = prodHits.has(pattern.id);
      const inCand = candHits.has(pattern.id);
      if (containerAbsent && inProd && !inCand) continue; // reported once above
      if (inProd && !inCand) {
        issues.push({
          id: `analytics-beacon:missing:${pattern.id}:${pair.key}`,
          severity: "high",
          category: "network",
          page: pair.key,
          check: "analytics-beacon-parity",
          summary: `${pattern.label} disparou em prod mas não no candidato em ${pair.key}`,
          suggestedFix:
            "Confirme o container/pixel ID no candidato — tag manager ausente derruba TODO o rastreamento a jusante dele, não só este evento.",
        });
      }
    }
  }

  const hasHigh = issues.some((i) => i.severity === "high");
  return {
    name: "analytics-beacon-parity",
    status: hasHigh ? "fail" : issues.length > 0 ? "warn" : "pass",
    severity: "high",
    durationMs: Date.now() - start,
    summary:
      pairsWithAnyBeacon === 0
        ? "Nenhum beacon de analytics conhecido observado em nenhum dos lados — nada a validar (ou o site usa uma ferramenta fora da lista de padrões)"
        : `${issues.length} achado(s) de analytics em ${pairsWithAnyBeacon} página(s) com tráfego de analytics`,
    issues,
  };
}

function detectedBeacons(page: PageCapture): Set<string> {
  const hits = new Set<string>();
  for (const entry of page.network as NetworkEntry[]) {
    for (const pattern of BEACON_PATTERNS) {
      if (pattern.match(entry.url)) hits.add(pattern.id);
    }
  }
  return hits;
}

function skip(start: number, summary: string): CheckResult {
  return {
    name: "analytics-beacon-parity",
    status: "skipped",
    severity: "high",
    durationMs: Date.now() - start,
    summary,
    issues: [],
  };
}
