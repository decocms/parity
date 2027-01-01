/**
 * Each declared row's capture at every viewport the recording of production has, cut from it: the element's HTML
 * from the recorded DOM and its picture from the recorded full-page frame, at the box the recorded box tree gives.
 * The capture of the plan step reads one viewport (the phone's); a porter building a section from that alone builds
 * the desktop from a guess.
 *
 * Written where the porter's brief reads a row's capture (`captureOf`, `hub/self-check.ts`): an entry of the capture's
 * `manifest.json` with the row's selector, its other viewports under `viewportVariants` as `--component-viewports`
 * writes them. An entry already there for the selector gains the viewports it lacks and keeps everything else.
 * A viewport the recording cannot place (no box, a frame cut short) is left out and said, never a picture of
 * another element.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import * as cheerio from "cheerio";
import type { PNG } from "pngjs";
import { goldenPage } from "../engine/golden-read.ts";
import { crop } from "../engine/golden-section.ts";
import type { LoadedRecording } from "../storage/capture-store.ts";
import type {
  ComponentViewportVariant,
  MigratedComponent,
  MigrationBundle,
} from "../types/migrate.ts";
import type { Viewport } from "../types/schema.ts";
import type { DeclaredPageInput } from "./declared-plan.ts";
import { declaredView } from "./declared-read.ts";
import type { MigrationPlan } from "./plan.ts";

const MAX_HTML = 200_000;

export interface RowCaptures {
  /** Rows given a capture, or a viewport they lacked. */
  written: string[];
  /** Per row, the viewports the recording could not place, and why. */
  skipped: Array<{ row: string; viewport: string; why: string }>;
}

export function recordRowCaptures(
  dir: string,
  plan: MigrationPlan,
  rec: LoadedRecording,
  /** The sections already read from this recording (a redo's), so the pages are not read twice. */
  read?: readonly DeclaredPageInput[],
): RowCaptures | { unavailable: string } {
  let host: string;
  try {
    host = new URL(plan.url).host;
  } catch {
    return { unavailable: "the plan names no URL" };
  }
  const runDir = join(dir, "migrate", host);
  const file = join(runDir, "manifest.json");
  const bundle: Pick<MigrationBundle, "components"> & Record<string, unknown> = existsSync(file)
    ? JSON.parse(readFileSync(file, "utf8"))
    : { url: plan.url, timestamp: new Date().toISOString(), components: [] };
  bundle.components ??= [];
  const out: RowCaptures = { written: [], skipped: [] };

  // Each row on the first page that renders it, a page opened once for all its rows.
  const rows = plan.components.filter((c) => c.nameFrom === "manifest" && c.selector && c.liveType);
  const firstPage = new Map<string, string[]>();
  for (const r of rows) {
    const p = plan.pages.find((x) =>
      x.sections?.some((s) => s.row === r.name && s.kind === "visual"),
    );
    if (p) firstPage.set(p.path, [...(firstPage.get(p.path) ?? []), r.name]);
  }
  const viewports = rec.ctx.viewports as Viewport[];
  for (const [path, names] of firstPage) {
    // One page's frames, decoded once for all its rows and let go after it.
    const frames = new Map<string, PNG>();
    const reads = viewports.flatMap((vp) => {
      const g = goldenPage(rec, path, vp);
      const html = g?.cap.html;
      const tree = g?.probe?.boxTree;
      if (!g || !html) return [];
      const v =
        read?.find((p) => p.path === path)?.views.find((x) => x.viewport === vp) ??
        declaredView(vp, html, tree?.found ? tree : null);
      return v ? [{ vp, g, v, $: cheerio.load(html) }] : [];
    });
    for (const name of names) {
      const row = plan.components.find((c) => c.name === name);
      if (!row?.selector) continue;
      const ids = [row.liveType, ...(row.aliases ?? [])];
      const dirOf = resolve(runDir, "components", `${name}-declared`);
      const per: Array<{ vp: string; html: string; shot?: string }> = [];
      for (const { vp, g, v, $ } of reads) {
        const s = v.sections.find((x) => ids.includes(x.id) && x.elements.length);
        const el = s ? $(s.selector ?? row.selector).first() : null;
        const html = el?.length ? ($.html(el) ?? "") : "";
        if (!s || !html) {
          out.skipped.push({
            row: name,
            viewport: vp,
            why: "the recorded page does not render it here",
          });
          continue;
        }
        const frame = g.probe?.side.screenshot;
        let shot: string | undefined;
        if (s.box && frame && existsSync(frame)) {
          mkdirSync(join(dirOf, vp), { recursive: true });
          const to = join(dirOf, vp, "screenshot.png");
          const bad = crop(frame, to, s.box, g.probe?.side.devicePixelRatio || 1, frames);
          if (bad) out.skipped.push({ row: name, viewport: vp, why: bad });
          else shot = to;
        } else
          out.skipped.push({
            row: name,
            viewport: vp,
            why: "the recording has no box or no frame of it",
          });
        per.push({ vp, html: html.slice(0, MAX_HTML), ...(shot ? { shot } : {}) });
      }
      const [primary, ...others] = per;
      if (!primary) continue;
      const variants: ComponentViewportVariant[] = others.map((o) => ({
        viewport: o.vp,
        html: o.html,
        ...(o.shot ? { screenshotPath: o.shot } : {}),
      }));
      const had = bundle.components.find((c) => c.selector === row.selector && !c.synthetic);
      if (had) {
        const seen = new Set([...(had.viewportVariants ?? []).map((x) => x.viewport)]);
        const add = variants.filter((x) => !seen.has(x.viewport) && x.viewport !== primary.vp);
        if (!add.length) continue;
        had.viewportVariants = [...(had.viewportVariants ?? []), ...add];
      } else {
        const $p = cheerio.load(primary.html);
        const entry: MigratedComponent = {
          role: name,
          selector: row.selector,
          html: primary.html,
          computedStyles: null,
          screenshotPath: primary.shot ?? "",
          assets: {
            images: $p("img[src]")
              .map((_, e) => $p(e).attr("src") ?? "")
              .get()
              .filter(Boolean),
            backgroundImages: [],
            fonts: [],
          },
          links: $p("a[href]")
            .map((_, e) => ({
              href: $p(e).attr("href") ?? "",
              text: $p(e).text().trim().slice(0, 80),
            }))
            .get(),
          textContent: [$p.root().text().replace(/\s+/g, " ").trim().slice(0, 2000)].filter(
            Boolean,
          ),
          tailwind: [],
          interactions: [],
          scope: row.scope === "global" ? "global" : "page",
          liveType: row.liveType,
          nameFrom: "manifest",
          ...(variants.length ? { viewportVariants: variants } : {}),
        };
        bundle.components.push(entry);
      }
      out.written.push(name);
    }
  }
  if (out.written.length) {
    mkdirSync(runDir, { recursive: true });
    writeFileSync(file, `${JSON.stringify(bundle, null, 2)}\n`, "utf8");
  }
  return out;
}
