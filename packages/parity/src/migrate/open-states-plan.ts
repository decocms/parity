/**
 * What opens, in the plan: which row it belongs to, and the open capture in that row's brief.
 *
 * The rule, in this order (`placeOpening`):
 *   1. `panel`: a row whose element, in the page as recorded at load, is the opened panel (or holds it, or is inside
 *      it) IS the opening. Its load-time capture is the closed shell; the open capture is what it looks like.
 *   2. `row`: a panel that covers at least {@link BIG_SHARE} of the viewport, or holds {@link BIG_LINKS} links or more
 *      over its levels (a side menu, a minicart, a department's mega menu), is a component of its own: a row of
 *      its own, on the pages its trigger is on.
 *   3. `part`: anything smaller (a dropdown of five links), and an accordion that unfolds in place whatever its length,
 *      is part of the row that holds its trigger, and is ported
 *      with it.
 *   4. No row holds the trigger: a row of its own, as 2.
 *
 * Never an empty shell: a row whose element at load has no text, link or image is `closedEmpty` ("só aparece depois
 * de abrir" in the hub), and gets the open capture when one was recorded. Recomputed whole on every call, so a
 * re-plan or a new recording moves an opening with the evidence; a row this made that no opening backs any more,
 * and that nobody decided on, is removed.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import * as cheerio from "cheerio";
import { goldenPage } from "../engine/golden-read.ts";
import { withWriteLock } from "../hub/dir-lock.ts";
import { type LoadedRecording, loadCheckContext } from "../storage/capture-store.ts";
import type { MigratedComponent, MigrationBundle } from "../types/migrate.ts";
import type { Viewport } from "../types/schema.ts";
import {
  type OpenStatesRecord,
  type RecordedOpenView,
  type RecordedOpening,
  readOpenStates,
  readRecordedFile,
} from "./open-states.ts";
import { type MigrationPlan, type PlanComponent, loadPlan, savePlan } from "./plan.ts";

/** Share of the viewport a panel covers from which it is a component of its own. */
export const BIG_SHARE = 0.4;
/** Links (over its levels) from which a panel is a component of its own. */
export const BIG_LINKS = 20;

export type OpeningPlace = "panel" | "part" | "row";

const VIEWPORT_AREA: Record<Viewport, number> = {
  mobile: 412 * 839,
  tablet: 768 * 1024,
  desktop: 1440 * 900,
};

/** The viewport an opening is placed by: the one it opened at, the phone first (where most drawers live). */
function placingView(s: RecordedOpening): [Viewport, RecordedOpenView] | null {
  for (const vp of ["mobile", "desktop", "tablet"] as Viewport[]) {
    const v = s.views[vp];
    if (v?.status === "open") return [vp, v];
  }
  return null;
}

export function isBig(vp: Viewport, v: RecordedOpenView): boolean {
  const share = (v.box.width * v.box.height) / VIEWPORT_AREA[vp];
  return share >= BIG_SHARE || v.links.length >= BIG_LINKS;
}

type Doc = cheerio.CheerioAPI;
// biome-ignore lint/suspicious/noExplicitAny: cheerio's node type is not exported in a stable way
type Node = any;

function firstOf($: Doc, sel: string | null | undefined): Node | null {
  if (!sel) return null;
  try {
    return $(sel).get(0) ?? null;
  } catch {
    return null;
  }
}

const contains = ($: Doc, outer: Node, inner: Node) =>
  outer === inner || $(outer).find(inner).length > 0;

/** No text, link or image: what a capture of a closed drawer holds. */
export function emptyAtLoad($: Doc, el: Node): boolean {
  const $el = $(el);
  return $el.text().trim() === "" && $el.find("a[href], img").length === 0 && el.tagName !== "img";
}

/**
 * Where one opening goes. Pure over the page as recorded at load: exported for the test.
 * `rows` in plan order; the first that matches wins, so a header row beats a nav inside it for a trigger.
 */
export function placeOpening(
  $: Doc,
  vp: Viewport,
  s: RecordedOpening,
  v: RecordedOpenView,
  rows: PlanComponent[],
): { place: OpeningPlace; row: string | null } {
  const panel = firstOf($, v.panelPath);
  const trigger = firstOf($, s.triggerPath);
  if (panel) {
    // A row that also holds the trigger (the header around a mega menu) is its owner, not the panel itself.
    const same = rows.find((r) => {
      const el = firstOf($, r.selector);
      if (!el || !(contains($, el, panel) || contains($, panel, el))) return false;
      return !(trigger && contains($, el, trigger));
    });
    if (same) return { place: "panel", row: same.name };
  }
  // A column that unfolds in place by a tap (a phone footer's accordion) is long, and still its row's own content.
  const unfolds = s.kind === "megamenu" && s.action === "click";
  if (isBig(vp, v) && !unfolds) return { place: "row", row: null };
  // The innermost row that holds the trigger: the nav inside the header, when the plan lists both.
  const owners = trigger
    ? rows.filter((r) => {
        const el = firstOf($, r.selector);
        return el && contains($, el, trigger);
      })
    : [];
  const owner = owners.sort(
    (a, b) =>
      $(firstOf($, b.selector)).parents().length - $(firstOf($, a.selector)).parents().length,
  )[0];
  return owner ? { place: "part", row: owner.name } : { place: "row", row: null };
}

export interface OpeningsInPlan {
  /** Rows given an opening, as `row ← opening (place)`. */
  placed: string[];
  /** Rows made for an opening too big to be a part. */
  added: string[];
  /** Rows this made earlier that no opening backs any more, and nobody decided on. */
  removed: string[];
  /** Rows whose capture at load is empty. */
  closedEmpty: string[];
}

/**
 * Place every recorded opening in the plan (mutates `plan`). `rec` is the recording the openings were taken from:
 * the pages as recorded at load are what a row's selector is matched in.
 */
export function placeOpenings(
  plan: MigrationPlan,
  record: OpenStatesRecord,
  rec: LoadedRecording,
): OpeningsInPlan {
  const out: OpeningsInPlan = { placed: [], added: [], removed: [], closedEmpty: [] };
  const madeBefore = new Set(
    plan.components.filter((c) => c.opens?.some((o) => o.as === "row")).map((c) => c.name),
  );
  for (const c of plan.components) {
    c.opens = undefined;
    c.closedEmpty = undefined;
  }
  const docs = new Map<string, Doc | null>();
  const docOf = (page: string, vp: Viewport): Doc | null => {
    const k = `${page}::${vp}`;
    if (!docs.has(k)) {
      const html = goldenPage(rec, page, vp)?.cap.html;
      docs.set(k, html ? cheerio.load(html) : null);
    }
    return docs.get(k) ?? null;
  };
  const rows = plan.components.filter((c) => c.selector);
  const add = (row: PlanComponent, id: string, as: OpeningPlace) => {
    row.opens = [...(row.opens ?? []).filter((o) => o.id !== id), { id, as }];
    out.placed.push(`${row.name} ← ${id} (${as})`);
  };
  for (const s of record.states) {
    const at = placingView(s);
    if (!at) continue;
    const [vp, v] = at;
    const $ = docOf(v.page, vp);
    const { place, row } = $
      ? placeOpening($, vp, s, v, rows)
      : { place: "row" as const, row: null };
    if (row) {
      const r = plan.components.find((c) => c.name === row) as PlanComponent;
      add(r, s.id, place);
      continue;
    }
    // A row of its own, one per kind: the mega menu's department panels are one component, not one each.
    const name = `${s.kind}-open`;
    let r = plan.components.find((c) => c.name === name);
    if (!r) {
      const panel = $ ? firstOf($, v.panelPath) : null;
      r = {
        name,
        role: name,
        scope: s.global ? "global" : "page",
        origin: "live-only",
        status: "pending",
        file: null,
        selector: panel ? v.panelPath : null,
      };
      plan.components.push(r);
      out.added.push(name);
    }
    if (s.global) r.scope = "global";
    add(r, s.id, "row");
    for (const p of plan.pages)
      if (s.pages.includes(p.path) && !p.components?.includes(name))
        p.components = [...(p.components ?? []), name];
  }
  // Empty at load: the rows that are only a shell until something opens them.
  for (const r of rows) {
    for (const [page, vp] of [...docs.keys()].map((k) => k.split("::") as [string, Viewport])) {
      const $ = docOf(page, vp);
      const el = $ ? firstOf($, r.selector) : null;
      if (!$ || !el) continue;
      if (emptyAtLoad($, el)) {
        r.closedEmpty = true;
        out.closedEmpty.push(r.name);
      }
      break;
    }
  }
  for (const name of madeBefore) {
    const r = plan.components.find((c) => c.name === name);
    if (!r || r.opens?.length || r.status !== "pending" || r.reference || r.verified) continue;
    plan.components = plan.components.filter((c) => c !== r);
    for (const p of plan.pages) p.components = p.components?.filter((c) => c !== name);
    out.removed.push(name);
  }
  return out;
}

/** One opening as the porter's capture carries it: beside the closed capture, never instead of it. */
export interface OpenStateCapture {
  id: string;
  kind: string;
  /** How it is opened: a click or a hover on the trigger a person reads as `label`. */
  action: string;
  label: string;
  triggerSelector: string;
  /** `panel`: this component IS what opens; `part`: it opens from inside it; `row`: it is the opening. */
  as: OpeningPlace;
  viewport: Viewport;
  html: string;
  screenshotPath?: string;
  links: Array<{ href: string; text: string; level: number }>;
  levels: Array<{ label: string; links: number; screenshotPath?: string }>;
  closes: { escape: boolean | null; outside: boolean | null; focusInside: boolean | null };
}

const MAX_OPEN_HTML = 60_000;

/**
 * Write each placed opening into the capture the porter's brief reads (`manifest.json`, `captureOf`): the entry
 * of its row gains `openStates`, with pictures copied beside the row's own (a re-recording replaces the
 * recording's folder; the brief must not point into it). A row with no entry gets one, from the open capture.
 */
export function writeOpenCaptures(
  dir: string,
  plan: MigrationPlan,
  record: OpenStatesRecord,
  recordingDir: string,
): string[] {
  let host: string;
  try {
    host = new URL(plan.url).host;
  } catch {
    return [];
  }
  const runDir = join(dir, "migrate", host);
  const file = join(runDir, "manifest.json");
  const bundle: Pick<MigrationBundle, "components"> & Record<string, unknown> = existsSync(file)
    ? JSON.parse(readFileSync(file, "utf8"))
    : { url: plan.url, timestamp: new Date().toISOString(), components: [] };
  bundle.components ??= [];
  const written: string[] = [];
  const byId = new Map(record.states.map((s) => [s.id, s]));
  for (const row of plan.components) {
    const captures: OpenStateCapture[] = [];
    for (const o of row.opens ?? []) {
      const s = byId.get(o.id);
      if (!s) continue;
      for (const [vp, v] of Object.entries(s.views) as Array<
        [Viewport, RecordedOpening["views"][Viewport]]
      >) {
        if (v?.status !== "open") continue;
        const copy = (rel: string | undefined, name: string) => {
          if (!rel) return undefined;
          const from = resolve(recordingDir, rel);
          if (!existsSync(from)) return undefined;
          const to = join(runDir, "components", `${row.name}-open`, name);
          mkdirSync(join(runDir, "components", `${row.name}-open`), { recursive: true });
          copyFileSync(from, to);
          return to;
        };
        const shot = copy(v.shot, `${s.id}.${vp}.png`);
        captures.push({
          id: s.id,
          kind: s.kind,
          action: s.action,
          label: s.label,
          triggerSelector: s.selector,
          as: o.as,
          viewport: vp,
          html: (readRecordedFile(recordingDir, v.html) ?? "").slice(0, MAX_OPEN_HTML),
          ...(shot ? { screenshotPath: shot } : {}),
          links: v.links,
          levels: v.levels.map((l, i) => {
            const ls = copy(l.shot, `${s.id}.${vp}-l${i + 1}.png`);
            return { label: l.label, links: l.links.length, ...(ls ? { screenshotPath: ls } : {}) };
          }),
          closes: {
            escape: v.facts.escapeCloses,
            outside: v.facts.outsideCloses,
            focusInside: v.facts.focusInside,
          },
        });
      }
    }
    const entry =
      bundle.components.find((c) => row.selector && c.selector === row.selector && !c.synthetic) ??
      bundle.components.find((c) => c.role === row.name && !c.synthetic);
    const had = entry as (MigratedComponent & { openStates?: OpenStateCapture[] }) | undefined;
    if (!captures.length) {
      if (had?.openStates) {
        had.openStates = undefined;
        written.push(row.name);
      }
      continue;
    }
    if (had) had.openStates = captures;
    else {
      const first = captures[0] as OpenStateCapture;
      const $ = cheerio.load(first.html);
      bundle.components.push({
        role: row.name,
        selector: row.selector ?? "",
        html: first.html,
        computedStyles: null,
        screenshotPath: first.screenshotPath ?? "",
        assets: {
          images: $("img[src]")
            .map((_, e) => $(e).attr("src") ?? "")
            .get()
            .filter(Boolean),
          backgroundImages: [],
          fonts: [],
        },
        links: first.links.map((l) => ({ href: l.href, text: l.text })),
        textContent: [$.root().text().replace(/\s+/g, " ").trim().slice(0, 2000)].filter(Boolean),
        tailwind: [],
        interactions: [],
        scope: row.scope === "global" ? "global" : "page",
        openStates: captures,
      } as MigratedComponent);
    }
    written.push(row.name);
  }
  if (written.length) {
    mkdirSync(runDir, { recursive: true });
    writeFileSync(file, `${JSON.stringify(bundle, null, 2)}\n`, "utf8");
  }
  return written;
}

/** The porter's brief line for a row with openings, or undefined. */
export function openStatesFact(row: PlanComponent): string | undefined {
  if (!row.opens?.length) {
    return row.closedEmpty
      ? "its capture at load is empty (no text, link or image) and no opening of it was recorded: it only shows after something opens it. Find what opens it on the live page before porting a shell."
      : undefined;
  }
  const said = row.opens.map((o) => `${o.id} (${o.as})`).join(", ");
  return `${row.opens.length} opening(s) recorded OPEN: ${said}. The capture's \`openStates\` holds each one open (HTML, picture, links in order, second levels, whether Escape or a click outside closes it), beside the closed capture. Port the open state too: a closed shell alone is not the component.`;
}

/**
 * Place the recording's openings in the plan on disk and write their captures for the porter. Under the write
 * lock, with the plan read again inside it: the run loop writes the same file. Null when the recording holds no
 * openings (not recorded), or there is no plan.
 */
export function applyOpenStates(
  dir: string,
  recordingDir: string = join(dir, "golden"),
): (OpeningsInPlan & { captures: string[] }) | null {
  const record = readOpenStates(recordingDir);
  if (!record || !loadPlan(dir)) return null;
  let rec: LoadedRecording;
  try {
    rec = loadCheckContext(recordingDir);
  } catch {
    return null;
  }
  return withWriteLock(dir, () => {
    const plan = loadPlan(dir);
    if (!plan) return null;
    const placed = placeOpenings(plan, record, rec);
    savePlan(dir, plan);
    return { ...placed, captures: writeOpenCaptures(dir, plan, record, recordingDir) };
  });
}
