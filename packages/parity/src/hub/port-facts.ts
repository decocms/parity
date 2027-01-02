/**
 * The facts every porter used to rebuild by hand, made once by code and handed over as files (#908). Two porters of
 * one store spent about half of their turns on throwaway scripts that made the same five things: a readable tree of
 * the component's markup, the same markup at desktop, production's CSS cut down to the component's classes, the
 * intrinsic size of its images, its links as data, and the store's own script behind a form. This store has ~140
 * sections: that work repeated in every one.
 *
 * What it reads, in order, and it says which in every file:
 *  - the recording (`golden`), per viewport, when it holds the page the component is measured on;
 *  - else the capture's entry (`captureOf`): one viewport, plus `viewportVariants` when it was taken with them;
 *  - production's stylesheets and scripts are NOT in either: they are read live, once per migration, into a cache
 *    every component shares (`facts/cache/`). Without a recording, the list of them comes from production's served
 *    HTML, read live too. Nothing else here touches the network.
 *
 * Deterministic, no model. Bounded: a byte cap per file, a count cap on downloads and a time budget, each of which
 * says what it left out. A fact that could not be made is a line saying why, never a missing file that reads as
 * "nothing there".
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import * as cheerio from "cheerio";
import { goldenPage } from "../engine/golden-read.ts";
import { loadGolden } from "../engine/golden.ts";
import type { MigratedComponent, MigrationBundle } from "../types/migrate.ts";
import type { Viewport } from "../types/schema.ts";
import { readJson } from "./data.ts";
import { slugOf } from "./worker.ts";

/** The widths parity captures at (`VIEWPORT_PRESETS` in `engine/browser.ts`: Pixel 7 and 1440). */
const WIDTH: Record<"mobile" | "desktop", number> = { mobile: 412, desktop: 1440 };
const VIEWPORTS = ["mobile", "desktop"] as const;
/** The part of a parsed node this file reads (domhandler's, which is not a dependency of its own here). */
interface Node {
  type: string;
  data?: string;
  name: string;
  attribs: Record<string, string | undefined>;
  children: Node[];
}
type Element = Node;
type Vp = (typeof VIEWPORTS)[number];

/** Bounds. A large VTEX IO store links 60 to 95 stylesheets and over 80 scripts on a page. */
export const FACT_BOUNDS = {
  sheets: 150,
  scripts: 80,
  bytesPerFile: 4_000_000,
  fetchMs: 10_000,
  budgetMs: 45_000,
  concurrency: 6,
  treeLines: 1_200,
  cssBytes: 200_000,
  codeBytes: 24_000,
  /** Excerpts per name searched for, over all the scripts: a name like `email` is in every bundle. */
  hitsPerName: 4,
  /** A failed download is tried again after this: a blip must not blind the other 139 components. */
  retryFailedMs: 30 * 60_000,
};

export type FetchText = (url: string) => Promise<{ text: string } | { error: string }>;

export interface FactFile {
  /** Absolute. */
  path: string;
  /** One line: what it holds and where it came from. */
  holds: string;
}

export interface PortFacts {
  dir: string;
  files: FactFile[];
  /** Each fact that could not be made, with why. */
  missing: string[];
}

interface CaptureEntry extends Partial<MigratedComponent> {
  paths_are_under?: string;
}

export interface PortFactsInput {
  /** The `.parity` directory. */
  dir: string;
  component: string;
  /** The row's selector: how the component is found in a page's markup. */
  selector?: string;
  /** The row's capture file (`captureOf`). */
  captureFile?: string;
  /** The page it is measured on (path), and production's origin. */
  page?: string;
  prodUrl?: string;
  /** The recording's directory, when it holds `page` (`goldenDir`). */
  goldenDir?: string;
  fetchText?: FetchText;
  now?: () => number;
}

/** Make the facts of one component, or reuse the ones made from the same inputs. Never throws. */
export async function portFacts(i: PortFactsInput): Promise<PortFacts> {
  const out = join(i.dir, "briefs", "facts", slugOf(i.component));
  try {
    return await make(i, out);
  } catch (e) {
    return { dir: out, files: [], missing: [`none: making them failed (${(e as Error).message})`] };
  }
}

/** `parity <args>` as its own process: `parityProcess` in the hub, a script in tests. */
export type RunParity = (
  args: string[],
  signal: AbortSignal,
  o?: { timeoutMs?: number },
) => Promise<{ exit: number | null; out: string; err?: string }>;

/**
 * The same facts, made in a process of their own (`parity port-facts`). Parsing two recorded pages of megabytes and
 * production's stylesheets is seconds of work that never yields: done in the hub's process, it answered nobody for
 * up to a second at a time, for each port. What the process prints is what `portFacts` returns; one that dies or
 * prints no facts is a line saying why, never a list of none.
 */
export async function portFactsApart(
  i: PortFactsInput,
  parity: RunParity,
  signal: AbortSignal = new AbortController().signal,
): Promise<PortFacts> {
  // The fetch and the clock are this process's own: the other one reads production and the time itself.
  const { fetchText: _, now: __, ...input } = i;
  const ran = await parity(["port-facts", "--input", JSON.stringify(input)], signal, {
    timeoutMs: FACT_BOUNDS.budgetMs + 60_000,
  });
  try {
    const f = JSON.parse(ran.out) as PortFacts;
    if (typeof f.dir === "string" && Array.isArray(f.files) && Array.isArray(f.missing)) return f;
  } catch {
    // Said below.
  }
  const how = ran.exit === null ? "did not run to an end" : `exited ${ran.exit}`;
  const said = (ran.err || ran.out).trim().slice(-400) || "it printed nothing";
  return {
    dir: join(i.dir, "briefs", "facts", slugOf(i.component)),
    files: [],
    missing: [`none: the process that makes them (parity port-facts) ${how}: ${said}`],
  };
}

async function make(i: PortFactsInput, out: string): Promise<PortFacts> {
  const entry = i.captureFile ? readJson<CaptureEntry>(i.captureFile) : null;
  const selector = i.selector ?? entry?.selector;
  const key = hash(
    JSON.stringify([
      FACTS_VERSION,
      selector,
      i.page,
      i.goldenDir && mtime(join(i.goldenDir, "context.json")),
      i.captureFile && mtime(i.captureFile),
    ]),
  );
  const index = join(out, "facts.json");
  const before = readJson<PortFacts & { key?: string }>(index);
  // Something production did not answer then is asked again: the cache holds a failure for 30 minutes, not for good.
  const partial = before && [...before.files.map((f) => f.holds), ...before.missing].some(unread);
  if (before?.key === key && !partial && before.files.every((f) => existsSync(f.path)))
    return { dir: out, files: before.files, missing: before.missing };

  mkdirSync(out, { recursive: true });
  const files: FactFile[] = [];
  const missing: string[] = [];
  const pages = readPages(i, entry, selector, missing);

  // The component's markup per viewport, and what each fact below is read from.
  const { mobile, desktop } = pages.component;
  // One markup at both (the store hides by CSS): one file, or the porter reads it twice to find that out.
  const same = mobile && desktop && tree(mobile.html, "") === tree(desktop.html, "");
  for (const vp of VIEWPORTS) {
    const h = pages.component[vp];
    if (!h || (same && vp === "desktop")) continue;
    const path = join(out, `tree-${vp}.txt`);
    const at = same ? "mobile and desktop, the same markup at both" : vp;
    writeFileSync(path, tree(h.html, `${at}, from ${h.from}`));
    files.push({
      path,
      holds: `the component's markup at ${at} as an indented tree (svg and long styles cut; from ${h.from})`,
    });
  }

  const linksPath = join(out, "links.json");
  const linkData = Object.fromEntries(
    VIEWPORTS.flatMap((vp) => {
      const h = pages.component[vp];
      return h ? [[vp, linkGroups(h.html, i.prodUrl)]] : [];
    }),
  );
  const linkCount = Object.values(linkData)
    .flat()
    .reduce((n, g) => n + g.links.length, 0);
  if (Object.keys(linkData).length) {
    writeFileSync(linksPath, JSON.stringify(linkData, null, 2));
    files.push({
      path: linksPath,
      holds: `its ${linkCount} links and labels as data, grouped by list/column, per viewport`,
    });
  }

  const imgs = images(pages, entry);
  if (imgs.length) {
    const path = join(out, "images.json");
    writeFileSync(path, JSON.stringify(imgs, null, 2));
    const known = imgs.filter((x) => x.intrinsic).length;
    files.push({
      path,
      holds: `its ${imgs.length} images with intrinsic size (${known} known) and the local copy when saved`,
    });
  } else if (Object.keys(pages.component).length)
    missing.push("images: the component's markup has no image");

  // Production's CSS and scripts: read live, once per migration, from the list the page links.
  const fetchText = i.fetchText ?? nodeFetch;
  const html = Object.values(pages.page);
  // No recording: the list of stylesheets comes from the HTML production serves, read live. Only the list: the
  // component's own markup is the capture's, since the served HTML is not what a browser renders.
  let listFrom = "the recording's pages";
  const none = !Object.keys(pages.component).length;
  if (none)
    missing.push("css and scripts: no markup of the component to match production's rules against");
  else if (!html.length && i.prodUrl) {
    const url = absolute(i.page ?? "/", i.prodUrl);
    const got = url ? await fetchText(url) : { error: "no address" };
    if ("text" in got) {
      html.push(cheerio.load(got.text));
      pages.pageUrl = url ?? undefined;
      listFrom = `production's served HTML of ${i.page ?? "/"}, read live`;
    } else
      pages.pageWhy = `production's HTML of ${i.page ?? "/"} could not be read live: ${got.error}`;
  }
  if (none) {
    // said above
  } else if (!html.length)
    missing.push(
      `css and scripts: no page markup to list production's stylesheets from (${pages.pageWhy})`,
    );
  else {
    const cache = new SheetCache(join(i.dir, "briefs", "facts", "cache"), fetchText, i.now);
    const deadline = (i.now ?? Date.now)() + FACT_BOUNDS.budgetMs;
    const base = pages.pageUrl ?? i.prodUrl ?? "";
    const css = await cssFacts(html, base, pages, entry, cache, deadline);
    const path = join(out, "styles.css");
    writeFileSync(path, css.text);
    files.push({
      path,
      holds: `production's CSS rules for its classes, grouped by media query with the viewports each applies to, and its @font-face (${css.summary}; the list from ${listFrom})`,
    });
    if (css.kept === 0)
      missing.push(
        `css: no rule of production's stylesheets names a class of the component (${css.summary})`,
      );
    const code = await codeFacts(html, base, pages.component, cache, deadline);
    if (code.text) {
      const p = join(out, "code.txt");
      writeFileSync(p, code.text);
      files.push({
        path: p,
        holds: `where the store's published JS handles its form/inputs (${code.summary})`,
      });
    } else if (code.why) missing.push(`code: ${code.why}`);
  }
  for (const vp of VIEWPORTS)
    if (!pages.component[vp]) missing.push(`${vp} markup: ${pages.why[vp]}`);

  writeFileSync(index, JSON.stringify({ key, source: pages.source, files, missing }, null, 2));
  return { dir: out, files, missing };
}

/** Bump when what the files hold changes: old ones are rebuilt rather than reused. */
const FACTS_VERSION = 2;

const unread = (line: string) => /\b[1-9]\d* not read\b|could not be read live/.test(line);
const hash = (s: string) => createHash("sha1").update(s).digest("hex").slice(0, 16);
const mtime = (p: string) => (existsSync(p) ? statSync(p).mtimeMs : 0);

// ---- where the markup comes from ---------------------------------------------------------------

interface Pages {
  source: "golden" | "capture" | "none";
  /** The component's outer HTML per viewport, and where it was read. */
  component: Partial<Record<Vp, { html: string; from: string }>>;
  why: Partial<Record<Vp, string>>;
  /** Whole-page markup, to list stylesheets and scripts from. */
  page: Partial<Record<Vp, cheerio.CheerioAPI>>;
  /** The component's elements, in the whole page, per viewport: a rule's ancestors are judged there. */
  within: cheerio.Cheerio<never>[];
  pageUrl?: string;
  pageWhy: string;
}

function readPages(
  i: PortFactsInput,
  entry: CaptureEntry | null,
  selector: string | undefined,
  missing: string[],
): Pages {
  const p: Pages = { source: "none", component: {}, why: {}, page: {}, within: [], pageWhy: "" };
  if (i.goldenDir && i.page) {
    const g = loadGolden(i.goldenDir);
    if ("rec" in g) {
      for (const vp of VIEWPORTS) {
        const at = goldenPage(g.rec, i.page, vp as Viewport);
        const html = at?.cap.html;
        if (!html) {
          p.why[vp] = `the recording has no ${vp} capture of ${i.page}`;
          continue;
        }
        const $ = cheerio.load(html);
        p.page[vp] = $;
        p.pageUrl ??= at.cap.finalUrl ?? at.cap.url;
        const found = selector ? pick($, selector) : null;
        if (found) {
          p.component[vp] = { html: $.html(found), from: `the recording of ${i.page}` };
          p.within.push(found.find("*").add(found) as unknown as cheerio.Cheerio<never>);
        } else
          p.why[vp] = selector
            ? `the selector ${selector} matches nothing in the recording's ${vp} page (it may not render at ${vp})`
            : "the row has no selector to find it with";
      }
      if (Object.keys(p.component).length) p.source = "golden";
    } else missing.push(`recording: ${g.error}`);
  }
  if (entry?.html) {
    const bundle = entry.paths_are_under
      ? readJson<Pick<MigrationBundle, "viewport" | "viewports" | "url">>(
          join(entry.paths_are_under, "manifest.json"),
        )
      : null;
    const primary = (bundle?.viewport ?? "mobile") as Vp;
    const from = "the capture";
    const fill = (vp: Vp, html: string) => {
      if (p.component[vp]) return;
      p.component[vp] = { html, from };
      p.why[vp] = undefined;
    };
    fill(primary, entry.html);
    for (const vp of VIEWPORTS) {
      if (vp === primary || p.component[vp]) continue;
      const v = entry.viewportVariants?.find((x) => x.viewport === vp);
      if (v?.html) fill(vp, v.html);
      else if (v?.absent) p.why[vp] = `the capture saw no such component at ${vp}`;
      else if (v?.failed) p.why[vp] = `the capture could not read ${vp}: ${v.failed}`;
      // Taken at both, and no variant listed: the capture keeps a variant only where it differs.
      else if (bundle?.viewports?.includes(vp)) fill(vp, entry.html);
      else
        p.why[vp] ??=
          `the capture is ${primary} only and no recording holds the page: \`parity html --url ${i.prodUrl ?? "<prod>"}${i.page ?? "/"} --viewport ${vp}\` reads it live`;
    }
    if (p.source === "none") p.source = "capture";
  }
  for (const vp of VIEWPORTS)
    if (!p.component[vp]) p.why[vp] ??= "neither the recording nor a capture holds this component";
  p.pageWhy = "no recording holds the page and no production address is known";
  return p;
}

/** The first element `selector` matches; null when it matches nothing or cheerio cannot parse it. */
function pick($: cheerio.CheerioAPI, selector: string): cheerio.Cheerio<never> | null {
  try {
    const el = $(selector).first();
    return el.length ? (el as unknown as cheerio.Cheerio<never>) : null;
  } catch {
    return null;
  }
}

// ---- the readable tree -------------------------------------------------------------------------

const DROP = new Set(["script", "style", "noscript", "template", "link", "meta"]);
const KEEP_ATTRS = [
  "id",
  "href",
  "src",
  "alt",
  "title",
  "aria-label",
  "role",
  "type",
  "name",
  "placeholder",
  "action",
  "method",
  "for",
  "value",
  "width",
  "height",
  "loading",
];

/** VTEX IO's CSS handles (`vtex-store-footer-2-x-col`): the app prefix repeats on every class of a section. */
const VTEX_PREFIX = /^(vtex-[a-z0-9-]+?-\d+-x-)/;

/**
 * An indented tree of the markup, one element a line: tag, id, classes, the attributes a port needs, and its own
 * text. `svg` is one line (its title/label kept), long inline styles are cut. Repeated app prefixes are aliased in a
 * legend so the classes fit a line and still match `styles.css` once the prefix is put back.
 */
export function tree(html: string, from: string): string {
  const $ = cheerio.load(html, null, false);
  const prefixes = new Map<string, number>();
  $("[class]").each((_, el) => {
    for (const c of ($(el).attr("class") ?? "").split(/\s+/)) {
      const m = VTEX_PREFIX.exec(c);
      if (m) prefixes.set(m[1] as string, (prefixes.get(m[1] as string) ?? 0) + 1);
    }
  });
  const alias = new Map(
    [...prefixes].filter(([, n]) => n >= 3).map(([p], k) => [p, `$${k + 1}`] as const),
  );
  const lines: string[] = [];
  let cut = 0;
  const cls = (c: string) => {
    const m = VTEX_PREFIX.exec(c);
    const a = m && alias.get(m[1] as string);
    return a ? a + c.slice((m[1] as string).length) : c;
  };
  const walk = (node: Node, depth: number) => {
    if (node.type === "text") {
      const t = String(node.data ?? "")
        .replace(/\s+/g, " ")
        .trim();
      if (t) push(depth, JSON.stringify(t.length > 100 ? `${t.slice(0, 100)}…` : t));
      return;
    }
    if (node.type !== "tag" && node.type !== "script" && node.type !== "style") return;
    const el = node;
    const tag = el.name.toLowerCase();
    if (DROP.has(tag)) return;
    const a = el.attribs ?? {};
    let line = tag;
    if (a.id) line += `#${a.id}`;
    const classes = (a.class ?? "").split(/\s+/).filter(Boolean).map(cls);
    if (classes.length)
      line += `.${classes.slice(0, 5).join(".")}${classes.length > 5 ? ` (+${classes.length - 5} classes)` : ""}`;
    const attrs = KEEP_ATTRS.filter((k) => k !== "id" && a[k] !== undefined).map((k) => {
      const v = String(a[k]);
      return `${k}=${JSON.stringify(v.length > 90 ? `${v.slice(0, 90)}…` : v)}`;
    });
    if (a.style)
      attrs.push(
        a.style.length > 60
          ? `style=(${a.style.length} chars)`
          : `style=${JSON.stringify(a.style)}`,
      );
    if (attrs.length) line += ` [${attrs.join(" ")}]`;
    if (tag === "svg") {
      const label =
        a["aria-label"] ??
        $(el as never)
          .find("title")
          .first()
          .text()
          .trim();
      push(
        depth,
        `svg${classes.length ? `.${classes.slice(0, 3).join(".")}` : ""}${label ? ` "${label}"` : ""}`,
      );
      return;
    }
    push(depth, line);
    walkAll(el.children, depth + 1);
  };
  // Siblings of one markup (a shelf's cards, a menu's items): two are enough to write it, and 40 hide the rest.
  const shape = (n: Node): string =>
    n.type === "tag"
      ? `${n.name}.${(n.attribs.class ?? "")
          .split(/\s+/)
          .filter((c) => c && !STATE.test(c))
          .join(".")}(${n.children.map(shape).filter(Boolean).join()})`
      : "";
  const walkAll = (nodes: Node[], depth: number) => {
    const shown = nodes.filter((n) => n.type !== "text" || String(n.data ?? "").trim());
    for (let k = 0; k < shown.length; ) {
      const first = shown[k] as Node;
      const s = shape(first);
      let end = k + 1;
      while (s && end < shown.length && shape(shown[end] as Node) === s) end++;
      const all = end - k <= 4;
      for (const n of shown.slice(k, all ? end : k + 2)) walk(n, depth);
      if (!all)
        push(depth, `… ${end - k - 2} more ${first.name} with the same markup as the two above`);
      k = end;
    }
  };
  const push = (depth: number, s: string) => {
    if (lines.length >= FACT_BOUNDS.treeLines) cut++;
    else lines.push(`${"  ".repeat(depth)}${s}`);
  };
  walkAll($.root().contents().toArray() as unknown as Node[], 0);
  const head = [`# the component's markup (${from})`];
  for (const [p, a] of alias) head.push(`# ${a} = ${p}`);
  if (cut) lines.push(`… ${cut} more lines left out (cap ${FACT_BOUNDS.treeLines})`);
  return `${[...head, ...lines].join("\n")}\n`;
}

// ---- links -------------------------------------------------------------------------------------

export interface LinkGroup {
  /** The heading over the list (a footer column's title), when it has one. */
  title: string | null;
  links: Array<{ text: string; href: string }>;
}

const clean = (s: string) => s.replace(/\s+/g, " ").trim();

/** Its links in document order, grouped by the list they sit in, each group under its heading when it has one. */
export function linkGroups(html: string, prodUrl?: string): LinkGroup[] {
  const $ = cheerio.load(html, null, false);
  const groups = new Map<Element | null, LinkGroup>();
  const origin = prodUrl ? originOf(prodUrl) : null;
  $("a[href]").each((_, a) => {
    const list = ($(a).closest("ul, ol, nav, menu, [role=menu], [role=list]").get(0) ??
      null) as unknown as Element | null;
    let g = groups.get(list);
    if (!g) {
      g = { title: list ? titleOf($, list) : null, links: [] };
      groups.set(list, g);
    }
    const href = String($(a).attr("href"));
    const text =
      clean($(a).text()) || $(a).attr("aria-label") || $(a).find("img").attr("alt") || "";
    g.links.push({
      text,
      href: origin && href.startsWith(origin) ? href.slice(origin.length) || "/" : href,
    });
  });
  return [...groups.values()];
}

/** The text just before a list (a column's `h3`, a `p`, a `button` that opens it), or the first heading in its parent. */
function titleOf($: cheerio.CheerioAPI, el: Element): string | null {
  const list = $(el as never);
  let prev = list.prev();
  for (let k = 0; k < 3 && prev.length; k++, prev = prev.prev()) {
    const t = clean(prev.text());
    if (t && t.length <= 60 && !prev.find("a[href]").length) return t;
  }
  const h = list.parent().children("h1,h2,h3,h4,h5,h6,strong,[role=heading]").first();
  const t = clean(h.text());
  return t && t.length <= 60 ? t : null;
}

const originOf = (u: string) => {
  try {
    return new URL(u).origin;
  } catch {
    return null;
  }
};

// ---- images ------------------------------------------------------------------------------------

interface ImageFact {
  url: string;
  alt?: string;
  viewports: Vp[];
  /** Width × height of the file itself, from its header; or declared on the tag. */
  intrinsic?: { width: number; height: number; from: "file" | "attributes" };
  /** The local copy the capture saved, when it did. */
  file?: string;
  why?: string;
}

function images(p: Pages, entry: CaptureEntry | null): ImageFact[] {
  const by = new Map<string, ImageFact>();
  for (const vp of VIEWPORTS) {
    const h = p.component[vp];
    if (!h) continue;
    const $ = cheerio.load(h.html, null, false);
    $("img[src], source[srcset], [style*='url(']").each((_, el) => {
      const a = (el as unknown as Element).attribs;
      const urls = a.src
        ? [a.src]
        : a.srcset
          ? [a.srcset.split(",")[0]?.trim().split(/\s+/)[0] ?? ""]
          : [...(a.style ?? "").matchAll(/url\((['"]?)([^'")]+)\1\)/g)].map((m) => m[2] as string);
      for (const url of urls.filter((u) => u && !u.startsWith("data:"))) {
        const f = by.get(url) ?? { url, viewports: [] };
        if (!f.viewports.includes(vp)) f.viewports.push(vp);
        if (a.alt !== undefined) f.alt = a.alt;
        const w = Number(a.width);
        const hgt = Number(a.height);
        if (!f.intrinsic && w > 0 && hgt > 0)
          f.intrinsic = { width: w, height: hgt, from: "attributes" };
        by.set(url, f);
      }
    });
  }
  const saved = entry?.imageFiles ?? [];
  for (const f of by.values()) {
    const s = saved.find((x) => x.url === f.url || sameImage(x.url, f.url));
    if (s?.path && entry?.paths_are_under) {
      const file = join(entry.paths_are_under, s.path);
      const size = existsSync(file) ? imageSize(readFileSync(file)) : null;
      f.file = file;
      if (size) f.intrinsic = { ...size, from: "file" };
    } else if (!f.intrinsic)
      f.why = s?.error ?? s?.skipped ?? "not saved by the capture and not declared on the tag";
  }
  return [...by.values()];
}

/** Absolute vs relative spellings of one URL. */
const sameImage = (a: string, b: string) => a.endsWith(b) || b.endsWith(a);

/** Width and height from the first bytes of a PNG, GIF, JPEG, WebP or SVG; null for anything else. */
export function imageSize(b: Buffer): { width: number; height: number } | null {
  if (b.length >= 24 && b.readUInt32BE(0) === 0x89504e47)
    return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  if (b.length >= 10 && b.toString("ascii", 0, 3) === "GIF")
    return { width: b.readUInt16LE(6), height: b.readUInt16LE(8) };
  if (
    b.length >= 30 &&
    b.toString("ascii", 0, 4) === "RIFF" &&
    b.toString("ascii", 8, 12) === "WEBP"
  ) {
    const kind = b.toString("ascii", 12, 16);
    if (kind === "VP8X") return { width: 1 + b.readUIntLE(24, 3), height: 1 + b.readUIntLE(27, 3) };
    if (kind === "VP8 ")
      return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
    if (kind === "VP8L") {
      const bits = b.readUInt32LE(21);
      return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >> 14) & 0x3fff) };
    }
  }
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {
    let at = 2;
    while (at + 9 < b.length) {
      if (b[at] !== 0xff) return null;
      const marker = b[at + 1] as number;
      const len = b.readUInt16BE(at + 2);
      // SOF0..SOF15 carry the frame size; C4 (DHT), C8 and CC are not frames.
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker))
        return { height: b.readUInt16BE(at + 5), width: b.readUInt16BE(at + 7) };
      at += 2 + len;
    }
    return null;
  }
  const head = b.toString("utf8", 0, Math.min(b.length, 2048));
  if (/<svg[\s>]/i.test(head)) {
    const w = /\bwidth="([\d.]+)(px)?"/.exec(head);
    const h = /\bheight="([\d.]+)(px)?"/.exec(head);
    if (w && h) return { width: Number(w[1]), height: Number(h[1]) };
    const vb = /viewBox="[\d.-]+[ ,]+[\d.-]+[ ,]+([\d.]+)[ ,]+([\d.]+)"/.exec(head);
    if (vb) return { width: Number(vb[1]), height: Number(vb[2]) };
  }
  return null;
}

// ---- the download cache ------------------------------------------------------------------------

interface CacheRow {
  file?: string;
  bytes?: number;
  error?: string;
  at: number;
}

/**
 * Stylesheets and scripts are the store's, not a component's: one download serves every port of the migration.
 * A success is kept for the migration; a failure is kept for `retryFailedMs`, so one blip is not 140 timeouts and
 * is not forever either.
 */
export class SheetCache {
  private rows: Record<string, CacheRow>;
  private readonly index: string;
  private readonly now: () => number;

  constructor(
    private readonly dir: string,
    private readonly fetchText: FetchText,
    now?: () => number,
  ) {
    this.index = join(dir, "index.json");
    this.now = now ?? Date.now;
    this.rows = readJson<Record<string, CacheRow>>(this.index) ?? {};
  }

  /** Each URL's text, or why not. Past `deadline`, what is not cached is "not read: out of time". */
  async getAll(
    urls: string[],
    deadline: number,
  ): Promise<Map<string, { text: string } | { error: string }>> {
    const out = new Map<string, { text: string } | { error: string }>();
    const todo: string[] = [];
    for (const u of urls) {
      const r = this.rows[u];
      if (r?.file && existsSync(join(this.dir, r.file)))
        out.set(u, { text: readFileSync(join(this.dir, r.file), "utf8") });
      else if (r?.error && this.now() - r.at < FACT_BOUNDS.retryFailedMs)
        out.set(u, { error: r.error });
      else todo.push(u);
    }
    let next = 0;
    const worker = async () => {
      while (next < todo.length) {
        const u = todo[next++] as string;
        if (this.now() > deadline) {
          out.set(u, { error: `not read: the ${FACT_BOUNDS.budgetMs / 1000} s budget ran out` });
          continue;
        }
        const got = await this.fetchText(u).catch((e: Error) => ({ error: e.message }));
        if ("text" in got && got.text.length > FACT_BOUNDS.bytesPerFile) {
          out.set(u, { error: `larger than ${FACT_BOUNDS.bytesPerFile} bytes, not read` });
          this.rows[u] = { error: `larger than ${FACT_BOUNDS.bytesPerFile} bytes`, at: this.now() };
        } else if ("text" in got) {
          const file = `${hash(u)}.txt`;
          mkdirSync(this.dir, { recursive: true });
          writeFileSync(join(this.dir, file), got.text);
          this.rows[u] = { file, bytes: got.text.length, at: this.now() };
          out.set(u, got);
        } else {
          this.rows[u] = { error: got.error, at: this.now() };
          out.set(u, got);
        }
      }
    };
    if (todo.length) {
      await Promise.all(Array.from({ length: FACT_BOUNDS.concurrency }, worker));
      mkdirSync(this.dir, { recursive: true });
      // Re-read before writing: two ports fetching at once each add their own rows.
      this.rows = { ...(readJson<Record<string, CacheRow>>(this.index) ?? {}), ...this.rows };
      writeFileSync(this.index, JSON.stringify(this.rows, null, 2));
    }
    // In the order asked, not the order the downloads ended: for a stylesheet that order is the cascade.
    return new Map([...out].sort(([a], [b]) => urls.indexOf(a) - urls.indexOf(b)));
  }

  /** The cached file of a URL, to name in a brief instead of pasting it. */
  fileOf(url: string): string | undefined {
    const r = this.rows[url];
    return r?.file ? join(this.dir, r.file) : undefined;
  }
}

/** A plain node fetch with a desktop browser's UA: a stylesheet is public and rarely behind a challenge. */
const nodeFetch: FetchText = async (url) => {
  try {
    const res = await fetch(url, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36",
      },
      signal: AbortSignal.timeout(FACT_BOUNDS.fetchMs),
    });
    if (!res.ok) return { error: `HTTP ${res.status}` };
    return { text: await res.text() };
  } catch (e) {
    return {
      error:
        (e as Error).name === "TimeoutError"
          ? `no answer in ${FACT_BOUNDS.fetchMs / 1000} s`
          : (e as Error).message,
    };
  }
};

// ---- CSS ---------------------------------------------------------------------------------------

type CssNode =
  | { kind: "rule"; selector: string; body: string }
  | { kind: "block"; at: string; prelude: string; children: CssNode[] }
  | { kind: "raw"; at: string; prelude: string; body: string }
  | { kind: "statement"; at: string; prelude: string };

/** At-rules whose body holds rules (kept nested); any other at-rule's body is kept as text. */
const NESTING = new Set(["media", "supports", "layer", "container", "document", "-moz-document"]);

/** A tolerant CSS reader: comments and strings skipped, braces matched, nothing validated. */
export function parseCss(css: string): CssNode[] {
  let at = 0;
  const n = css.length;
  const skip = () => {
    for (;;) {
      while (at < n && /\s/.test(css[at] as string)) at++;
      if (css.startsWith("/*", at)) {
        const end = css.indexOf("*/", at + 2);
        at = end < 0 ? n : end + 2;
      } else return;
    }
  };
  // Up to one of `stops` at depth 0, quotes and parens respected.
  const until = (stops: string): string => {
    const start = at;
    let depth = 0;
    while (at < n) {
      const c = css[at] as string;
      if (c === '"' || c === "'") {
        at++;
        while (at < n && css[at] !== c) at += css[at] === "\\" ? 2 : 1;
      } else if (css.startsWith("/*", at)) {
        const end = css.indexOf("*/", at + 2);
        at = end < 0 ? n : end + 1;
      } else if (c === "(" || c === "[") depth++;
      else if (c === ")" || c === "]") depth--;
      else if (depth <= 0 && stops.includes(c)) break;
      at++;
    }
    return css.slice(start, at);
  };
  // A `{…}` body whose `{` is at `at`; returns its inside.
  const body = (): string => {
    const start = ++at;
    let depth = 1;
    while (at < n && depth) {
      const c = css[at] as string;
      if (c === '"' || c === "'") {
        at++;
        while (at < n && css[at] !== c) at += css[at] === "\\" ? 2 : 1;
      } else if (css.startsWith("/*", at)) {
        const end = css.indexOf("*/", at + 2);
        at = end < 0 ? n - 1 : end + 1;
      } else if (c === "{") depth++;
      else if (c === "}") depth--;
      at++;
    }
    return css.slice(start, depth ? at : at - 1);
  };
  const list = (): CssNode[] => {
    const out: CssNode[] = [];
    for (;;) {
      skip();
      if (at >= n) return out;
      if (css[at] === "}") {
        at++;
        continue;
      }
      if (css[at] === "@") {
        const head = until("{;");
        const m = /^@([\w-]+)\s*([\s\S]*)$/.exec(head.trim());
        const name = (m?.[1] ?? "").toLowerCase();
        const prelude = (m?.[2] ?? "").trim();
        if (css[at] === ";" || at >= n) {
          at++;
          out.push({ kind: "statement", at: name, prelude });
        } else if (NESTING.has(name))
          out.push({ kind: "block", at: name, prelude, children: parseCss(body()) });
        else out.push({ kind: "raw", at: name, prelude, body: body() });
        continue;
      }
      const selector = until("{}").trim();
      if (css[at] !== "{") continue;
      out.push({ kind: "rule", selector, body: body().trim() });
    }
  };
  return list();
}

/** Split at top-level commas (not inside `:is(a, b)`). */
export function splitList(s: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let k = 0; k < s.length; k++) {
    const c = s[k];
    if (c === "(" || c === "[") depth++;
    else if (c === ")" || c === "]") depth--;
    else if (c === "," && depth === 0) {
      out.push(s.slice(start, k));
      start = k + 1;
    }
  }
  out.push(s.slice(start));
  return out.map((x) => x.trim()).filter(Boolean);
}

/**
 * Does this selector style the component? When its SUBJECT (the last compound) names a class or id, every class and
 * id it names must be the component's; a bare subject (`a:hover`) counts when an ancestor compound is the component's. Ancestors are not judged: `.page-home .x` still styles `.x`,
 * and the ancestor is often `body` or a wrapper outside the component. A bare `a {}` or `*` is the store's reset,
 * not the component's, and is left out.
 */
export function stylesComponent(selector: string, classes: Set<string>, ids: Set<string>): boolean {
  // Pseudo-classes with arguments (`:not(.x)`, `:nth-child(2n)`) say nothing about what the subject is.
  const flat = selector
    .replace(/::?[\w-]+\((?:[^()]|\([^()]*\))*\)/g, "")
    .replace(/\[[^\]]*\]/g, "");
  const compounds = flat.split(/\s*[>+~]\s*|\s+/).filter(Boolean);
  const names = (c: string) => ({
    cls: [...c.matchAll(/\.((?:\\.|[\w-])+)/g)].map((m) => unescapeCss(m[1] as string)),
    id: [...c.matchAll(/#((?:\\.|[\w-])+)/g)].map((m) => unescapeCss(m[1] as string)),
  });
  const s = names(compounds.at(-1) ?? "");
  if (s.cls.length || s.id.length)
    return s.cls.every((c) => classes.has(c)) && s.id.every((x) => ids.has(x));
  // A bare subject (`.footer-col a:hover`): the component's when an ancestor in the selector is one of its classes.
  return compounds.slice(0, -1).some((c) => {
    const a = names(c);
    return a.cls.some((x) => classes.has(x)) || a.id.some((x) => ids.has(x));
  });
}

/** Words of a class a script puts there: open, scrolled, active. */
const STATE =
  /open|clos|active|current|scroll|select|expand|collaps|visib|hidden|show|sticky|fixed|loading|checked|disabled|error|success/i;
/** The selector with no pseudo-class: `:not(.scrolled)` is not a state of what it names. */
const bare = (selector: string) => selector.replace(/::?[\w-]+(\((?:[^()]|\([^()]*\))*\))?/g, "");

/** Does `selector` match in the component, as it stands in its page (ancestors included)? null = cannot be judged. */
function matches(selector: string, within: cheerio.Cheerio<never>[]): boolean | null {
  if (!within.length) return null;
  const at = matchable(selector);
  try {
    // `is`, not `find`: `find` looks for the ancestors inside the component too.
    return within.some((els) => els.is(at));
  } catch {
    return null;
  }
}

/** The selector a static document can be asked about: pseudo-elements and interaction states dropped. */
export function matchable(selector: string): string {
  return selector
    .replace(/::[\w-]+(\([^)]*\))?/g, "")
    .replace(/:(before|after|hover|focus[\w-]*|active|visited|link|target|checked|-[\w-]+)\b/g, "")
    .replace(/:(not|is|where)\(\s*\)/g, "");
}

const unescapeCss = (s: string) => s.replace(/\\(.)/g, "$1");

/** Which of our two viewports a media query holds at: the widths only; anything else is "not judged". */
export function mediaAppliesAt(prelude: string): Vp[] | null {
  const alts = splitList(prelude.toLowerCase());
  const hit = new Set<Vp>();
  for (const alt of alts) {
    if (/\bprint\b/.test(alt) && !/\bnot\b/.test(alt)) continue;
    const rest = alt
      .replace(/\((min|max)-width\s*:\s*[\d.]+(px|em|rem)\s*\)/g, "")
      .replace(/\b(only|screen|all|and)\b/g, "")
      .trim();
    if (rest) return null;
    for (const vp of VIEWPORTS) {
      const w = WIDTH[vp];
      let ok = true;
      for (const m of alt.matchAll(/\((min|max)-width\s*:\s*([\d.]+)(px|em|rem)\s*\)/g)) {
        const px = Number(m[2]) * (m[3] === "px" ? 1 : 16);
        if (m[1] === "min" ? w < px : w > px) ok = false;
      }
      if (ok) hit.add(vp);
    }
  }
  return [...hit];
}

interface CssOut {
  text: string;
  kept: number;
  summary: string;
}

async function cssFacts(
  pages: cheerio.CheerioAPI[],
  base: string,
  { component, within }: Pages,
  entry: CaptureEntry | null,
  cache: SheetCache,
  deadline: number,
): Promise<CssOut> {
  const classes = new Set<string>();
  const ids = new Set<string>();
  for (const h of Object.values(component)) {
    const $ = cheerio.load(h.html, null, false);
    $("[class]").each((_, el) => {
      for (const c of ($(el).attr("class") ?? "").split(/\s+/)) if (c) classes.add(c);
    });
    $("[id]").each((_, el) => {
      ids.add(String($(el).attr("id")));
    });
  }
  // The stylesheets every page links, in order, and its inline <style> blocks.
  const hrefs: string[] = [];
  const inline: string[] = [];
  // VTEX IO puts a sheet's viewport on its link, not in the sheet (`media="screen and (min-width: 40em)"`).
  const mediaOf = new Map<string, string>();
  for (const $ of pages) {
    $("link[rel~=stylesheet][href], link[as=style][href]").each((_, el) => {
      const u = absolute(String($(el).attr("href")), base);
      if (!u) return;
      if (!hrefs.includes(u)) hrefs.push(u);
      const media = ($(el).attr("media") ?? "").trim();
      // `media="print" onload="this.media='all'"` is how a sheet is loaded late: it applies everywhere.
      if (media && media !== "all" && !$(el).attr("onload")) mediaOf.set(u, media);
    });
    $("style").each((_, el) => {
      const t = $(el).text();
      if (t.trim() && !inline.includes(t)) inline.push(t);
    });
  }
  const over = hrefs.length > FACT_BOUNDS.sheets ? hrefs.length - FACT_BOUNDS.sheets : 0;
  const got = await cache.getAll(hrefs.slice(0, FACT_BOUNDS.sheets), deadline);
  // `@import` one level down: a theme's entry sheet is often nothing but imports.
  const imports: string[] = [];
  const sheets: Array<{ from: string; nodes: CssNode[] }> = [];
  for (const [u, r] of got)
    if ("text" in r) {
      const nodes = parseCss(r.text);
      const media = mediaOf.get(u);
      sheets.push({
        from: u,
        nodes: media ? [{ kind: "block", at: "media", prelude: media, children: nodes }] : nodes,
      });
      for (const s of nodes)
        if (s.kind === "statement" && s.at === "import") {
          const m = /url\((['"]?)([^'")]+)\1\)|(['"])([^'"]+)\3/.exec(s.prelude);
          const iu = m && absolute((m[2] ?? m[4]) as string, u);
          if (iu && !got.has(iu) && !imports.includes(iu)) imports.push(iu);
        }
    }
  const more = await cache.getAll(imports.slice(0, FACT_BOUNDS.sheets), deadline);
  for (const [u, r] of more) if ("text" in r) sheets.push({ from: u, nodes: parseCss(r.text) });
  inline.forEach((t, k) => sheets.push({ from: `inline <style> #${k + 1}`, nodes: parseCss(t) }));

  // Kept rules, grouped by their at-rule chain; @font-face and @keyframes kept when a kept rule uses them.
  const groups = new Map<string, Set<string>>();
  const fontFaces: Array<{ family: string; css: string }> = [];
  const keyframes = new Map<string, string>();
  const families = new Set<string>();
  const animations = new Set<string>();
  let total = 0;
  let elsewhere = 0;
  const visit = (nodes: CssNode[], chain: string[]) => {
    for (const s of nodes) {
      if (s.kind === "rule") {
        total++;
        const named = splitList(s.selector).filter((x) => stylesComponent(x, classes, ids));
        const hit = named.filter((x) => matches(x, within) !== false);
        const state = hit.length ? [] : named.filter((x) => STATE.test(bare(x)));
        if (!hit.length && !state.length) {
          if (named.length) elsewhere++;
          continue;
        }
        const key = chain.join(" ∧ ");
        const group = groups.get(key) ?? new Set<string>();
        groups.set(key, group);
        const rule = `${(hit.length ? hit : state).join(",\n")} { ${s.body} }${hit.length ? "" : " /* in a state the recording does not show */"}`;
        // The same rule in several bundles: the last one is the one the cascade uses.
        group.delete(rule);
        group.add(rule);
        for (const m of s.body.matchAll(/font-family\s*:\s*([^;]+)/gi))
          for (const f of m[1]?.split(",") ?? []) families.add(normFamily(f));
        for (const m of s.body.matchAll(/animation(?:-name)?\s*:\s*([^;]+)/gi))
          for (const w of m[1]?.split(/[\s,]+/) ?? []) animations.add(w);
      } else if (s.kind === "block") visit(s.children, [...chain, `@${s.at} ${s.prelude}`]);
      else if (s.kind === "raw" && s.at === "font-face") {
        const fam = /font-family\s*:\s*([^;]+)/i.exec(s.body)?.[1];
        if (fam)
          fontFaces.push({ family: normFamily(fam), css: `@font-face { ${s.body.trim()} }` });
      } else if (s.kind === "raw" && /keyframes$/.test(s.at))
        keyframes.set(s.prelude.trim(), `@${s.at} ${s.prelude} { ${s.body.trim()} }`);
    }
  };
  for (const sh of sheets) visit(sh.nodes, []);
  const kept = [...groups.values()].reduce((n, g) => n + g.size, 0);
  for (const f of String(entry?.computedStyles?.fontFamily ?? "").split(","))
    if (f.trim()) families.add(normFamily(f));

  const failed = [...got, ...more].filter(([, r]) => "error" in r) as Array<
    [string, { error: string }]
  >;
  const lines = [
    `/* production's CSS for this component: ${kept} of ${total} rules kept, from ${sheets.length} stylesheet(s) read live`,
    "   (cached once per migration). A rule is kept once, when its subject names only this component's classes/ids;",
    "   rules grouped by media query, source order kept inside a group. */",
    ...(elsewhere
      ? [
          `/* left out: ${elsewhere} rule(s) with these classes that match nothing here (another section or page) */`,
        ]
      : []),
    ...failed.map(([u, r]) => `/* NOT READ: ${u} — ${r.error} */`),
    ...(over
      ? [`/* NOT READ: ${over} more stylesheet(s) past the cap of ${FACT_BOUNDS.sheets} */`]
      : []),
    "",
  ];
  for (const [chain, rules] of groups) {
    const at = chain ? chain.split(" ∧ ") : [];
    const vps = at.length
      ? at.map((a) => (a.startsWith("@media ") ? mediaAppliesAt(a.slice(7)) : null))
      : [];
    const where = !at.length
      ? "every viewport"
      : vps.some((v) => v === null)
        ? "not judged (a condition other than width)"
        : intersect(vps as Vp[][]).join(", ") || "neither mobile nor desktop";
    lines.push(
      at.length
        ? `${at.join(" { ")} { /* applies at: ${where} */`
        : `/* no media query: ${where} */`,
    );
    lines.push(...rules);
    if (at.length) lines.push("}".repeat(at.length));
    lines.push("");
  }
  const faces = fontFaces.filter((f) => families.has(f.family));
  if (faces.length)
    lines.push("/* @font-face of the families it uses */", ...new Set(faces.map((f) => f.css)), "");
  const frames = [...animations].flatMap((a) =>
    keyframes.has(a) ? [keyframes.get(a) as string] : [],
  );
  if (frames.length) lines.push("/* @keyframes its rules name */", ...frames, "");
  let text = lines.join("\n");
  if (text.length > FACT_BOUNDS.cssBytes)
    text = `${text.slice(0, FACT_BOUNDS.cssBytes)}\n/* … cut at ${FACT_BOUNDS.cssBytes} bytes: ${text.length - FACT_BOUNDS.cssBytes} more */\n`;
  const summary = `${kept} of ${total} rules from ${sheets.length} stylesheet(s)${failed.length || over ? `, ${failed.length + over} not read` : ""}`;
  return { text, kept, summary };
}

const normFamily = (f: string) =>
  f
    .trim()
    .replace(/^['"]|['"]$/g, "")
    .toLowerCase();
const intersect = (xs: Vp[][]) => VIEWPORTS.filter((v) => xs.every((x) => x.includes(v)));

function absolute(href: string, base: string): string | null {
  try {
    const u = new URL(href, base || undefined);
    return u.protocol === "http:" || u.protocol === "https:" ? u.href : null;
  } catch {
    return null;
  }
}

// ---- the script behind a form ------------------------------------------------------------------

/**
 * Where the store's own JS handles the component's form: the names a form's handler has to mention (the form's
 * `action`, its inputs' `name`s and ids) searched for in the scripts the page loads, each hit an excerpt with its
 * file. On VTEX IO the app's bundle is also named by URL (`vtex.store-newsletter@1.x`), from the class prefix.
 * Only when the component has a form or an input: a menu of links has no handler worth reading.
 */
async function codeFacts(
  pages: cheerio.CheerioAPI[],
  base: string,
  component: Pages["component"],
  cache: SheetCache,
  deadline: number,
): Promise<{ text?: string; summary?: string; why?: string }> {
  // Relative to this file: a container that is handed `.parity/` puts it somewhere else.
  const cached = (u: string) => `../cache/${basename(cache.fileOf(u) ?? "")}`;
  const needles = new Set<string>();
  const apps = new Set<string>();
  for (const h of Object.values(component)) {
    const $ = cheerio.load(h.html, null, false);
    $("form, input, select, textarea").each((_, el) => {
      const a = (el as unknown as Element).attribs;
      for (const v of [a.action, a.name, a.id]) {
        const s = v && (v.startsWith("http") ? (originOf(v) ? new URL(v).pathname : v) : v);
        if (s && s.length >= 4 && s !== "/") needles.add(s);
      }
      for (const c of (a.class ?? "").split(/\s+/)) {
        const m = /^vtex-([a-z0-9-]+?)-(\d+)-x-/.exec(c);
        if (m) apps.add(`${m[1]}@${m[2]}`);
      }
    });
  }
  if (!needles.size && !apps.size) return {};
  const srcs: string[] = [];
  for (const $ of pages) {
    $("script[src]").each((_, el) => {
      const u = absolute(String($(el).attr("src")), base);
      if (u && !srcs.includes(u)) srcs.push(u);
    });
  }
  if (!srcs.length) return { why: "the page loads no script file to look in" };
  const got = await cache.getAll(srcs.slice(0, FACT_BOUNDS.scripts), deadline);
  const lines: string[] = [];
  const failed = [...got].filter(([, r]) => "error" in r).length;
  // `vtex.store-newsletter@1.x`: the app of a `vtex-store-newsletter-1-x-` class, vendor first.
  for (const app of apps) {
    const [name, major] = app.split("@");
    const re = new RegExp(`[./]${escapeRe(name as string).replace(/-/, "[.-]")}@${major}\\.`);
    for (const u of srcs)
      if (re.test(u) && cache.fileOf(u))
        lines.push(`# the app's bundle (${app}): ${u}\n#   cached at ${cached(u)}`);
  }
  let hits = 0;
  for (const needle of needles) {
    let left = FACT_BOUNDS.hitsPerName;
    for (const [u, r] of got) {
      if (!("text" in r)) continue;
      let at = r.text.indexOf(needle);
      for (
        let k = 0;
        at >= 0 && k < 2 && left > 0;
        k++, at = r.text.indexOf(needle, at + needle.length)
      ) {
        hits++;
        left--;
        lines.push(
          `# ${JSON.stringify(needle)} in ${u} at ${at} (cached at ${cached(u)})`,
          r.text.slice(Math.max(0, at - 300), at + 300).replace(/\s+/g, " "),
          "",
        );
      }
    }
  }
  if (!lines.length)
    return {
      why: `none of ${[...needles].slice(0, 5).join(", ")} appears in the ${got.size - failed} script(s) read${failed ? ` (${failed} not read)` : ""}`,
    };
  let text = [
    `# the store's published JS around the component's form/inputs (read live, cached once per migration)`,
    ...lines,
  ].join("\n");
  if (text.length > FACT_BOUNDS.codeBytes)
    text = `${text.slice(0, FACT_BOUNDS.codeBytes)}\n# … cut at ${FACT_BOUNDS.codeBytes} bytes\n`;
  return {
    text,
    summary: `${hits} excerpt(s) from ${got.size - failed} script(s)${failed ? `, ${failed} not read` : ""}`,
  };
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The lines a porter's brief gives about them: each file with what it holds, then what could not be made. */
export function factsLines(f: PortFacts): string[] {
  if (!f.files.length && !f.missing.length) return [];
  return [
    "",
    "Read these first: parity made them for this component, so do not rebuild them with scripts.",
    ...f.files.map((x) => `- ${x.path}: ${x.holds}`),
    ...f.missing.map((m) => `- not made: ${m}`),
  ];
}
