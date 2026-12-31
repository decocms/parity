import { loadPlan } from "../migrate/plan.ts";
import { loadSiteIndex } from "../migrate/site-index.ts";

/** `www.example.com` and `example.com` are one production: a candidate at either is compared with itself. */
const bare = (host: string) => host.toLowerCase().replace(/^www\./, "");

/**
 * A candidate's address as a URL to record: an absolute http(s) address and nothing else; null = not one. None of
 * production's hosts is one either, www or not: every page would be compared with itself and read as finished. Both
 * paths that record `parity.preview` without a person typing it into the state ask this: the answer to
 * "run: candidate" and the deployer's URL (`workflows.ts`).
 */
export function candidateUrl(
  answer: string | undefined,
  prod: string | undefined | Array<string | undefined>,
): string | null {
  const said = answer?.trim() ?? "";
  if (!/^https?:\/\//i.test(said) || /\s/.test(said)) return null;
  try {
    const url = new URL(said);
    const prods = (Array.isArray(prod) ? prod : [prod]).flatMap((p) =>
      p && URL.canParse(p) ? [bare(new URL(p).host)] : [],
    );
    return prods.includes(bare(url.host)) ? null : url.href;
  } catch {
    return null;
  }
}

/** Every address production is known by: the plan's, the source's, and the one the site index crawled. */
export function prodUrlsOf(
  dir: string,
  state: { source?: { prodUrl?: unknown } } | null,
): string[] {
  return [loadPlan(dir)?.url, state?.source?.prodUrl, loadSiteIndex(dir)?.prod].filter(
    (u): u is string => typeof u === "string" && !!u,
  );
}
