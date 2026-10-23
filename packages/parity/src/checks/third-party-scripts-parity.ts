import type { CheckResult, Issue, PageCapture } from "../types/schema.ts";
import type { CheckContext } from "./index.ts";
import { pairCaptures } from "./lib/pairing.ts";
import { STAGING_NOTE, isCandOnStagingHost, registrableDomain } from "./lib/staging.ts";

/**
 * Third-party script/tag parity. `network-summary-delta` already diffs
 * request COUNT/BYTES/cache-hit-rate in aggregate — it can't tell you WHICH
 * third party disappeared, only that the total shifted. A migration that
 * silently drops the GTM container, a chat widget, or a pixel is exactly the
 * kind of regression that never shows up in a screenshot and rarely gets
 * manually re-checked once the visual layout matches.
 *
 * Scope: distinct third-party ORIGINS observed in `PageCapture.network`
 * (already captured by every run — no new capture-side work). First-party
 * origins (the page's own host, its `www.`/apex variant, and known CDN
 * suffixes of the page's own host) are excluded so this doesn't flag a
 * migration's own asset CDN as a "lost" or "new" third party.
 *
 * Compared by registrable domain, not hostname: session-replay and ad vendors shard per load
 * (`a.clarity.ms` on one, `q.clarity.ms` on the next), so hostnames differ even prod-vs-prod.
 *
 * On a staging host (see `lib/staging.ts`) a vendor absent from cand is inconclusive: the loader is
 * usually in the HTML on both sides, but anti-fraud, pixels and replay only fire on the domain they
 * are licensed for. It cannot be judged until the domain points at cand.
 */
export function thirdPartyScriptsParity(ctx: CheckContext): CheckResult {
  const start = Date.now();
  if (ctx.prodPages.length === 0) {
    return skip(start, "sem baseline prod — nada para comparar (single-site)");
  }

  const { pairs } = pairCaptures(ctx.prodPages, ctx.candPages);
  const issues: Issue[] = [];
  let pairsChecked = 0;
  const staging = isCandOnStagingHost(ctx.prodPages, ctx.candPages, ctx.candIsProduction);

  for (const pair of pairs) {
    if (pair.prod.network.length === 0 && pair.cand.network.length === 0) continue;
    pairsChecked++;

    const prodOrigins = thirdPartyOrigins(pair.prod);
    const candOrigins = thirdPartyOrigins(pair.cand);

    const missing = [...prodOrigins].filter((o) => !candOrigins.has(o)).sort();
    const added = [...candOrigins].filter((o) => !prodOrigins.has(o)).sort();

    if (missing.length > 0) {
      issues.push({
        id: `3p-scripts:missing:${pair.key}`,
        // Severity dropped with inconclusive: the verdict counts severities of inconclusive issues too.
        severity: staging ? "low" : "high",
        ...(staging ? { inconclusive: true } : {}),
        category: "network",
        page: pair.key,
        check: "third-party-scripts-parity",
        summary: `${missing.length} origem(ns) de terceiro presente(s) em prod mas ausente(s) no candidato em ${pair.key}`,
        details: staging ? `${missing.join("\n")}\n\n${STAGING_NOTE}` : missing.join("\n"),
        suggestedFix:
          "Confirme se o script foi migrado deliberadamente ou se a tag (GTM, pixel, chat, avaliações, etc.) foi perdida na porta.",
      });
    }
    if (added.length > 0) {
      issues.push({
        id: `3p-scripts:added:${pair.key}`,
        severity: "low",
        category: "network",
        page: pair.key,
        check: "third-party-scripts-parity",
        summary: `${added.length} origem(ns) de terceiro nova(s) no candidato (ausente em prod) em ${pair.key}`,
        details: added.join("\n"),
        inconclusive: true,
      });
    }
  }

  const hasHigh = issues.some((i) => i.severity === "high");
  return {
    name: "third-party-scripts-parity",
    status: hasHigh ? "fail" : issues.length > 0 ? "warn" : "pass",
    severity: "high",
    durationMs: Date.now() - start,
    summary:
      pairsChecked === 0
        ? "Nenhuma página com tráfego de rede capturado"
        : `${issues.length} divergência(s) de terceiros em ${pairsChecked} página(s)`,
    issues,
  };
}

function thirdPartyOrigins(page: PageCapture): Set<string> {
  let pageHost: string;
  try {
    pageHost = new URL(page.finalUrl || page.url).hostname;
  } catch {
    return new Set();
  }
  const pageDomain = registrableDomain(pageHost);

  const origins = new Set<string>();
  for (const entry of page.network) {
    let host: string;
    try {
      host = new URL(entry.url).hostname;
    } catch {
      continue;
    }
    if (!host) continue;
    if (registrableDomain(host) === pageDomain) continue; // first-party (incl. subdomains)
    origins.add(registrableDomain(host));
  }
  return origins;
}

function skip(start: number, summary: string): CheckResult {
  return {
    name: "third-party-scripts-parity",
    status: "skipped",
    severity: "high",
    durationMs: Date.now() - start,
    summary,
    issues: [],
  };
}
