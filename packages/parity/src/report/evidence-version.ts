/**
 * The evidence version a report was rendered from, so a stale report says so.
 *
 * `report.html` is rendered once (`ensureReportHtml` never overwrites it), while
 * the run folder keeps changing under it: `parity accept` rewrites report.json, a
 * replay adds captures. A reader of the old HTML sees findings the evidence no
 * longer supports, with nothing on the page to tell them. The version is the
 * newest mtime among the run's files, the rendered HTML excluded (the report is
 * not its own evidence, and writing it would otherwise make it stale at once).
 */
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const META = "parity-evidence-version";

/** Newest mtime (ms) of the run's evidence files; 0 when nothing can be read. */
export function evidenceVersion(runDir: string): number {
  let newest = 0;
  let entries: string[];
  try {
    entries = readdirSync(runDir, { recursive: true }) as string[];
  } catch {
    return 0;
  }
  for (const rel of entries) {
    // Rendered views sit at the run root (report.html, deck.html): not evidence.
    if (!rel.includes("/") && rel.endsWith(".html")) continue;
    try {
      const s = statSync(join(runDir, rel));
      if (s.isFile()) newest = Math.max(newest, Math.floor(s.mtimeMs));
    } catch {
      /* vanished mid-walk */
    }
  }
  return newest;
}

export const evidenceMeta = (runDir: string) =>
  `<meta name="${META}" content="${evidenceVersion(runDir)}"/>`;

/**
 * The served HTML, with a banner when the run's evidence is newer than the
 * version stamped at render time. A report with no stamp (rendered before this
 * existed) is left alone: there is nothing to compare, and guessing would turn
 * every old report red.
 */
export function withStaleBanner(html: string, runDir: string): string {
  const m = html.match(new RegExp(`<meta name="${META}" content="(\\d+)"`));
  if (!m) return html;
  const current = evidenceVersion(runDir);
  if (current <= Number(m[1])) return html;
  const banner = `<div class="stale-banner" role="alert" style="position:sticky;top:0;z-index:1000;padding:10px 16px;background:#f5a623;color:#111;font:600 13px/1.4 system-ui,sans-serif">Stale report: this run's evidence changed after the report was rendered (${new Date(current).toISOString()}). Delete report.html and run <code>parity report &lt;run-id&gt;</code> to re-render.</div>`;
  return html.replace(/<body([^>]*)>/, `<body$1>${banner}`);
}
