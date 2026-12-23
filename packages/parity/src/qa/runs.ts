import type { RawRun } from "../hub/readiness-parts.ts";
import { normPath } from "../migrate/coverage.ts";
import { type QaContract, siteKey } from "./contract.ts";

/**
 * Which run reports belong to the QA in `qa.json`. `parity-output/` is shared: a diagnostic run
 * against another store, a teammate's local candidate, last month's sweep of a different site all
 * land in the same `runs/`. A migration has its plan's prod host to filter by; a standalone QA has
 * only this contract, so EVERY item reads through this predicate (not only the score), or a clean
 * run of some other site would pass `cards`, `login` or `qa-sweep` here.
 */
export interface QaSite {
  /** `host[:port]` as `siteKey` writes it (qa/contract.ts): the port tells two local servers apart. */
  prodHost?: string;
  candHost?: string;
}

export function qaSite(c: QaContract): QaSite {
  const prodHost = siteKey(c.prodUrl) ?? undefined;
  const candHost = siteKey(c.candUrl) ?? undefined;
  return { ...(prodHost ? { prodHost } : {}), ...(candHost ? { candHost } : {}) };
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

/**
 * A paired report (`run`) carries `prodUrl`/`candUrl`; a single-site one (`e2e`, `sweep`) carries
 * `url` and tests it in the candidate slot. A paired run belongs when every host the contract knows
 * matches, and its two sides are different sites. A single-site run belongs only when it ran on the contract's candidate: with no candidate
 * in `qa.json` there is no telling whether a sweep exercised the candidate or the live site, and a
 * sweep of prod says nothing about the site under QA, so it is not read (the item says why).
 */
export function belongsTo(site: QaSite): (r: RawRun) => boolean {
  return (r) => {
    const prod = str(r.prodUrl);
    const cand = str(r.candUrl);
    if (prod || cand) {
      // A pair of one site against itself (prod x prod) compares nothing and says nothing about a
      // candidate, whatever qa.json names: it would pass the score with no candidate ever read.
      if (prod && cand && siteKey(prod) === siteKey(cand)) return false;
      if (!site.prodHost && !site.candHost) return false;
      if (site.prodHost && siteKey(prod) !== site.prodHost) return false;
      if (site.candHost && siteKey(cand) !== site.candHost) return false;
      return true;
    }
    const url = str(r.url);
    return Boolean(url && site.candHost && siteKey(url) === site.candHost);
  };
}

/**
 * Every page path a report shows it visited: the paired pages, the flows' captures, and (single-site
 * `e2e`/`sweep` reports) the top-level `pages`, which hold the crawl's captures.
 */
function runPaths(r: RawRun): Set<string> {
  const out = new Set<string>();
  const add = (u: unknown) => {
    if (typeof u === "string" && u) out.add(normPath(u));
  };
  for (const p of Array.isArray(r.pagePairs) ? r.pagePairs : []) add(p?.requested?.prod);
  for (const f of Array.isArray(r.flowCaptures) ? r.flowCaptures : [])
    for (const pg of Array.isArray(f?.pages) ? f.pages : []) add(pg?.url);
  for (const pg of Array.isArray(r.pages) ? r.pages : []) add(pg?.url);
  return out;
}

/** Did the run visit every one of `pages`? An empty list asks nothing, so any run covers it. */
export function covers(r: RawRun, pages: readonly string[]): boolean {
  if (!pages.length) return true;
  const seen = runPaths(r);
  return pages.every((p) => seen.has(normPath(p)));
}
