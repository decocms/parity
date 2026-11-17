import { snapshotDom } from "../../diff/dom.ts";
import type { PageCapture } from "../../types/schema.ts";
import { isLocalhost } from "../../util/localhost.ts";
import { pairCaptures } from "./pairing.ts";

/**
 * "The candidate is the same site, served on a staging host."
 *
 * The motivating run compared www.oficina.com against oficina-reserva.deco.site — the deco site the
 * production domain will point at. deco marks every non-production host `noindex, nofollow`, and
 * vendors (pixels, anti-fraud, session replay) only fire on the domain they are licensed for. So the
 * staging host reports `noindex` on every page and a dozen "missing" third parties, all of which
 * flip by themselves on the domain switch. Reported as defects they were 22 critical + 46 high from
 * one run, burying everything real.
 *
 * The signal: the two sides live on different hosts AND most of the pages prod serves as indexable
 * are `noindex` on cand. Most, not every: on oficina one mobile `/logout` capture came back with a
 * head but no robots tag while its desktop twin had it, and a flow that follows a link off-site
 * (a YouTube channel) pairs two pages that are neither side's site — "every" let either of those
 * turn eight expected noindex pages back into criticals. Most, not some: one noindexed page among
 * indexable ones is a per-page regression, not a host policy, and stays reported.
 * `--cand-is-production` turns this off for the case where cand IS the production domain and
 * noindex there would de-index the store.
 */
export function isCandOnStagingHost(
  prodPages: PageCapture[],
  candPages: PageCapture[],
  candIsProduction = false,
): boolean {
  if (candIsProduction) return false;
  // A local dev server never has the noindex signal below (it serves no robots policy at all), yet
  // it is the clearest non-production host: tracking, pixels and anti-fraud are deliberately not
  // wired there. Checked before the noindex read, which would otherwise answer "not staging".
  if (isCandOnLoopbackHost(prodPages, candPages, candIsProduction)) return true;
  const prodSite = siteHost(prodPages);
  const candSite = siteHost(candPages);
  if (!prodSite || !candSite || prodSite === candSite) return false;
  const { pairs } = pairCaptures(prodPages, candPages);
  const judged = pairs.filter(
    (p) =>
      bareHost(finalOf(p.prod)) === prodSite &&
      bareHost(finalOf(p.cand)) === candSite &&
      !isNoindex(p.prod) &&
      // A cand capture with no <head> read at all says nothing about the host's policy.
      hasHead(p.cand),
  );
  // Nothing to judge from → not staging. An empty read must not switch the leniency on.
  if (judged.length === 0) return false;
  const noindexed = judged.filter((p) => isNoindex(p.cand)).length;
  return noindexed * 2 > judged.length;
}

/**
 * Cand's site host is a loopback / local dev host and prod's is not. Narrower than staging: a
 * check that lowers a finding only because tracking is not wired on a dev server (not because the
 * host merely differs) asks this, so a real preview host keeps the full severity. Both sides local
 * is a dev-vs-dev comparison, not "cand is a stand-in for prod" — not judged here.
 */
export function isCandOnLoopbackHost(
  prodPages: PageCapture[],
  candPages: PageCapture[],
  candIsProduction = false,
): boolean {
  if (candIsProduction) return false;
  const prodSite = siteHost(prodPages);
  const candSite = siteHost(candPages);
  // No captured host on a side → nothing to judge from, so not local.
  if (!prodSite || !candSite) return false;
  return isLoopbackHost(candSite) && !isLoopbackHost(prodSite);
}

/**
 * `isLocalhost`'s set plus `*.localhost` (resolves to loopback per RFC 6761, used by dev proxies)
 * and the whole 127/8. Private LAN addresses are deliberately not included: a staging box on
 * 10.x is indistinguishable from a production origin behind a VPN.
 */
export function isLoopbackHost(host: string): boolean {
  return isLocalhost(`http://${host}/`) || host.endsWith(".localhost") || /^127\./.test(host);
}

export const STAGING_NOTE =
  "cand está num host de staging (noindex no host inteiro com prod indexável, ou dev server local) — esperado ali; reconfira depois da troca de domínio, ou rode com --cand-is-production se cand já é o domínio final.";

function hasHead(page: PageCapture): boolean {
  const { meta } = snapshotDom(page.html ?? "");
  return meta.title != null || meta.robots != null || Boolean(page.xRobotsTag);
}

function isNoindex(page: PageCapture): boolean {
  const meta = snapshotDom(page.html ?? "").meta.robots ?? "";
  return /\bnoindex\b/i.test(meta) || /\bnoindex\b/i.test(page.xRobotsTag ?? "");
}

function finalOf(page: PageCapture): string {
  return page.finalUrl || page.url;
}

/** The host most of a side's pages ended on — the site under test, not where a flow wandered off to. */
export function siteHost(pages: PageCapture[]): string | null {
  const counts = new Map<string, number>();
  for (const page of pages) {
    const host = bareHost(finalOf(page));
    if (host) counts.set(host, (counts.get(host) ?? 0) + 1);
  }
  let best: string | null = null;
  for (const [host, n] of counts) if (!best || n > (counts.get(best) ?? 0)) best = host;
  return best;
}

export function bareHost(url: string): string | null {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return null;
  }
}

/**
 * Two-label public suffixes common on the stores parity sees (`.com.br` above all). Not the public
 * suffix list — without it `loja.com.br` collapses to `com.br` and every Brazilian store becomes
 * first-party to every other. A miss on an exotic suffix only splits one vendor into two origins.
 */
const SECOND_LEVEL = new Set(["com", "net", "org", "gov", "edu", "co", "ac", "ne", "or", "go"]);

/**
 * Registrable domain (eTLD+1), heuristically: `a.clarity.ms` → `clarity.ms`,
 * `img.loja.com.br` → `loja.com.br`. Vendors shard by random subdomain per session (clarity's
 * a./q./k.), so exact hostnames differ between two loads of the same page.
 */
export function registrableDomain(hostname: string): string {
  const parts = hostname.split(".");
  if (parts.length <= 2) return hostname;
  const sld = parts[parts.length - 2]!;
  const tld = parts[parts.length - 1]!;
  const take = tld.length === 2 && SECOND_LEVEL.has(sld) ? 3 : 2;
  return parts.slice(-take).join(".");
}
