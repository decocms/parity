import type { RawRun } from "../hub/readiness-parts.ts";
import { compared, normPath } from "../migrate/coverage.ts";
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

/**
 * What a report started and did not finish: flows that hit their own deadline
 * (`engine/flows/index.ts` seals them with one failed `flow-timeout` step and nothing else), a run
 * its watchdog cut, and the sweep's post-report probes that did not finish. They ran, so they are not "never ran", and they
 * finished nothing, so a report without findings from them is no evidence that the site is clean.
 */
export function interruptedFlows(r: RawRun): string[] {
  const out = new Set<string>();
  for (const f of Array.isArray(r.flowCaptures) ? r.flowCaptures : [])
    if ((Array.isArray(f?.steps) ? f.steps : []).some((s: RawRun) => s?.name === "flow-timeout" && s?.status !== "ok"))
      out.add(String(f.flow));
  // The watchdog cut the run (e2e.ts `interrupted`): the flows after the cut never ran.
  if (typeof r.interrupted === "string" && r.interrupted) out.add(`run interrompido (${r.interrupted})`);
  // The sweep's post-report probes (menu links, overlays, a11y) that ran out their deadline, threw,
  // or were skipped (`addProbeFindings` → `probesUnfinished`): they did not finish either.
  for (const u of Array.isArray(r.probesUnfinished) ? r.probesUnfinished : []) out.add(`sonda ${String(u?.probe)} (${String(u?.why)})`);
  return [...out];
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
 * Every page path a report shows it COMPARED. Paired runs: what the `coverage` item reads as
 * `covered` (`compared`, migrate/coverage.ts): both sides captured on every viewport of the run,
 * from the flows' captures or from `pagePairs`. Reading only `pagePairs` made the score and `cards`
 * blind to every `parity run` without `--pages` (it writes no `pagePairs`), while `coverage` read
 * the same run as covering the page: one reading said "compared", the other "never measured", and
 * a high finding on that page vanished into `unknown`. A page one flow opened on ONE side stays
 * `partial`: never compared. A pair whose candidate answered with another page (`match: false`) adds
 * no candidate half, but a flow that captured the same path on both sides still can: that run is
 * `inconclusive` (run.ts `verdictForPagePairs`), so the score reads null and `cards` reads it unjudged.
 * Single-site reports (`e2e`, `sweep`): the top-level `pages` that answered, the captures of the
 * one site they test.
 */
function runPaths(r: RawRun): Set<string> {
  const out = new Set<string>();
  if (isSingleSite(r)) {
    for (const pg of Array.isArray(r.pages) ? r.pages : []) {
      // status 0 is a page that never answered: not a capture (as `compared` reads it).
      if (typeof pg?.url === "string" && pg.url && typeof pg.status === "number" && pg.status > 0) out.add(normPath(pg.url));
    }
    return out;
  }
  for (const [path, hit] of compared([{ id: "", ...r }])) if (hit.state === "covered") out.add(path);
  return out;
}

/** Did the run compare every one of `pages`? An empty list asks nothing, so any run covers it. */
export function covers(r: RawRun, pages: readonly string[]): boolean {
  if (!pages.length) return true;
  const seen = runPaths(r);
  return pages.every((p) => seen.has(normPath(p)));
}
