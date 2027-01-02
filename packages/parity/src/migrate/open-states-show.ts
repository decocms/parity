/**
 * `parity open-states show`: one recorded opening, in the form a porter builds from (#908).
 *
 * The recording already holds everything about an opening (`open-states.ts`): its HTML, its box tree, its picture,
 * its links by level, how it closes. What it does not do is hand them over readably: a porter of a side menu wrote
 * Python over the box tree and the HTML, and grepped every stylesheet for the classes it saw, over several turns.
 * Measured on one such task, that raw reading was a third of all its tool output. This reads the same files once
 * and prints what a port needs, bounded, saying what each bound left out and how to narrow it.
 *
 * Read-only and offline: the recording, and the stylesheets the porting step already cached
 * (`briefs/facts/cache`, `port-facts.ts`). A stylesheet neither holds is named as not read, never silently skipped.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import * as cheerio from "cheerio";
import { type BoxNode, NON_RENDERED } from "../engine/box-tree.ts";
import { VIEWPORT_PRESETS } from "../engine/browser.ts";
import { goldenPage } from "../engine/golden-read.ts";
import { loadGolden } from "../engine/golden.ts";
import {
  type PortFacts,
  SheetCache,
  matchable,
  mediaAppliesAt,
  parseCss,
  splitList,
  stylesComponent,
} from "../hub/port-facts.ts";
import type { Viewport } from "../types/schema.ts";
import {
  OPEN_STATES_FILE,
  type RecordedOpenView,
  type RecordedOpening,
  readOpenStates,
  readRecordedFile,
  readRecordedTree,
} from "./open-states.ts";

/** Bounds of what is printed. Each one, when it cuts, is said with the way to narrow. */
export const SHOW_BOUNDS = {
  outlineLines: 140,
  /** Items listed under a group of equal siblings. */
  groupItems: 40,
  links: 120,
  linksPerLevel: 30,
  cssRules: 50,
  cssChars: 7_000,
  unruledClasses: 20,
};

export interface ShowInput {
  /** The recording (`<target>/.parity/golden`). */
  recordingDir: string;
  /** `<target>/.parity`: its `briefs/facts/cache` holds production's stylesheets when the porting step read them. */
  parityDir?: string;
  id: string;
  viewport?: Viewport;
  /** A box-tree key, a node number (`#42`) or a text inside the panel: narrows the outline and the CSS to it. */
  within?: string;
}

export interface OutlineRow {
  /** Index in the box tree: `--within #n` narrows to it. */
  n: number;
  depth: number;
  tag: string;
  classes: string[];
  text?: string;
  href?: string;
  rect: { x: number; y: number; width: number; height: number };
  styles: string;
  /** Equal siblings shown once: how many, and each one's text and href. */
  count?: number;
  items?: Array<{ text: string; href?: string }>;
}

export interface CssRuleOut {
  /** The at-rules around it, outermost first (`@media (min-width: 1024px)`). */
  media: string[];
  /** Viewports the at-rule chain holds at; null = not judged (a condition other than width). */
  at: Viewport[] | null;
  selector: string;
  body: string;
  /** Elements in the panel (or `--within`) it matches as recorded; 0 = a state or an ancestor outside it. */
  matches: number;
}

export interface ShowData {
  id: string;
  kind: string;
  label: string;
  viewport: Viewport;
  page: string;
  global: boolean;
  pagesSeen: number;
  opens: { action: string; trigger: string; selector: string };
  closes: { escape: boolean | null; outside: boolean | null; focusInside: boolean | null };
  emptyWhenClosed: boolean;
  panel: { x: number; y: number; width: number; height: number };
  screen: { width: number; height: number };
  shot: string | null;
  otherViews: string[];
  within: string | null;
  outline: OutlineRow[];
  links: Array<{ text: string; href: string }>;
  levels: Array<{ label: string; links: Array<{ text: string; href: string }> }>;
  css: {
    rules: CssRuleOut[];
    sheets: { read: number; notRead: string[] };
    unruledClasses: string[];
  };
  /** What a bound left out, each with how to narrow. */
  cut: string[];
  raw: { html: string; boxTree: string | null; chars: number };
}

export type ShowResult =
  | { ok: true; data: ShowData; text: string }
  | { ok: false; error: string; recorded: string[] };

/** Each recorded opening with where it opened: what an error lists, so the next call names a real one. */
function recordedList(states: RecordedOpening[]): string[] {
  return states.map((s) => {
    const open = Object.entries(s.views)
      .filter(([, v]) => v?.status === "open")
      .map(([vp]) => vp);
    return `${s.id} (${s.kind} "${s.label}"; open at ${open.join(", ") || "no viewport"})`;
  });
}

export function showOpening(i: ShowInput): ShowResult {
  const record = readOpenStates(i.recordingDir);
  if (!record)
    return {
      ok: false,
      error: `${i.recordingDir} has no ${OPEN_STATES_FILE}: open states were not recorded (\`parity open-states record\`)`,
      recorded: [],
    };
  const recorded = recordedList(record.states);
  const s = record.states.find((x) => x.id === i.id);
  if (!s) return { ok: false, error: `"${i.id}" is not a recorded opening`, recorded };
  const order: Viewport[] = i.viewport ? [i.viewport] : ["mobile", "desktop", "tablet"];
  const vp = order.find((v) => s.views[v]?.status === "open");
  if (!vp) {
    const v = i.viewport ? s.views[i.viewport] : undefined;
    const why = !i.viewport
      ? "it did not open at any viewport"
      : !v
        ? `its trigger is not visible at ${i.viewport}`
        : v.status === "open"
          ? ""
          : `at ${i.viewport} it ${v.status === "navigates" ? "leaves the page" : "did not open"}: ${v.why}`;
    return { ok: false, error: `${s.id}: ${why}`, recorded };
  }
  const v = s.views[vp] as RecordedOpenView;
  const html = readRecordedFile(i.recordingDir, v.html);
  if (!html)
    return { ok: false, error: `${s.id} at ${vp}: its HTML (${v.html}) is not on disk`, recorded };
  const tree = readRecordedTree(i.recordingDir, v) ?? [];
  const built = buildOutline(html, tree, i.within);
  if ("error" in built) return { ok: false, error: `${s.id} at ${vp}: ${built.error}`, recorded };

  const cut: string[] = [...built.cut];
  const narrow = i.within ? null : "--within <text or #n> narrows to one part";
  if (!tree.length)
    cut.push("the box tree was not recorded: no sizes or styles, only the markup's order");
  else if (tree.length >= 300)
    cut.push(
      "the box tree was capped at 300 nodes when it was recorded: deeper nodes have no size",
    );

  // Links: level 1 in order, then each second level; `--within` a level's label keeps that level only.
  const w = i.within?.trim().toLowerCase();
  const levelHit = w ? v.levels.filter((l) => l.label.trim().toLowerCase() === w) : [];
  const first = levelHit.length ? [] : v.links.filter((l) => l.level === 1);
  const levels = levelHit.length ? levelHit : v.levels;
  let budget = SHOW_BOUNDS.links;
  const take = <T>(xs: T[], cap: number): T[] => {
    const n = Math.max(0, Math.min(cap, budget));
    budget -= Math.min(n, xs.length);
    return xs.slice(0, n);
  };
  const links = take(first, SHOW_BOUNDS.links).map(({ text, href }) => ({ text, href }));
  if (links.length < first.length)
    cut.push(`${first.length - links.length} first-level link(s) not listed`);
  const levelsOut = levels.map((l) => {
    const got = take(l.links, SHOW_BOUNDS.linksPerLevel).map(({ text, href }) => ({ text, href }));
    if (got.length < l.links.length)
      cut.push(
        `${l.links.length - got.length} link(s) of the level "${l.label}" not listed (--within "${l.label}" lists it alone)`,
      );
    return { label: l.label, links: got };
  });

  const css = cssFor(i, v, vp, built.scopeHtml, html);
  cut.push(...css.cut);
  if (built.cutLines && narrow)
    cut.push(`${built.cutLines} outline line(s) past the cap: ${narrow}`);
  else if (built.cutLines) cut.push(`${built.cutLines} outline line(s) past the cap`);

  const size = VIEWPORT_PRESETS[vp].viewport ?? { width: 0, height: 0 };
  const data: ShowData = {
    id: s.id,
    kind: s.kind,
    label: s.label,
    viewport: vp,
    page: v.page,
    global: s.global,
    pagesSeen: s.pages.length,
    opens: { action: s.action, trigger: s.label, selector: s.selector },
    closes: {
      escape: v.facts.escapeCloses,
      outside: v.facts.outsideCloses,
      focusInside: v.facts.focusInside,
    },
    emptyWhenClosed: v.emptyWhenClosed,
    panel: roundRect(v.box),
    screen: { width: size.width, height: size.height },
    shot: v.shot ? resolve(i.recordingDir, v.shot) : null,
    otherViews: Object.entries(s.views)
      .filter(([x]) => x !== vp)
      .map(([x, o]) =>
        o?.status === "open"
          ? `${x}: open (--viewport ${x})`
          : `${x}: ${o?.status === "navigates" ? "leaves the page" : "did not open"} (${o?.why})`,
      ),
    within: built.within,
    outline: built.rows,
    links,
    levels: levelsOut,
    css: { rules: css.rules, sheets: css.sheets, unruledClasses: css.unruled },
    cut,
    raw: {
      html: resolve(i.recordingDir, v.html),
      boxTree: v.boxTree ? resolve(i.recordingDir, v.boxTree) : null,
      chars: html.length + (readRecordedFile(i.recordingDir, v.boxTree)?.length ?? 0) + css.chars,
    },
  };
  return { ok: true, data, text: render(data) };
}

// ---- the outline -------------------------------------------------------------------------------

// biome-ignore lint/suspicious/noExplicitAny: cheerio's node type is not exported in a stable way
type El = any;

const LEAF = new Set([
  "a",
  "button",
  "img",
  "svg",
  "input",
  "select",
  "textarea",
  "video",
  "iframe",
]);
/** Tags whose insides are drawing, not content: shown as one element. */
const OPAQUE = new Set(["svg", "picture", "video", "iframe", "select"]);

/** The panel's HTML by box-tree key: the same walk `readBoxTree` makes (per-tag index, non-rendered tags skipped). */
function keyed($: cheerio.CheerioAPI): Map<string, El> {
  const out = new Map<string, El>();
  const root = $.root().children().get(0);
  if (!root) return out;
  const skip = new Set(NON_RENDERED);
  const walk = (el: El, path: string) => {
    out.set(path, el);
    const per: Record<string, number> = {};
    for (const c of $(el).children().toArray() as El[]) {
      const t = String(c.tagName).toLowerCase();
      if (skip.has(t)) continue;
      const k = per[t] ?? 0;
      per[t] = k + 1;
      walk(c, `${path}>${t}[${k}]`);
    }
  };
  walk(root, String(root.tagName).toLowerCase());
  return out;
}

const ownText = (el: El): string =>
  ((el?.children ?? []) as El[])
    .filter((c) => c.type === "text")
    .map((c) => c.data as string)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const px = (v: string | undefined) => Number.parseFloat(v ?? "0") || 0;
const roundRect = (r: { x: number; y: number; width: number; height: number }) => ({
  x: Math.round(r.x),
  y: Math.round(r.y),
  width: Math.round(r.width),
  height: Math.round(r.height),
});

/** `rgb(255, 255, 255)` → `#ffffff`: a third of the characters, the same color. */
function color(c: string): string {
  const m = /^rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)$/.exec(c.trim());
  if (!m) return c;
  if (m[4] !== undefined && Number(m[4]) < 1) return `rgba(${m[1]},${m[2]},${m[3]},${m[4]})`;
  return `#${[m[1], m[2], m[3]].map((x) => Number(x).toString(16).padStart(2, "0")).join("")}`;
}

/** Four longhands as one shorthand, or nothing when all are zero. */
function four(s: Record<string, string>, name: string, keys: string[]): string | null {
  const vals = keys.map((k) => s[k] ?? "0px");
  if (vals.every((x) => px(x) === 0)) return null;
  const [t, r, b, l] = vals;
  const short =
    t === r && r === b && b === l
      ? `${t}`
      : t === b && r === l
        ? `${t} ${r}`
        : r === l
          ? `${t} ${r} ${b}`
          : vals.join(" ");
  return `${name}:${short}`;
}

const SIDES = ["top", "right", "bottom", "left"];
const CORNERS = ["top-left", "top-right", "bottom-right", "bottom-left"];
/** Inherited properties: shown only where they change from the parent, or at the panel's root. */
const INHERITED = [
  "font-size",
  "font-weight",
  "line-height",
  "letter-spacing",
  "text-align",
  "text-transform",
  "white-space",
  "color",
];
/** The initial value of each property that is not inherited: a value equal to it says nothing. */
const INITIAL: Record<string, string> = {
  position: "static",
  "flex-wrap": "nowrap",
  "align-self": "auto",
  "object-fit": "fill",
  "object-position": "50% 50%",
  overflow: "visible",
  opacity: "1",
  "z-index": "auto",
  transform: "none",
  "backdrop-filter": "none",
  "background-color": "rgba(0, 0, 0, 0)",
};
/** At the root the inherited ones are compared with the page's defaults, not a parent the tree does not hold. */
const ROOT_DEFAULT: Record<string, string> = {
  "letter-spacing": "normal",
  "text-align": "start",
  "text-transform": "none",
  "white-space": "normal",
};
const FLEX_KEYS: Record<string, string> = {
  "flex-direction": "row",
  "justify-content": "normal",
  "align-items": "normal",
  gap: "normal",
  "grid-template-columns": "none",
  "grid-template-rows": "none",
};

/** Only what a port has to set: not the initial value, not what the parent already passes down. */
export function styleDelta(s: Record<string, string>, parent?: Record<string, string>): string {
  const out: string[] = [];
  const d = s.display ?? "";
  const layout = /flex|grid/.test(d);
  if (layout || d === "none" || d === "contents") out.push(`display:${d}`);
  if (layout)
    for (const [k, init] of Object.entries(FLEX_KEYS))
      if (s[k] && s[k] !== init) out.push(`${k}:${s[k]}`);
  for (const [k, init] of Object.entries(INITIAL)) {
    const val = s[k];
    if (!val || val === init) continue;
    out.push(
      `${k === "background-color" ? "background" : k}:${k.endsWith("color") ? color(val) : val}`,
    );
  }
  for (const [name, prop] of [
    ["margin", "margin"],
    ["padding", "padding"],
  ] as const) {
    const x = four(
      s,
      name,
      SIDES.map((d) => `${prop}-${d}`),
    );
    if (x) out.push(x);
  }
  const bw = four(
    s,
    "border-width",
    SIDES.map((d) => `border-${d}-width`),
  );
  if (bw) out.push(bw);
  const br = four(
    s,
    "border-radius",
    CORNERS.map((c) => `border-${c}-radius`),
  );
  if (br) out.push(br);
  for (const k of INHERITED) {
    const val = s[k];
    if (!val) continue;
    const from = parent ? parent[k] : ROOT_DEFAULT[k];
    if (val === from) continue;
    out.push(`${k}:${k === "color" ? color(val) : val}`);
  }
  return out.join("; ");
}

interface Built {
  rows: OutlineRow[];
  cut: string[];
  cutLines: number;
  within: string | null;
  /** The HTML the CSS is matched against: the panel, or the part `--within` named. */
  scopeHtml: string;
}

interface TNode {
  n: number;
  box: BoxNode;
  el: El | undefined;
  kids: TNode[];
  parent: TNode | null;
}

/** The outline of the panel (or of the part `--within` names). Pure over the two recorded files: exported for the test. */
export function buildOutline(
  html: string,
  tree: BoxNode[],
  within?: string,
): Built | { error: string } {
  const $ = cheerio.load(html, null, false);
  const byKey = keyed($);
  const nodes: TNode[] = tree.map((box, n) => ({
    n,
    box,
    el: byKey.get(box.key),
    kids: [],
    parent: null,
  }));
  const at = new Map(nodes.map((t) => [t.box.key, t]));
  for (const t of nodes) {
    const p = at.get(t.box.key.slice(0, t.box.key.lastIndexOf(">")));
    if (p && p !== t) {
      t.parent = p;
      p.kids.push(t);
    }
  }
  let root = nodes[0];
  let withinSaid: string | null = null;
  if (within && root) {
    const w = within.trim();
    const num = /^#?(\d+)$/.exec(w);
    const lower = w.toLowerCase();
    const textOf = (t: TNode) =>
      (ownText(t.el) || t.el?.attribs?.["aria-label"] || "").toLowerCase();
    const hit = num
      ? nodes[Number(num[1])]
      : (at.get(w) ??
        nodes.find((t) => textOf(t) === lower) ??
        nodes.find((t) => textOf(t).includes(lower)));
    if (!hit)
      return {
        error: `--within "${within}" matches no box-tree key, node number or text in the panel`,
      };
    // A text names the element that carries it; what a porter wants is the part it heads: its parent.
    root = !num && !at.has(w) && !hit.kids.length && hit.parent ? hit.parent : hit;
    withinSaid = `#${root.n} ${root.box.key}`;
  }
  if (!root) {
    // No box tree: the outline is the markup's order alone, said in `cut`.
    const rows: OutlineRow[] = [];
    const rootEl = $.root().children().get(0);
    return {
      rows,
      cut: [],
      cutLines: 0,
      within: null,
      scopeHtml: rootEl ? ($.html(rootEl) ?? html) : html,
    };
  }

  const shown = (t: TNode): boolean => t.box.rect.width > 0 && t.box.rect.height > 0;
  const matters = (t: TNode): boolean => {
    if (t === root) return true;
    const tag = t.box.tag;
    if (LEAF.has(tag) || tag === "picture" || tag === "label") return true;
    if (ownText(t.el)) return true;
    const s = t.box.styles;
    if ((s["background-color"] ?? INITIAL["background-color"]) !== INITIAL["background-color"])
      return true;
    if (SIDES.some((d) => px(s[`border-${d}-width`]) > 0)) return true;
    if ((s["backdrop-filter"] ?? "none") !== "none") return true;
    // A flex or grid row of several things is the layout a port has to reproduce.
    return /flex|grid/.test(s.display ?? "") && t.kids.filter(shown).length > 1;
  };
  let hidden = 0;
  /** The children an outline shows under `t`: wrappers that carry nothing are looked through. */
  const visibleKids = (t: TNode): TNode[] => {
    if (OPAQUE.has(t.box.tag)) return [];
    const out: TNode[] = [];
    for (const k of t.kids) {
      if (!shown(k)) {
        hidden++;
        continue;
      }
      if (matters(k)) out.push(k);
      else out.push(...visibleKids(k));
    }
    return out;
  };
  const rowOf = (t: TNode, depth: number): OutlineRow => {
    const el = t.el;
    const text =
      ownText(el) ||
      el?.attribs?.alt ||
      el?.attribs?.["aria-label"] ||
      el?.attribs?.placeholder ||
      (LEAF.has(t.box.tag) ? (t.box.text ?? "") : "");
    const href = el?.attribs?.href;
    const cls = String(el?.attribs?.class ?? "")
      .split(/\s+/)
      .filter(Boolean);
    const src = el?.attribs?.src;
    return {
      n: t.n,
      depth,
      tag:
        t.box.tag === "input" && el?.attribs?.type ? `input[type=${el.attribs.type}]` : t.box.tag,
      classes: cls,
      ...(text ? { text: clip(text, 60) } : src ? { text: `src ${clip(src, 70)}` } : {}),
      ...(href ? { href: clip(href, 90) } : {}),
      rect: roundRect(t.box.rect),
      styles: styleDelta(t.box.styles, t === root && !within ? undefined : t.parent?.box.styles),
    };
  };
  /** What makes two siblings "the same": tag, classes, styles and shape, not their text or where they sit. */
  const sigMemo = new Map<TNode, string>();
  const sig = (t: TNode): string => {
    const got = sigMemo.get(t);
    if (got !== undefined) return got;
    const r = rowOf(t, 0);
    const out = `${r.tag}.${r.classes.join(".")}{${r.styles}}(${visibleKids(t).map(sig).join(",")})`;
    sigMemo.set(t, out);
    return out;
  };
  const firstLink = (t: TNode): { text: string; href?: string } => {
    const el = t.el;
    const a = el ? (el.tagName === "a" ? $(el) : $(el).find("a[href]").first()) : null;
    const text = clip(($(el).text() ?? "").replace(/\s+/g, " ").trim() || (t.box.text ?? ""), 60);
    const href = a?.attr("href");
    return { text, ...(href ? { href: clip(href, 90) } : {}) };
  };

  const rows: OutlineRow[] = [];
  let cutLines = 0;
  const cut: string[] = [];
  const emit = (t: TNode, depth: number) => {
    if (rows.length >= SHOW_BOUNDS.outlineLines) {
      cutLines++;
      return;
    }
    rows.push(rowOf(t, depth));
    const kids = visibleKids(t);
    for (let k = 0; k < kids.length; ) {
      const here = kids[k] as TNode;
      let end = k + 1;
      while (end < kids.length && sig(kids[end] as TNode) === sig(here)) end++;
      const run = kids.slice(k, end);
      if (run.length > 2) {
        const before = rows.length;
        emit(here, depth + 1);
        const head = rows[before];
        if (head) {
          head.count = run.length;
          head.items = run.slice(0, SHOW_BOUNDS.groupItems).map(firstLink);
          if (run.length > SHOW_BOUNDS.groupItems)
            cut.push(
              `${run.length - SHOW_BOUNDS.groupItems} of the ${run.length} items of #${here.n} not listed: --within #${here.n}`,
            );
        }
      } else for (const x of run) emit(x, depth + 1);
      k = end;
    }
  };
  emit(root, 0);
  if (hidden)
    cut.push(
      `${hidden} element(s) had no size when it was read (a closed second level, or hidden at this viewport): see the links by level`,
    );
  return {
    rows,
    cut,
    cutLines,
    within: withinSaid,
    scopeHtml: root.el ? ($.html(root.el) ?? html) : html,
  };
}

// ---- the CSS -----------------------------------------------------------------------------------

interface CssOut {
  rules: CssRuleOut[];
  sheets: { read: number; notRead: string[] };
  unruled: string[];
  cut: string[];
  chars: number;
}

/** The recording's own rules for the panel's classes, most-used first. */
function cssFor(
  i: ShowInput,
  v: RecordedOpenView,
  vp: Viewport,
  scopeHtml: string,
  panelHtml: string,
): CssOut {
  const cut: string[] = [];
  const sources: Array<{ text: string; media?: string }> = [];
  const notRead: string[] = [];
  // The page it was opened on, as recorded at load: its <link>s and <style>s are the stylesheets the panel lives under.
  const g = loadGolden(i.recordingDir);
  const page = "rec" in g ? goldenPage(g.rec, v.page, vp)?.cap : undefined;
  const pageHtml = page?.html;
  const cache = i.parityDir
    ? new SheetCache(join(i.parityDir, "briefs", "facts", "cache"), async () => ({
        error: "offline",
      }))
    : null;
  if (pageHtml) {
    const $p = cheerio.load(pageHtml);
    const base = page?.finalUrl ?? page?.url ?? "";
    $p("link[rel~=stylesheet][href]").each((_, el) => {
      let u: string;
      try {
        u = new URL(String($p(el).attr("href")), base).href;
      } catch {
        return;
      }
      const file = cache?.fileOf(u);
      const text = file ? readText(file) : null;
      if (text === null) {
        notRead.push(u);
        return;
      }
      const media = ($p(el).attr("media") ?? "").trim();
      sources.push({
        text,
        ...(media && media !== "all" && !$p(el).attr("onload") ? { media } : {}),
      });
    });
    $p("style").each((_, el) => {
      sources.push({ text: $p(el).text() });
    });
  } else
    cut.push(`css: the recording has no ${vp} capture of ${v.page}: only the panel's own <style>`);
  cheerio
    .load(
      panelHtml,
      null,
      false,
    )("style")
    .each((_, el) => {
      sources.push({ text: cheerio.load(el).text() });
    });
  if (notRead.length)
    cut.push(
      `css: ${notRead.length} linked stylesheet(s) are not on disk (the porting step caches them in briefs/facts/cache${i.parityDir ? "" : "; pass --dir"}): their rules are not here`,
    );

  const $s = cheerio.load(scopeHtml, null, false);
  const els = $s("*");
  const classes = new Set<string>();
  const ids = new Set<string>();
  els.each((_, el) => {
    for (const c of ($s(el).attr("class") ?? "").split(/\s+/)) if (c) classes.add(c);
    const id = $s(el).attr("id");
    if (id) ids.add(id);
  });
  const named = new Set<string>();
  const seen = new Map<string, CssRuleOut & { order: number }>();
  let order = 0;
  let chars = 0;
  type Node = ReturnType<typeof parseCss>[number];
  const visit = (list: Node[], chain: string[]) => {
    for (const node of list) {
      if (node.kind === "block") {
        // A layer only orders the cascade; a media, supports or container query is a condition the port keeps.
        visit(
          node.children,
          node.at === "layer" ? chain : [...chain, `@${node.at} ${node.prelude}`],
        );
        continue;
      }
      if (node.kind !== "rule") continue;
      const sels = splitList(node.selector).filter((x) => stylesComponent(x, classes, ids));
      if (!sels.length) continue;
      let count = 0;
      els.each((_, el) => {
        if (
          sels.some((x) => {
            try {
              return $s(el).is(matchable(x));
            } catch {
              return false;
            }
          })
        )
          count++;
      });
      for (const x of sels)
        for (const m of x.matchAll(/\.((?:\\.|[\w-])+)/g))
          named.add((m[1] as string).replace(/\\(.)/g, "$1"));
      const body = node.body.replace(/\s+/g, " ").trim();
      const selector = sels.join(", ");
      const key = `${chain.join("|")}|${selector}|${body}`;
      // The same rule in several bundles: once, at the place the cascade takes it from (the last).
      seen.delete(key);
      const vps = chain.map((c) => (c.startsWith("@media ") ? mediaAppliesAt(c.slice(7)) : null));
      seen.set(key, {
        media: chain,
        at: vps.some((x) => x === null)
          ? null
          : (["mobile", "desktop"] as Viewport[]).filter((x) =>
              vps.every((a) => (a as string[]).includes(x)),
            ),
        selector,
        body,
        matches: count,
        order: order++,
      });
    }
  };
  for (const src of sources) {
    chars += src.text.length;
    const nodes = parseCss(src.text);
    visit(
      src.media ? [{ kind: "block", at: "media", prelude: src.media, children: nodes }] : nodes,
      [],
    );
  }
  const all = [...seen.values()].sort((a, b) => b.matches - a.matches || a.order - b.order);
  const rules: CssRuleOut[] = [];
  let size = 0;
  for (const r of all) {
    const len = r.selector.length + r.body.length + r.media.join("").length + 20;
    if (rules.length >= SHOW_BOUNDS.cssRules || size + len > SHOW_BOUNDS.cssChars) break;
    size += len;
    const { order: _o, ...out } = r;
    rules.push(out);
  }
  if (rules.length < all.length)
    cut.push(
      `css: ${all.length - rules.length} of ${all.length} rules past the cap (the least-used ones): --within <text or #n> narrows to one part`,
    );
  const unruled = [...classes].filter((c) => !named.has(c));
  return {
    rules,
    sheets: { read: sources.length, notRead },
    unruled: unruled.slice(0, SHOW_BOUNDS.unruledClasses),
    cut: [
      ...cut,
      ...(unruled.length > SHOW_BOUNDS.unruledClasses
        ? [`${unruled.length - SHOW_BOUNDS.unruledClasses} more class(es) with no rule not listed`]
        : []),
    ],
    chars,
  };
}

function readText(file: string): string | null {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

// ---- printing ----------------------------------------------------------------------------------

const yesNo = (b: boolean | null, none: string) => (b === null ? none : b ? "yes" : "no");

function outlineLine(r: OutlineRow): string {
  const cls = r.classes.length
    ? `.${r.classes.slice(0, 3).join(".")}${r.classes.length > 3 ? `+${r.classes.length - 3}` : ""}`
    : "";
  const parts = [
    `${"  ".repeat(r.depth)}#${r.n} ${r.tag}${cls}`,
    ...(r.count ? [`×${r.count}, each like this:`] : []),
    ...(r.text && !r.count ? [JSON.stringify(r.text)] : []),
    ...(r.href && !r.count ? [`→ ${r.href}`] : []),
    `@${r.rect.x},${r.rect.y} ${r.rect.width}×${r.rect.height}`,
    ...(r.styles ? [`{${r.styles}}`] : []),
  ];
  const lines = [parts.join(" ")];
  for (const it of r.items ?? [])
    lines.push(
      `${"  ".repeat(r.depth + 2)}- ${JSON.stringify(it.text)}${it.href ? ` → ${it.href}` : ""}`,
    );
  return lines.join("\n");
}

/**
 * Level 1, unless the outline above already lists the same links in the same order (a drawer's list of links is
 * both a group of equal siblings and level 1): then one line says so, instead of printing them twice.
 */
function levelOne(d: ShowData): string[] {
  if (!d.links.length) return [];
  const listed = d.outline.flatMap((r) => (r.items ? r.items.map((x) => x.href) : [r.href]));
  const mine = new Set(d.links.map((l) => l.href));
  const inOutline = listed.filter((h): h is string => !!h && mine.has(h));
  if (inOutline.join("\n") === d.links.map((l) => l.href).join("\n"))
    return [`level 1 (${d.links.length}): the links listed in the outline above, in that order`];
  return [
    `level 1 (${d.links.length}):`,
    ...d.links.map((l) => `  ${JSON.stringify(l.text)} → ${l.href}`),
  ];
}

export function render(d: ShowData): string {
  const share = (a: number, b: number) => (b ? `${Math.round((a / b) * 100)}%` : "?");
  const out = [
    `${d.id}: ${d.kind} "${d.label}" at ${d.viewport}, opened on ${d.page}${d.global ? ` (global: seen on ${d.pagesSeen} page(s))` : ""}`,
    `opens: ${d.opens.action} on "${d.opens.trigger}" (${d.opens.selector})${d.emptyWhenClosed ? "; at load the panel is in the page, empty" : ""}`,
    `closes: Escape ${yesNo(d.closes.escape, "not tried")} · click outside ${yesNo(d.closes.outside, "not tried")} · focus moves inside ${yesNo(d.closes.focusInside, "not measured")}`,
    `panel: x ${d.panel.x} y ${d.panel.y} ${d.panel.width}×${d.panel.height} on a ${d.screen.width}×${d.screen.height} viewport (${share(d.panel.width, d.screen.width)} of the width, ${share(d.panel.height, d.screen.height)} of the height)`,
    `picture: ${d.shot ?? "none recorded"}`,
    ...(d.otherViews.length ? [`other viewports: ${d.otherViews.join(" · ")}`] : []),
    "",
    `## Outline${d.within ? ` within ${d.within}` : ""} (#n = --within #n; @x,y relative to the panel; {only what is not the default or inherited})`,
    ...(d.outline.length ? d.outline.map(outlineLine) : ["(no box tree recorded)"]),
    "",
    "## Links by level",
    ...levelOne(d),
    ...d.levels.flatMap((l) => [
      `level 2 under "${l.label}" (${l.links.length}):`,
      ...l.links.map((x) => `  ${JSON.stringify(x.text)} → ${x.href}`),
    ]),
    ...(!d.links.length && !d.levels.length ? ["(none)"] : []),
    "",
    `## CSS that applies (${d.css.rules.length} rule(s) from ${d.css.sheets.read} stylesheet(s) of the recording, most-used first; n = elements it matches here)`,
    ...d.css.rules.map((r) => {
      const where = r.media.length
        ? ` [${r.at === null ? "not judged" : r.at.join(",") || "neither mobile nor desktop"}]`
        : "";
      const rule = `${r.selector} { ${r.body} }`;
      const n = r.matches ? `${r.matches}` : "0: a state or an ancestor outside";
      return `/* ${n}${where} */ ${r.media.length ? `${r.media.join(" { ")} { ${rule} ${"}".repeat(r.media.length)}` : rule}`;
    }),
    ...(d.css.unruledClasses.length
      ? [`no rule of the recording names: ${d.css.unruledClasses.join(" ")}`]
      : []),
    "",
    ...(d.cut.length ? ["## Left out", ...d.cut.map((c) => `- ${c}`), ""] : []),
    `raw: ${d.raw.html}${d.raw.boxTree ? `, ${d.raw.boxTree}` : ""}`,
  ];
  return out.join("\n");
}

/**
 * Each opening of a row, shown, into its porter's facts (`porting.ts`): one file per opening and viewport, so the
 * porter reads the opening instead of the raw recording. Never throws; what could not be shown is a `missing` line.
 */
export function withOpenings(
  facts: PortFacts,
  parityDir: string,
  recordingDir: string,
  ids: string[],
): PortFacts {
  const record = ids.length ? readOpenStates(recordingDir) : null;
  if (!record) {
    if (ids.length)
      facts.missing.push(`openings ${ids.join(", ")}: the recording holds no open states`);
    return facts;
  }
  for (const id of ids) {
    const s = record.states.find((x) => x.id === id);
    const vps = (Object.keys(s?.views ?? {}) as Viewport[]).filter(
      (vp) => s?.views[vp]?.status === "open",
    );
    if (!s) facts.missing.push(`opening ${id}: not in the recording`);
    else if (!vps.length) facts.missing.push(`opening ${id}: it did not open in the recording`);
    for (const vp of vps) {
      try {
        const got = showOpening({ recordingDir, parityDir, id, viewport: vp });
        if (!got.ok) {
          facts.missing.push(`opening ${id} at ${vp}: ${got.error}`);
          continue;
        }
        mkdirSync(facts.dir, { recursive: true });
        const path = join(facts.dir, `open-${id}.${vp}.txt`);
        writeFileSync(path, `${got.text}\n`);
        facts.files.push({
          path,
          holds: `the opening ${id} at ${vp}, open (\`parity open-states show\`): how it opens and closes, an outline with sizes and styles, its links by level, the CSS that applies`,
        });
      } catch (e) {
        facts.missing.push(`opening ${id} at ${vp}: ${(e as Error).message}`);
      }
    }
  }
  return facts;
}
