import type { RawRun } from "../hub/readiness-parts.ts";
import { normPath } from "../migrate/coverage.ts";
import { type QaContract, looseKey, sameHost, siteKey } from "./contract.ts";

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
  /** The contract pairs `www.x` with `x`: hosts must then match exactly (see `sameHost`). */
  strict?: boolean;
}

export function qaSite(c: QaContract): QaSite {
  const prodHost = siteKey(c.prodUrl) ?? undefined;
  const candHost = siteKey(c.candUrl) ?? undefined;
  const strict = Boolean(prodHost && candHost && looseKey(prodHost) === looseKey(candHost));
  return { ...(prodHost ? { prodHost } : {}), ...(candHost ? { candHost } : {}), ...(strict ? { strict } : {}) };
}

/** A paired report (`parity run`): both sides named. Single-site reports (`e2e`, `sweep`) carry `url`. */
export const isPaired = (r: RawRun): boolean => Boolean(str(r.prodUrl) && str(r.candUrl));

/** A single-site report as `parity e2e` / `parity sweep` write it (`mode`, `url`, `allIssues`, `pages`). */
export const isSingleSite = (r: RawRun): boolean => !str(r.prodUrl) && !str(r.candUrl) && Boolean(str(r.url));

/**
 * The findings of a report, whatever command wrote it: a paired run lists them in `issues`; `e2e` and
 * `sweep` write `allIssues` (and no `issues`, no `verdict`). Null when the report holds no list.
 */
export function findingsOf(r: RawRun): RawRun[] | null {
  if (isSingleSite(r)) return Array.isArray(r.allIssues) ? r.allIssues : null;
  return Array.isArray(r.issues) ? r.issues : null;
}

/**
 * A report that measured too little to call clean. Paired: no verdict, an inconclusive one, or no
 * finding list. Single-site (no verdict exists there): no finding list, or no page captured at all
 * (a run killed before its first capture lists nothing because it saw nothing).
 */
export function unjudged(r: RawRun): boolean {
  if (isSingleSite(r)) {
    const pages = Array.isArray(r.pages) ? r.pages : [];
    return !Array.isArray(r.allIssues) || pages.length === 0;
  }
  return !r.verdict || r.verdict.status === "inconclusive" || !Array.isArray(r.issues);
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
      if (site.prodHost && !sameHost(siteKey(prod), site.prodHost, site.strict)) return false;
      if (site.candHost && !sameHost(siteKey(cand), site.candHost, site.strict)) return false;
      return true;
    }
    const url = str(r.url);
    return Boolean(url && site.candHost && sameHost(siteKey(url), site.candHost, site.strict));
  };
}

/**
 * Every page path a report shows it COMPARED. Paired runs: only the requested page pairs that were
 * measured on both sides (`pagePairs[].match`) — a page a flow happened to open on one side was never
 * compared, and counting it would let the score and `cards` pass over a page nobody paired. Single-
 * site reports (`e2e`, `sweep`): the top-level `pages`, the captures of the one site they test.
 */
function runPaths(r: RawRun): Set<string> {
  const out = new Set<string>();
  const add = (u: unknown) => {
    if (typeof u === "string" && u) out.add(normPath(u));
  };
  if (isSingleSite(r)) {
    for (const pg of Array.isArray(r.pages) ? r.pages : []) add(pg?.url);
    return out;
  }
  for (const p of Array.isArray(r.pagePairs) ? r.pagePairs : []) if (p?.match === true) add(p?.requested?.prod);
  return out;
}

/** Did the run visit every one of `pages`? An empty list asks nothing, so any run covers it. */
export function covers(r: RawRun, pages: readonly string[]): boolean {
  if (!pages.length) return true;
  const seen = runPaths(r);
  return pages.every((p) => seen.has(normPath(p)));
}
