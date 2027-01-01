/**
 * The declared sections of the plan's pages, read from what is already on disk: the recording of production
 * (`.parity/golden/`), which keeps each page's rendered DOM and the box tree of its visual pass at every viewport it
 * was recorded at. No browser, no visit to the store: a redo of the plan (`plan-redo.ts`) runs from this alone.
 *
 * A page the recording lacks, or whose DOM names no declared section, is `unread` with the reason, never a page
 * with no sections: an empty reading would make the redo drop every row of it.
 */
import * as cheerio from "cheerio";
import { goldenPage } from "../engine/golden-read.ts";
import { boxKeyOf } from "../engine/golden-section.ts";
import { platformDeclared } from "../engine/platforms/index.ts";
import type { LoadedRecording } from "../storage/capture-store.ts";
import type { Viewport } from "../types/schema.ts";
import {
  type BoxTreeNode,
  type DeclaredPageInput,
  type DeclaredView,
  boxFromTree,
} from "./declared-plan.ts";

export interface DeclaredReading {
  pages: DeclaredPageInput[];
  unread: Array<{ path: string; why: string }>;
  /** The platform whose adapter read the pages; null when none did. */
  platform: string | null;
}

/** One rendered page at one viewport: its sections and, with a box tree, where each one is. */
export function declaredView(
  viewport: string,
  html: string,
  tree?: { nodes: readonly BoxTreeNode[]; truncated?: boolean } | null,
  selectors: readonly string[] = [],
): (DeclaredView & { platform: string }) | null {
  // Parsed once for both reads when there are selectors to place: a store's page is megabytes.
  const $ = selectors.length ? cheerio.load(html) : undefined;
  const d = platformDeclared(html, $);
  if (!d) return null;
  const nodes = tree?.nodes;
  const located: NonNullable<DeclaredView["located"]> = {};
  if ($) {
    for (const sel of selectors) {
      let key: string | null = null;
      try {
        const found = $(sel);
        key = found.length === 1 ? boxKeyOf($, found.get(0)) : null;
      } catch {
        // A selector cheerio cannot read names nothing here.
      }
      located[sel] = nodes
        ? { key, box: key ? boxFromTree(nodes, [key], tree?.truncated) : null }
        : { key };
    }
  }
  // The box tree is read from `body`: its first node is the page.
  const height = nodes?.[0]?.rect.height;
  return {
    platform: d.platform,
    viewport,
    sections: d.sections.map((s) =>
      nodes
        ? { ...s, box: s.elements.length ? boxFromTree(nodes, s.elements, tree?.truncated) : null }
        : s,
    ),
    ...(height ? { height } : {}),
    ...(selectors.length ? { located } : {}),
  };
}

export function declaredFromRecording(
  rec: LoadedRecording,
  pages: ReadonlyArray<{ path: string; kind: string }>,
  /** Selectors to locate on each page besides the sections (the rows of the plan on record). */
  selectors: readonly string[] = [],
): DeclaredReading {
  const viewports = rec.ctx.viewports as Viewport[];
  const out: DeclaredReading = { pages: [], unread: [], platform: null };
  for (const p of pages) {
    const views: DeclaredView[] = [];
    let why = "the recording has no visual pass of this page";
    for (const vp of viewports) {
      const g = goldenPage(rec, p.path, vp);
      const html = g?.cap.html;
      if (!html) continue;
      const tree = g.probe?.boxTree;
      const v = declaredView(vp, html, tree?.found ? tree : null, selectors);
      if (!v) {
        why = "its recorded DOM names no section the platform declares";
        continue;
      }
      out.platform ??= v.platform;
      const { platform: _, ...view } = v;
      views.push(view);
    }
    if (views.length) out.pages.push({ path: p.path, kind: p.kind, views });
    else out.unread.push({ path: p.path, why });
  }
  return out;
}
