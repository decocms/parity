import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import { discoverRuns, listRuns } from "../storage/fs.ts";
import { Viewport } from "../types/schema.ts";
import { readEvents } from "./data.ts";
import { readingsDir } from "./measure-now.ts";

/** What `visual-regression` names the diff it writes: `heatmap-<hash>-<viewport>-diff.png`. */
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
  | {
      ok: true;
      file: string;
      runId: string;
      /** When the run measured it (the report's own timestamp). */
      at: string;
      /** A fraction of the page (0.012 = 1.2%). Null when the report has none. */
      pctDiff: number | null;
      /** The run's verdict for the page: `failed` = not compared, whatever `pctDiff` says (it is written as 0). */
      verdict?: string;
      /** The candidate's commit, known only for a reading the hub asked for (its `measure-now-start`). */
      commit?: string;
    }
  | { ok: false; status: 400 | 404; error: string };

/**
 * The commit each hub reading measured, by run id. A `parity run` started elsewhere records none, and
 * none is guessed for it: the screen says "commit não conhecido" rather than borrow today's.
 */
function readingCommits(dir: string): Map<string, string> {
  const starts = new Map<unknown, string>();
  const out = new Map<string, string>();
  for (const e of readEvents(dir) as Array<Record<string, unknown>>) {
    if (e.type === "measure-now-start" && typeof e.commit === "string") starts.set(e.id, e.commit);
    const commit = e.type === "measure-now-end" && starts.get(e.id);
    if (commit && typeof e.runId === "string") out.set(e.runId, commit);
  }
  return out;
}

/**
 * The newest run that measured `page` at `viewport` and kept a diff PNG for it: the migration's runs and
 * the readings the hub took itself, by the report's timestamp. Another viewport or page is never borrowed.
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

  const t = (r: { timestamp: string }) => Date.parse(r.timestamp) || 0;
  const runs = [...discoverRuns(dir, output), ...listRuns(readingsDir(dir))].sort(
    (a, b) => t(b) - t(a),
  );
  const commits = readingCommits(dir);
  for (const run of runs) {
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
        const st = statSync(real);
        if (!real.startsWith(realpathSync(shots) + sep) || !st.isFile() || st.size > MAX_BYTES)
          continue;
        const commit = commits.get(run.id);
        return {
          ok: true,
          file: real,
          runId: run.id,
          at: run.timestamp,
          pctDiff: typeof r.pctDiff === "number" ? r.pctDiff : null,
          ...(typeof r.verdict === "string" ? { verdict: r.verdict } : {}),
          ...(commit ? { commit } : {}),
        };
      } catch {
        /* unreadable: try the next candidate */
      }
    }
  }
  return { ok: false, status: 404, error: `nothing was measured for ${page} (${vp.data})` };
}
