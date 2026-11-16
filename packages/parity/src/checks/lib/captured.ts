import type { CheckResult, Issue, PageCapture, Side } from "../../types/schema.ts";
import type { Check, CheckContext } from "../index.ts";
import { addWithheld } from "./counts.ts";
import { type PagePair, captureKey as keyOf, pairCaptures } from "./pairing.ts";

/**
 * True when the capture never got an answer: `capturePage` records `status: 0` when the navigation
 * timed out or was refused (a cold dev server, a closed context). That is "not measured", not an
 * HTTP status — comparing it with prod's 200 reads as "the candidate answers this route wrongly".
 *
 * Flow-level failures (`flow-error` / `flow-timeout` steps) produce no page at all, so they surface
 * as orphans, not as a status-0 capture; a read-failed snapshot on a page that DID answer is
 * `htmlSnapshotFailed`, handled by `withHtmlSnapshot`. Only status 0 lands here.
 */
export function isUncaptured(page: PageCapture): boolean {
  return page.status === 0;
}

export interface UncapturedPair {
  pair: PagePair;
  sides: Side[];
}

/** Pairs (same pairing as every check: last capture per key wins) where a side was never captured. */
export function uncapturedPairs(pairs: PagePair[]): UncapturedPair[] {
  const out: UncapturedPair[] = [];
  for (const pair of pairs) {
    const sides: Side[] = [];
    if (isUncaptured(pair.prod)) sides.push("prod");
    if (isUncaptured(pair.cand)) sides.push("cand");
    if (sides.length) out.push({ pair, sides });
  }
  return out;
}

export function uncapturedSummary(key: string, sides: Side[], durationMs?: number): string {
  const took = durationMs ? ` (capture gave up after ${Math.round(durationMs / 1000)}s)` : "";
  return `${key}: ${sides.join(" and ")} page was not captured${took}`;
}

/**
 * Wrap a pair-diffing check so a pair with an uncaptured side is withheld on BOTH sides and
 * reported as inconclusive. Judged as-is, the empty side is a page with no requests, no console
 * and no scripts — every difference against it is an artefact of the missing measurement. Same
 * shape as `withHtmlSnapshot`; the status is lifted off `pass` so "nothing compared" never reads
 * as a clean run.
 */
export function withCapturedPairs(check: Check): Check {
  const guarded = async (ctx: CheckContext): Promise<CheckResult> => {
    const missing = uncapturedPairs(pairCaptures(ctx.prodPages, ctx.candPages).pairs);
    if (missing.length === 0) return check(ctx);
    const skip = new Set(missing.map((m) => m.pair.key));
    const keep = (pages: PageCapture[]) => pages.filter((p) => !skip.has(keyOf(p)));
    const result = await check({
      ...ctx,
      prodPages: keep(ctx.prodPages),
      candPages: keep(ctx.candPages),
    });
    const issues: Issue[] = missing.map(({ pair, sides }) => ({
      id: `${result.name}:not-captured:${pair.key}`,
      severity: "low",
      inconclusive: true,
      category: "functional",
      page: pair.key,
      check: result.name,
      summary: `${uncapturedSummary(pair.key, sides)} — not compared by ${result.name}`,
      details:
        "The capture recorded no HTTP answer (status 0), so this check had nothing to judge on that side. Not a finding about the page: re-run it against a warm server.",
    }));
    // `missing` comes from `pairCaptures`, so every key is a real pair this check would have
    // judged; a check that does not count stays uncounted (`addWithheld`).
    return addWithheld(
      {
        ...result,
        status: result.status === "pass" ? "warn" : result.status,
        issues: [...result.issues, ...issues],
      },
      missing.length,
    );
  };
  Object.defineProperty(guarded, "name", { value: check.name });
  return guarded;
}
