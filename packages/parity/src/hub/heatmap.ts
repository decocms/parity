import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import { discoverRuns } from "../storage/fs.ts";
import { Viewport } from "../types/schema.ts";

/** What `visual-regression` names the diff it writes: `heatmap-<hash>-<label>-diff.png`. */
const DIFF_NAME = /^heatmap-[\w.-]+-diff\.png$/;
/** A diff PNG of a full-page capture is a few MB; this only stops a pathological file. */
const MAX_BYTES = 40 * 1024 * 1024;

/**
 * A page as the query gives it → the form `pagePath` is compared in: a path (never a URL), no
 * query or hash, no trailing slash except the root. Null = not a page path at all.
 */
export function normalizePage(raw: string | null | undefined): string | null {
  if (!raw || raw.length > 512) return null;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control characters is the point
  if (/[\u0000-\u001f\u007f\\]/.test(raw)) return null;
  const path = raw.split(/[?#]/)[0] ?? "";
  if (!path.startsWith("/") || path.startsWith("//")) return null;
  const trimmed = path.replace(/\/+$/, "");
  return trimmed === "" ? "/" : trimmed;
}

export type HeatmapLookup =
  | { ok: true; file: string; runId: string; pctDiff: number }
  | { ok: false; status: 400 | 404; error: string };

/**
 * The newest run that measured `page` at `viewport` and kept a diff PNG for it.
 *
 * The file served is never the path stored in `report.json`: that value was written by whatever
 * produced the report and may be absolute, relative to a cwd that is gone, or edited. Only its
 * basename is used, and only when it has the shape the check writes, joined onto THAT run's own
 * `screenshots/` directory — so no query or report content can reach a file outside it.
 */
export function findHeatmap(
  dir: string,
  output: string,
  pageParam: string | null,
  viewportParam: string | null,
): HeatmapLookup {
  const page = normalizePage(pageParam);
  if (!page)
    return {
      ok: false,
      status: 400,
      error: "page must be a path starting with / (no query, hash or //)",
    };
  const vp = Viewport.safeParse(viewportParam);
  if (!vp.success)
    return {
      ok: false,
      status: 400,
      error: `viewport must be one of ${Viewport.options.join(", ")}`,
    };

  for (const run of discoverRuns(dir, output)) {
    let results: unknown;
    try {
      results = (
        JSON.parse(readFileSync(run.reportPath, "utf8")) as { visualDiff?: { results?: unknown } }
      ).visualDiff?.results;
    } catch {
      continue; // a torn report is not a reason to hide an older run's heatmap
    }
    if (!Array.isArray(results)) continue;
    for (const r of results as Record<string, unknown>[]) {
      if (
        r.viewport !== vp.data ||
        typeof r.heatmapPath !== "string" ||
        typeof r.pagePath !== "string"
      )
        continue;
      if (normalizePage(r.pagePath) !== page) continue;
      const name = basename(r.heatmapPath.replace(/\\/g, "/"));
      if (!DIFF_NAME.test(name)) continue;
      const shots = join(dirname(run.reportPath), "screenshots");
      const file = join(shots, name);
      try {
        if (!existsSync(file)) continue;
        // A symlink inside screenshots/ must not lead out of it.
        const real = realpathSync(file);
        if (
          !real.startsWith(realpathSync(shots) + sep) ||
          !statSync(real).isFile() ||
          statSync(real).size > MAX_BYTES
        )
          continue;
        return {
          ok: true,
          file: real,
          runId: run.id,
          pctDiff: typeof r.pctDiff === "number" ? r.pctDiff : 0,
        };
      } catch {
        /* unreadable: try the next candidate */
      }
    }
  }
  return {
    ok: false,
    status: 404,
    error: `no heatmap for ${page} (${vp.data}): run parity run/heatmap on this page first`,
  };
}
