import type { PageCapture, Viewport } from "../../types/schema.ts";

export interface PagePair {
  prod: PageCapture;
  cand: PageCapture;
  viewport: Viewport;
  /** Logical URL key — strips host so same logical path compares */
  key: string;
}

/**
 * Pair up prod and cand captures by (pathname, viewport). Captures without a
 * matching counterpart are returned in `orphans`.
 *
 * **Last-wins for duplicates on either side.** Both prod and cand can have
 * multiple captures of the same path (e.g. homepage flow captures `/`, then
 * visual-diff capture pass captures `/` again with longer settle for
 * cleaner screenshots). Using last-wins means the most-recently-pushed
 * capture is the one used for comparison — and the visual-diff capture
 * pass deliberately pushes after the flows so its higher-quality artifact
 * is what the LLM judges against.
 *
 * Which flow capture wins for home / PLP / PDP: flows push in `--flows` order,
 * so it is the last dedicated flow (`homepage`, `plp`, `pdp`) that captured the
 * page — with all three, the `pdp` flow's, since it walks home → PLP → PDP.
 * purchase-journey no longer competes when one of them ran first on the same
 * side × viewport: it navigates without capturing and its INP lands on the
 * dedicated PDP capture (`captureOrVisit` in `engine/flows/shared.ts`). A
 * journey-only run still captures, and then its captures are the ones read.
 * Checks that take the FIRST home (`pickHome`) read the first flow's capture.
 */
export function pairCaptures(
  prod: PageCapture[],
  cand: PageCapture[],
): { pairs: PagePair[]; orphansProd: PageCapture[]; orphansCand: PageCapture[] } {
  const prodByKey = new Map<string, PageCapture>();
  for (const p of prod) prodByKey.set(captureKey(p), p);
  const candByKey = new Map<string, PageCapture>();
  for (const c of cand) candByKey.set(captureKey(c), c);

  const pairs: PagePair[] = [];
  const orphansProd: PageCapture[] = [];
  for (const [key, p] of prodByKey) {
    const c = candByKey.get(key);
    if (c) {
      pairs.push({ prod: p, cand: c, viewport: p.viewport, key });
      candByKey.delete(key);
    } else {
      orphansProd.push(p);
    }
  }
  return { pairs, orphansProd, orphansCand: [...candByKey.values()] };
}

/**
 * Pairing identity of a capture. Prefers an explicit `pairKey` so prod and cand
 * still pair when they sit at different paths (a partial migration where the
 * reference PDP isn't the ported one); falls back to the URL pathname, which is
 * the right key whenever both sides share a route.
 */
export function captureKey(c: PageCapture): string {
  const base = c.pairKey ? `${c.pairKey}::${c.viewport}` : urlPageKey(c.url, c.viewport);
  // A scenario capture of `/` must never pair with the default capture of `/` (a slow-3g cand
  // against a full-speed prod is a guaranteed "regression"). Suffix only when set: a run with no
  // scenario keeps the exact keys baselines and accept rules already match on.
  return c.scenario ? `${base}::${c.scenario}` : base;
}

/**
 * `path::viewport` for a URL that has no PageCapture — a check that fetches a URL itself. The
 * `Issue.page` field is this key, never a full URL: baselines, accept rules and the per-page
 * roll-ups all match on it, and an absolute URL (host and query included) matches none of them.
 */
export function urlPageKey(url: string, viewport: Viewport): string {
  let path = "";
  try {
    path = new URL(url).pathname || "/";
  } catch {
    path = url;
  }
  return `${path}::${viewport}`;
}
