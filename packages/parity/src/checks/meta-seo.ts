import { diffDom, snapshotDom } from "../diff/dom.ts";
import type { CheckResult, Issue } from "../types/schema.ts";
import type { CheckContext } from "./index.ts";
import { pairCaptures } from "./lib/pairing.ts";
import { STAGING_NOTE, bareHost, isCandOnStagingHost } from "./lib/staging.ts";

/** Keys whose value is a URL of the page itself — compared by path when each side names its own host. */
const SELF_URL_KEYS = new Set(["canonical", "og:url"]);

export function metaSeoParity(ctx: CheckContext): CheckResult {
  const start = Date.now();
  const { pairs } = pairCaptures(ctx.prodPages, ctx.candPages);
  const ignoreKeys = new Set(ctx.ignore.ignoreMetaKeys);
  const issues: Issue[] = [];
  const staging = isCandOnStagingHost(ctx.prodPages, ctx.candPages, ctx.candIsProduction);

  for (const pair of pairs) {
    const prodSnap = snapshotDom(pair.prod.html ?? "");
    const candSnap = snapshotDom(pair.cand.html ?? "");
    const diff = diffDom(prodSnap, candSnap);
    const prodPage = pair.prod.finalUrl || pair.prod.url;
    const candPage = pair.cand.finalUrl || pair.cand.url;

    const divergent = diff.metaDelta.filter(
      (m) =>
        !m.equal &&
        !ignoreKeys.has(m.key) &&
        !(SELF_URL_KEYS.has(m.key) && samePathOnOwnHost(m.prod, m.cand, prodPage, candPage)) &&
        // robots on a staging host is the host's policy, not the port's — seo-deep-audit carries
        // it as inconclusive with the re-check note, so it is not repeated here as a defect.
        !(staging && m.key === "robots"),
    );
    if (divergent.length > 0) {
      const summary = divergent
        .slice(0, 5)
        .map((m) => `${m.key}`)
        .join(", ");
      issues.push({
        id: `meta-seo:${pair.key}`,
        severity: divergent.some((d) => d.key === "title" || d.key === "canonical")
          ? "high"
          : "medium",
        category: "seo",
        page: pair.key,
        check: "meta-seo-parity",
        summary: `Meta/SEO divergente em ${pair.key} (${divergent.length} key(s) com diferença): ${summary}${divergent.length > 5 ? "…" : ""}`,
        details: divergent
          .map((d) => `• ${d.key}\n  prod: ${d.prod ?? "—"}\n  cand: ${d.cand ?? "—"}`)
          .join("\n\n"),
      });
    }
  }

  return {
    name: "meta-seo-parity",
    ...(staging ? { data: { stagingHost: true, note: STAGING_NOTE } } : {}),
    status: issues.length > 0 ? "fail" : "pass",
    severity: "high",
    durationMs: Date.now() - start,
    summary: `${issues.length} página(s) com divergência de meta/SEO`,
    issues,
  };
}

/**
 * A canonical/og:url that names its own side's host and the same path on both sides is parity, not
 * divergence: `https://www.loja.com/x/p` vs `https://loja.deco.site/x/p` is the same declaration
 * made on two hosts. Anything else still differs — cand pointing at prod's host (or prod at cand's),
 * a different path, or home from an inner page.
 */
function samePathOnOwnHost(
  prodVal: string | null,
  candVal: string | null,
  prodPage: string,
  candPage: string,
): boolean {
  if (!prodVal || !candVal) return false;
  try {
    const p = new URL(prodVal, prodPage);
    const c = new URL(candVal, candPage);
    if (bareHost(p.href) !== bareHost(prodPage) || bareHost(c.href) !== bareHost(candPage))
      return false;
    return p.pathname === c.pathname && p.search === c.search;
  } catch {
    return false;
  }
}
