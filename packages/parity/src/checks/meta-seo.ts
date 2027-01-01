import { diffDom, snapshotDom } from "../diff/dom.ts";
import type { CheckResult, Issue } from "../types/schema.ts";
import type { CheckContext } from "./index.ts";
import { pairCaptures } from "./lib/pairing.ts";
import { tagManagerAbsentOnCand, tagManagerContainerIds } from "./lib/tag-manager.ts";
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

    // A JSON-LD type prod's server never sent, on a page where prod loads the tag manager and cand
    // does not, was written by a script after load, and the container is what writes those. Its
    // absence is the container's (reported by analytics-beacon-parity), not the port's: it cannot be
    // judged until the container is on cand. No recorded server HTML → nothing shows it was
    // injected, so the loss stays live, as does a type prod's server did send.
    const injected = tagManagerAbsentOnCand(pair.prod, pair.cand) && pair.prod.serverHtml
      ? injectedAndLost(
          prodSnap.meta.jsonLdTypes,
          snapshotDom(pair.prod.serverHtml).meta.jsonLdTypes,
          candSnap.meta.jsonLdTypes,
        )
      : [];
    if (injected.length > 0) {
      const d = diff.metaDelta.find((m) => m.key === "json-ld-types");
      if (d && !ignoreKeys.has(d.key)) {
        d.prod = without(prodSnap.meta.jsonLdTypes, injected).join(",");
        d.equal = d.prod === d.cand;
        issues.push({
          id: `meta-seo-json-ld-injected:${pair.key}`,
          severity: "low",
          inconclusive: true,
          category: "seo",
          page: pair.key,
          check: "meta-seo-parity",
          summary: `JSON-LD não comparado em ${pair.key}: ${[...new Set(injected)].join(", ")} não está no HTML do servidor de prod e o tag manager de prod não carrega em cand`,
          details: `Prod's server HTML does not have it, its rendered page does: a script wrote it after load, most likely the tag manager (${tagManagerContainerIds(pair.prod).join(", ")}), which the candidate does not load. Compare again with the container on the candidate; if the store's own code writes it, it is a real loss.`,
        });
      }
    }

    const divergent = diff.metaDelta.filter(
      (m) =>
        !m.equal &&
        !ignoreKeys.has(m.key) &&
        !(SELF_URL_KEYS.has(m.key) && samePathOnOwnHost(m.prod, m.cand, prodPage, candPage)) &&
        // robots on a staging host is the host's policy, not the port's — seo-deep-audit carries
        // it as inconclusive with the re-check note, so it is not repeated here as a defect.
        !(staging && m.key === "robots"),
    );
    // Prod has no value and cand declares one is cand ADDING a tag (a title/description/og:* the
    // old storefront never rendered), not a regression: nothing was lost for crawlers. Reported
    // once, low + inconclusive ("cand adds"), so it is visible but never scores. Prod set and cand
    // missing or different stays a live divergence below.
    const adds = divergent.filter((m) => !m.prod?.trim() && !!m.cand?.trim());
    const real = divergent.filter((m) => !adds.includes(m));
    if (adds.length > 0) {
      issues.push({
        id: `meta-seo-cand-adds:${pair.key}`,
        severity: "low",
        inconclusive: true,
        category: "seo",
        page: pair.key,
        check: "meta-seo-parity",
        summary: `Cand adiciona meta/SEO que prod não tem em ${pair.key} (informativo): ${adds.map((m) => m.key).join(", ")}`,
        details: adds.map((d) => `• ${d.key}\n  prod: —\n  cand: ${d.cand}`).join("\n\n"),
      });
    }
    if (real.length > 0) {
      const summary = real
        .slice(0, 5)
        .map((m) => `${m.key}`)
        .join(", ");
      issues.push({
        id: `meta-seo:${pair.key}`,
        severity: real.some((d) => d.key === "title" || d.key === "canonical")
          ? "high"
          : "medium",
        category: "seo",
        page: pair.key,
        check: "meta-seo-parity",
        summary: `Meta/SEO divergente em ${pair.key} (${real.length} key(s) com diferença): ${summary}${real.length > 5 ? "…" : ""}`,
        details: real
          .map((d) => `• ${d.key}\n  prod: ${d.prod ?? "—"}\n  cand: ${d.cand ?? "—"}`)
          .join("\n\n"),
      });
    }
  }

  return {
    name: "meta-seo-parity",
    ...(staging ? { data: { stagingHost: true, note: STAGING_NOTE } } : {}),
    // "Not compared" is never a pass; "cand adds" is a note on a page that was compared.
    status: issues.some((i) => !i.inconclusive)
      ? "fail"
      : issues.some((i) => i.id.startsWith("meta-seo-json-ld-injected:"))
        ? "warn"
        : "pass",
    severity: "high",
    durationMs: Date.now() - start,
    summary: `${issues.length} página(s) com divergência de meta/SEO`,
    issues,
  };
}

/** `types` less one occurrence of each of `gone`. */
function without(types: string[], gone: string[]): string[] {
  const left = [...types];
  for (const t of gone) {
    const i = left.indexOf(t);
    if (i >= 0) left.splice(i, 1);
  }
  return left;
}

/** The types prod's render added to its server HTML that cand lacks, one entry per occurrence. */
function injectedAndLost(rendered: string[], server: string[], cand: string[]): string[] {
  const lost = without(rendered, cand);
  // Lost occurrences the server's own HTML accounts for come first: those are the port's.
  return without(lost, without(server, cand));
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
