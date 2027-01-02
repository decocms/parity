/**
 * The store inventory (#1066): every route, grouped into templates by the sections each one renders,
 * and from there how much of the store is migrated. Pure data and arithmetic here; the crawl that
 * reads the pages is `inventory-crawl.ts`, the command `commands/store-inventory.ts`.
 *
 * Three rules the numbers hang on:
 * - A route that was asked for and could not be read (a block page, a challenge, no answer, a page
 *   with no section in its HTML or nothing but one anonymous wrapper) is `notRead`, never a template with no sections. An empty page and
 *   one we were refused look the same in a list of sections, and the first reads as "nothing here".
 * - A template is a page KIND plus the ordered sections it renders. Content (which product, which
 *   price) never enters it, and neither does a section the markup renders for one viewport only:
 *   a phone-only banner on one product page does not make that page a second product template.
 * - Progress has a denominator only when there is something to divide: no inventory, no plan, or a
 *   template with no section read is "not measured" (`null`), never 0% or 100%.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as cheerio from "cheerio";
import { registrableDomain } from "../checks/lib/staging.ts";
import {
  type PlatformApp,
  type PlatformPage,
  type PlatformSection,
  platformSections,
} from "../engine/platforms/index.ts";
import type { PageKind } from "../engine/sitemap-discover.ts";
import type { NotCovered } from "./app-decisions.ts";
import { normPath } from "./coverage.ts";
import type { MigrationPlan } from "./plan.ts";

export const INVENTORY_FILE = "inventory.json";

export type RouteSource = "sitemap" | "nav" | "crawl" | "platform";

export interface InventoryRoute {
  path: string;
  kind: PageKind;
  /** What gave `kind`: the platform's markup of the page read, or the shape of its URL. */
  kindFrom?: "page" | "url";
  /** It answered 200 with this route's page (the home's): no page of its own. */
  sameAs?: string;
  /** Every place it was found, in the order found. */
  found: RouteSource[];
  /** The HTTP status when it was requested; absent = sampled out, never requested. 0 = no answer. */
  status?: number;
  /** Where a 3xx sent it (absolute when off-site, a path when on it). */
  redirect?: string;
  /** Requested and not read: why. */
  notRead?: string;
  /** The template it was read as. */
  template?: string;
  /** Pages read that link to it (the first few). */
  linkedFrom?: string[];
}

export interface InventorySection extends PlatformSection {
  /** The templates it is in; its `repeats` is how many. */
  templates: string[];
  repeats: number;
}

export interface InventoryTemplate {
  /** `<kind>-<hash of the signature>`: the same sections give the same id on the next run. */
  id: string;
  kind: PageKind;
  /** Section ids in render order, the viewport-only ones left out: what makes it this template. */
  sections: string[];
  /** Sections some of its pages render for one viewport only: part of it, not of its signature. */
  viewportOnly: string[];
  /** Pages READ as this template. */
  count: number;
  examples: string[];
  /** Every page read as it (the first 50), so a plan page can be matched to it by path. */
  members: string[];
  /** Routes of its kind, and how many of them were read: the sample it was judged from. */
  of: { routes: number; read: number };
}

export type AttentionType =
  | "landing"
  | "orphan"
  | "unlisted"
  | "redirect"
  | "error"
  | "not-read"
  | "home-copy";

export interface AttentionItem {
  type: AttentionType;
  path: string;
  detail: string;
}

/** A host outside the store that a page loads from: a script tag, or an address the page's own code calls. */
export interface PageHost {
  host: string;
  kind: "script" | "endpoint";
  /** The first address seen on it, cut to {@link MAX_URL}: the public id a reuse needs is usually in it. */
  url: string;
}

export interface InventoryApp extends Omit<PlatformApp, "major"> {
  /** Absent for an app known only by the host it loads from: no block names it, so there is no version. */
  major?: number;
  /** Where it is used: section ids (it ships the section or something inside it), or a platform slot. */
  sections: string[];
  /** The templates it is in. */
  templates: string[];
  /** Pages read that show it (the first few). */
  pages?: string[];
  /** What says it is there, one line each: the block that names it, the script or address it loads. */
  evidence?: string[];
  /** The hosts outside the store it loads from (scripts, public endpoints): how a reuse calls the same service. */
  hosts?: PageHost[];
  /**
   * Always null here: an inventory is rewritten by each crawl, and a decision is the owner's. Decisions live
   * in `state.decisions` and the `decision` events (`app-decisions.ts`), read beside it.
   */
  decision: null;
}

export interface InventoryBounds {
  maxMs: number;
  concurrency: number;
  delayMs: number;
  /** Pages read per page kind (landing and content pages: `maxOther`). */
  sample: number;
  maxOther: number;
  maxPages: number;
}

export interface Inventory {
  version: 1;
  prod: string;
  startedAt: string;
  finishedAt: string;
  /** The platform whose markup the pages read carried; null = none an adapter recognises. */
  platform: string | null;
  status: "complete" | "partial";
  /** A bound stopped it: which, and how many requests it left. */
  partial?: { reason: string; left: number };
  bounds: InventoryBounds;
  sitemaps: { found: number; read: number; failed: string[]; urls: number };
  /** Per page kind: routes known, requested, read. */
  kinds: Record<string, { routes: number; requested: number; read: number }>;
  /** Routes the route scope (`routes.json`) left out: counted, never listed or read. */
  outOfScope: number;
  routesTotal: number;
  /** Every route, up to {@link MAX_ROUTES_KEPT}; `routesTotal` is the true count. */
  routes: InventoryRoute[];
  templates: InventoryTemplate[];
  sections: InventorySection[];
  attention: AttentionItem[];
  apps: InventoryApp[];
  /**
   * Whether the apps list could be built from a block tree. `not-read` is not "no apps": a store whose
   * tree was not in any page read has apps nobody listed, and only its script hosts are in `apps`.
   * Absent in an inventory written before this field: read as not read unless `apps` holds a block's app.
   */
  appsRead?: { state: "read" | "not-read"; why?: string };
}

const MAX_MEMBERS = 50;
const MAX_EXAMPLES = 3;
const MAX_LINKED_FROM = 5;
const MAX_APP_PAGES = 5;
const MAX_EVIDENCE = 6;
const MAX_URL = 200;
/** A large store's sitemap lists tens of thousands of products: past this, they are counted, not kept. */
export const MAX_ROUTES_KEPT = 5000;

// ---- reading one page -----------------------------------------------------------------------------

/**
 * Class names that render an element for one viewport only. Phone-only: hidden from a breakpoint up,
 * or a framework's "visible on extra small" class. Desktop-only: hidden by default and shown from a
 * breakpoint up. Read from the markup, not a stylesheet: a fetched page has no layout.
 */
const PHONE_ONLY =
  /(?:^|\s)(?:(?:sm|md|lg):hidden|hidden-(?:md|lg|xl|desktop)|d-(?:md|lg)-none|visible-xs|mobile-only|only-mobile)(?:\s|$)/;
const DESKTOP_ONLY =
  /(?:^|\s)(?:hidden-(?:xs|sm|mobile)|desktop-only|only-desktop)(?:\s|$)|(?=.*(?:^|\s)(?:hidden|d-none)(?:\s|$))(?=.*(?:^|\s)(?:(?:sm|md|lg):(?:block|flex|grid)|d-(?:md|lg)-(?:block|flex)))/;
/** Utility classes say how an element looks, not what it is. */
const UTILITY =
  /^(?:(?:sm|md|lg|xl):|hidden$|block$|flex$|grid$|container$|relative$|absolute$|w-|h-|min-|max-|p[xytblr]?-|m[xytblr]?-|gap-|bg-|text-|d-|col-|row$|row-)/;

/** A token with its hash suffixes off (`Header_root__a1b2c` → `header_root`, `product-123` → `product`). */
const norm = (s: string) =>
  s
    .trim()
    .toLowerCase()
    .replace(/(?:[-_]+[a-z0-9]*\d[a-z0-9]*)+$/, "");

/**
 * The sections of a page with no platform markup: its landmarks (header, footer) and the rows of its
 * main area, each named by its own declared name (`data-section`, `data-component`), a digit-free
 * id, or its first non-utility class. Anonymous `div`s with one child are walked through: an app
 * shell's `#root > div` is not a section.
 */
function genericSections(html: string): PlatformSection[] {
  const $ = cheerio.load(html);
  $("script, style, noscript, template, link, meta, svg").remove();
  // Through anonymous `div` wrappers only: a lone `<section>` in `<main>` is the page's one row, not a wrapper.
  const descend = (root: ReturnType<typeof $>) => {
    let r = root;
    for (;;) {
      const only = r.children();
      const el = only.get(0);
      const anonymous =
        only.length === 1 &&
        el &&
        "tagName" in el &&
        el.tagName.toLowerCase() === "div" &&
        !only.attr("data-section") &&
        !only.attr("data-component");
      if (!anonymous) return r;
      r = only.first();
    }
  };
  const body = $("body");
  const main = body.find("main").first();
  const rows = main.length
    ? [
        body.find("header, [role=banner]").not("main *").first(),
        ...descend(main)
          .children()
          .toArray()
          .map((e) => $(e)),
        body.find("footer, [role=contentinfo]").not("main *").last(),
      ].filter((x) => x.length)
    : descend(body)
        .children()
        .toArray()
        .map((e) => $(e));
  const out: PlatformSection[] = [];
  for (const el of rows) {
    const node = el.get(0);
    const tag = node && "tagName" in node ? String(node.tagName).toLowerCase() : "div";
    if (!el.text().trim() && !el.find("img, picture, video, iframe, input, a").length) continue;
    const named = ["data-section", "data-component"].map((a) => el.attr(a)?.trim()).find(Boolean);
    const id = el.attr("id")?.trim();
    const cls = el.attr("class") ?? "";
    const token = named
      ? norm(named)
      : id && !/\d/.test(id)
        ? `${tag}#${id.toLowerCase()}`
        : (() => {
            const c = cls
              .split(/\s+/)
              .map(norm)
              .find((x) => x && !UTILITY.test(x));
            return c ? `${tag}.${c}` : tag;
          })();
    const viewport = PHONE_ONLY.test(cls)
      ? ("mobile" as const)
      : DESKTOP_ONLY.test(cls)
        ? ("desktop" as const)
        : undefined;
    // A run of the same row (cards, a list) is one section rendered N times.
    if (out.at(-1)?.id === token) continue;
    out.push({ id: token, ...(viewport ? { viewport } : {}) });
  }
  return out;
}

/** The page's sections, from its platform's markup when an adapter reads it, else from its landmarks. */
export function readStructure(html: string): PageStructure {
  return platformSections(html) ?? { platform: null, sections: genericSections(html) };
}

export interface PageStructure {
  platform: string | null;
  sections: PlatformSection[];
  /** Absent, as `page`: the platform's markup does not say. */
  apps?: Array<{ app: PlatformApp; in: string }>;
  page?: PlatformPage;
  /** Hosts outside the store the page loads from (`thirdPartyHosts`): set by the crawl, which knows the store's host. */
  hosts?: PageHost[];
}

/** The platform's own hosts: its CDN and APIs serve every VTEX store, so they are no app of this one. */
const PLATFORM_HOST =
  /(?:^|\.)(?:vtex(?:assets|img|commercestable|commercebeta|local|-io)?|myvtex|vtexcommerce|vtexcrm|vtexinternal)\.(?:com|com\.br|net|app)$/i;

/** A path that is a resource a script loads, not a page a person opens. */
const LOADED_FILE = /\.(?:m?js|css|json|png|gif|jpe?g|webp|svg|woff2?)$/i;
/** What a script does with the address right before it: loads it (`x.src =`, `fetch(`, `url:`, `open("GET", `). */
const LOAD_SINK =
  /(?:\bsrc|\burl|\bendpoint|\bfetch|\bimport|\bsendBeacon|\bopen\s*\(\s*["'][a-z]+["']\s*,)\s*[=:(]?\s*$/i;

/** JS comments out, strings kept: a `//` right after a quote or a `:` is inside an address, not a comment. */
const stripComments = (js: string) =>
  js.replace(
    /\/\*[\s\S]*?\*\/|<!--[\s\S]*?-->|(^|[^:"'`\\])\/\/[^\n]*/g,
    (_m, pre?: string) => pre ?? "",
  );

/**
 * The hosts outside the store a page loads from: each `<script src>` (a widget, a tag), `<iframe src>` and
 * `<img src>` (a pixel, an embed), and each address an inline script loads (the public endpoint a widget's own code
 * calls, with the ids it sends). An inline address counts only when it is a whole string literal the script loads:
 * a file it fetches, an address it assigns to `src`/`url` or passes to `fetch`, or the start of one it builds (`"…/"
 * + id`). Any other address in a script is text, not a call: a link in a comment, a documentation page in a warning,
 * a library's placeholder host (`"http://custom.transaction"`, a monitoring tool's default page name), a page the
 * script navigates to. Each was listed as a third party to reuse. Links are not services the new site calls, so `href`
 * is not read. The store's own domains (the same registrable domain, or the same name under another suffix: its
 * support site on `.com` beside a `.com.br` store) and the platform's CDN are not third parties.
 */
export function thirdPartyHosts(html: string, storeHost: string): PageHost[] {
  const own = registrableDomain(storeHost.replace(/^www\./i, "").toLowerCase());
  const ownName = own.split(".")[0];
  const out = new Map<string, PageHost>();
  const add = (raw: string, kind: PageHost["kind"]) => {
    let u: URL;
    try {
      u = new URL(raw.startsWith("//") ? `https:${raw}` : raw);
    } catch {
      return;
    }
    if (!/^https?:$/.test(u.protocol)) return;
    const host = u.hostname.toLowerCase();
    const domain = registrableDomain(host);
    if (
      domain === own ||
      domain.split(".")[0] === ownName ||
      PLATFORM_HOST.test(host) ||
      !host.includes(".")
    )
      return;
    const prev = out.get(host);
    // A script tag is stronger evidence than an address in code: it is what the widget IS.
    if (prev && (prev.kind === "script" || kind === "endpoint")) return;
    out.set(host, { host, kind, url: `${u.origin}${u.pathname}${u.search}`.slice(0, MAX_URL) });
  };
  const srcOf = (attrs: string | undefined) => attrs?.match(/\bsrc\s*=\s*["']([^"']+)["']/i)?.[1];
  for (const [, attrs] of html.matchAll(/<(?:iframe|img)\b([^>]*)>/gi)) {
    const src = srcOf(attrs);
    if (src) add(src, "endpoint");
  }
  for (const [, attrs, body] of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    const src = srcOf(attrs);
    if (src) add(src, "script");
    // JSON blobs the platform inlines (the block tree, the state) are content, not calls the page makes.
    else if (body && !/^\s*[{[]|__RUNTIME__|__STATE__/.test(body) && body.length < 200_000) {
      const js = stripComments(body);
      for (const m of js.matchAll(
        /(["'`])((?:https?:)?\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:[/?#][^\s"'`<>\\]*)?)\1(\s*\+)?/gi,
      )) {
        const url = m[2] as string;
        const path = url.replace(/^(?:https?:)?\/\/[^/?#]+/i, "").replace(/[?#].*$/, "");
        const before = js.slice(Math.max(0, (m.index ?? 0) - 40), m.index);
        if (m[3] || LOADED_FILE.test(path) || LOAD_SINK.test(before)) add(url, "endpoint");
      }
    }
  }
  return [...out.values()];
}

/**
 * Why a page's structure says nothing, or null. One anonymous `div` with no platform's markup is the
 * app shell around the page: as a template, every page of the store is the same one.
 */
export function unrecognised(s: PageStructure): string | null {
  if (!s.sections.length)
    return "no section in the server HTML: rendered client-side, or not a page";
  const only = s.sections.length === 1 ? s.sections[0]?.id : undefined;
  return !s.platform && only && /^div(?:[.#]|$)/.test(only)
    ? `structure not recognised: the whole page is one anonymous block (${only})`
    : null;
}

/**
 * A block page or a bot challenge: refused, so not read. 403 and 429 are refusals whatever they say;
 * a 200 or 503 only with a challenge's own words and little else on the page (a newsletter form's
 * captcha on a real page is not a challenge).
 */
const CHALLENGE =
  /cf-chl|challenge-platform|_Incapsula_Resource|px-captcha|captcha-delivery|Just a moment\.\.\.|Attention Required|Access Denied|Request unsuccessful|are you a robot|verify you are human|checking your browser/i;
export function blockedPage(status: number, html: string): string | null {
  if (status === 403 || status === 429) return `refused (HTTP ${status}): a block page`;
  if ((status === 200 || status === 503) && CHALLENGE.test(html)) {
    const text = cheerio.load(html)("body").text().replace(/\s+/g, " ").trim();
    if (text.length < 1500) return `a bot challenge (HTTP ${status}), not the page`;
  }
  return null;
}

// ---- building it ----------------------------------------------------------------------------------

/** What the crawl hands over: the routes it knew, and each page it requested. */
export interface CrawlRecord {
  prod: string;
  startedAt: string;
  finishedAt: string;
  bounds: InventoryBounds;
  partial?: { reason: string; left: number };
  sitemaps: Inventory["sitemaps"];
  outOfScope: number;
  /** In the order found. */
  routes: Map<
    string,
    { kind: PageKind; kindFrom?: "page" | "url"; found: RouteSource[]; linkedFrom: string[] }
  >;
  /** Each request: its status, where it redirected, why it was not read, and what a read page held. */
  reads: Map<
    string,
    {
      /** Absent: not requested (robots.txt). */
      status?: number;
      redirect?: string;
      notRead?: string;
      error?: string;
      sameAs?: string;
      structure?: PageStructure;
    }
  >;
}

const signatureOf = (kind: string, sections: PlatformSection[]) =>
  `${kind}|${sections
    .filter((s) => !s.viewport)
    .map((s) => s.id)
    .join(">")}`;

export function buildInventory(c: CrawlRecord): Inventory {
  const kinds: Inventory["kinds"] = {};
  for (const [path, r] of c.routes) {
    const k = kinds[r.kind] ?? { routes: 0, requested: 0, read: 0 };
    kinds[r.kind] = k;
    k.routes++;
    const read = c.reads.get(path);
    if (read) k.requested++;
    if (read?.structure) k.read++;
  }

  // Templates: by kind, then by signature. Pages read in route order, so examples are the first found.
  const byId = new Map<string, InventoryTemplate>();
  const sectionMeta = new Map<string, PlatformSection>();
  const templateOf = new Map<string, string>();
  const platforms = new Map<string, number>();
  for (const [path, r] of c.routes) {
    const s = c.reads.get(path)?.structure;
    if (!s) continue;
    if (s.platform) platforms.set(s.platform, (platforms.get(s.platform) ?? 0) + 1);
    const sig = signatureOf(r.kind, s.sections);
    const id = `${r.kind}-${createHash("sha1").update(sig).digest("hex").slice(0, 8)}`;
    const t = byId.get(id) ?? {
      id,
      kind: r.kind,
      sections: s.sections.filter((x) => !x.viewport).map((x) => x.id),
      viewportOnly: [],
      count: 0,
      examples: [],
      members: [],
      of: { routes: kinds[r.kind]?.routes ?? 0, read: kinds[r.kind]?.read ?? 0 },
    };
    t.count++;
    if (t.examples.length < MAX_EXAMPLES) t.examples.push(path);
    if (t.members.length < MAX_MEMBERS) t.members.push(path);
    for (const x of s.sections) {
      if (x.viewport && !t.viewportOnly.includes(x.id)) t.viewportOnly.push(x.id);
      if (!sectionMeta.has(x.id)) sectionMeta.set(x.id, x);
    }
    byId.set(id, t);
    templateOf.set(path, id);
  }
  const templates = [...byId.values()];

  const sections: InventorySection[] = [...sectionMeta.values()].map((s) => {
    const ts = templates
      .filter((t) => t.sections.includes(s.id) || t.viewportOnly.includes(s.id))
      .map((t) => t.id);
    // `viewport` describes one rendering, and a section phone-only on one template may be on every
    // viewport on another: kept only when every template agrees, which here means it is never in a signature.
    const { viewport, ...rest } = s;
    const everywhere = templates.some((t) => t.sections.includes(s.id));
    return {
      ...rest,
      ...(viewport && !everywhere ? { viewport } : {}),
      templates: ts,
      repeats: ts.length,
    };
  });

  const apps = new Map<string, InventoryApp>();
  const seenOn = (a: InventoryApp, path: string, template: string, line: string) => {
    if (!a.templates.includes(template)) a.templates.push(template);
    a.pages ??= [];
    if (!a.pages.includes(path) && a.pages.length < MAX_APP_PAGES) a.pages.push(path);
    a.evidence ??= [];
    if (!a.evidence.includes(line) && a.evidence.length < MAX_EVIDENCE) a.evidence.push(line);
  };
  let treeRead = 0;
  for (const [path, template] of templateOf) {
    const s = c.reads.get(path)?.structure;
    // The block tree was read when the platform's adapter handed over its apps (an empty list included).
    if (s?.apps) treeRead++;
    const uses =
      s?.apps ?? s?.sections.flatMap((x) => (x.app ? [{ app: x.app, in: x.id }] : [])) ?? [];
    for (const { app, in: where } of uses) {
      const key = `${app.vendor}.${app.name}@${app.major}`;
      const a = apps.get(key) ?? { ...app, sections: [], templates: [], decision: null };
      if (!a.sections.includes(where)) a.sections.push(where);
      seenOn(a, path, template, `block tree: ${app.vendor}.${app.name}@${app.major}.x in ${where}`);
      apps.set(key, a);
    }
  }
  // Hosts the pages load from. One that names an app's vendor is that app's service (how a reuse calls it);
  // any other is a third party of its own, known only by its host: a tag, a chat, a widget with no block.
  const compact = (x: string) => x.toLowerCase().replace(/[^a-z0-9]/g, "");
  for (const [path, template] of templateOf) {
    for (const h of c.reads.get(path)?.structure?.hosts ?? []) {
      const name = compact(h.host);
      const owner = [...apps.values()].find(
        (a) =>
          a.origin !== "native" &&
          a.major !== undefined &&
          compact(a.vendor).length >= 4 &&
          name.includes(compact(a.vendor)),
      );
      const domain = registrableDomain(h.host);
      const a = owner ??
        apps.get(`host:${domain}`) ?? {
          vendor: domain,
          name: domain,
          origin: "third-party" as const,
          sections: [],
          templates: [],
          decision: null,
        };
      a.hosts ??= [];
      if (!a.hosts.some((x) => x.host === h.host)) a.hosts.push(h);
      seenOn(a, path, template, `${h.kind}: ${h.url}`);
      if (!owner) apps.set(`host:${domain}`, a);
    }
  }

  const routes: InventoryRoute[] = [];
  for (const [path, r] of c.routes) {
    if (routes.length >= MAX_ROUTES_KEPT) break;
    const read = c.reads.get(path);
    routes.push({
      path,
      kind: r.kind,
      kindFrom: r.kindFrom ?? "url",
      found: r.found,
      ...(read?.status !== undefined ? { status: read.status } : {}),
      ...(read?.redirect ? { redirect: read.redirect } : {}),
      ...(read?.notRead ? { notRead: read.notRead } : {}),
      ...(read?.sameAs ? { sameAs: read.sameAs } : {}),
      ...(templateOf.has(path) ? { template: templateOf.get(path) } : {}),
      ...(r.linkedFrom.length ? { linkedFrom: r.linkedFrom.slice(0, MAX_LINKED_FROM) } : {}),
    });
  }

  const pagesRead = templateOf.size;
  const attention: AttentionItem[] = [];
  const hasSitemap = c.sitemaps.urls > 0;
  for (const [path, r] of c.routes) {
    const read = c.reads.get(path);
    const linked = r.linkedFrom.length
      ? `, linked from ${r.linkedFrom.slice(0, 3).join(", ")}`
      : "";
    if (read?.sameAs) {
      attention.push({
        type: "home-copy",
        path,
        detail: `HTTP 200 with the page of ${read.sameAs}: a broken address, not a page${linked}`,
      });
      continue;
    }
    if (r.kind === "other" && templateOf.has(path))
      attention.push({
        type: "landing",
        path,
        detail: `no storefront kind: a landing or content page (template ${templateOf.get(path)})`,
      });
    // Only for landing and content pages: products and categories are linked from listings this crawl
    // reads one level of, so "linked from nowhere" would be true of most of them and mean nothing.
    const orphan =
      r.kind === "other" && r.found.includes("sitemap") && !r.linkedFrom.length && pagesRead
        ? `in the sitemap, linked from none of the ${pagesRead} pages read`
        : null;
    // One route, one item: that it redirects says more than that nothing links to it.
    if (orphan && !read?.redirect) attention.push({ type: "orphan", path, detail: orphan });
    if (
      hasSitemap &&
      path !== "/" &&
      !r.found.includes("sitemap") &&
      (r.found.includes("nav") || r.found.includes("crawl"))
    )
      attention.push({ type: "unlisted", path, detail: `linked but not in the sitemap${linked}` });
    if (!read) continue;
    if (read.redirect)
      attention.push({
        type: "redirect",
        path,
        detail: `HTTP ${read.status ?? "?"} → ${read.redirect}${orphan ? `; ${orphan}` : ""}`,
      });
    else if (read.error) attention.push({ type: "error", path, detail: `${read.error}${linked}` });
    else if (read.notRead) attention.push({ type: "not-read", path, detail: read.notRead });
  }
  if (!hasSitemap)
    attention.push({
      type: "error",
      path: "/sitemap.xml",
      detail: "no sitemap answered: every route came from links or the platform",
    });

  const top = [...platforms.entries()].sort((a, b) => b[1] - a[1])[0];
  return {
    version: 1,
    prod: c.prod,
    startedAt: c.startedAt,
    finishedAt: c.finishedAt,
    platform: top?.[0] ?? null,
    status: c.partial ? "partial" : "complete",
    ...(c.partial ? { partial: c.partial } : {}),
    bounds: c.bounds,
    sitemaps: c.sitemaps,
    kinds,
    outOfScope: c.outOfScope,
    routesTotal: c.routes.size,
    routes,
    templates,
    sections,
    attention,
    apps: [...apps.values()],
    appsRead: treeRead
      ? { state: "read" }
      : {
          state: "not-read",
          why: templateOf.size
            ? `no page read carried a block tree (${top?.[0] ?? "no platform recognised"}): its apps were not listed, only the hosts its pages load from`
            : "no page was read",
        },
  };
}

export function loadInventory(dir: string): Inventory | null {
  const p = join(dir, INVENTORY_FILE);
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, "utf8")) as Inventory;
  } catch {
    return null;
  }
}

export function saveInventory(dir: string, inv: Inventory): void {
  const p = join(dir, INVENTORY_FILE);
  writeFileSync(`${p}.tmp`, `${JSON.stringify(inv, null, 2)}\n`);
  renameSync(`${p}.tmp`, p);
}

// ---- progress -------------------------------------------------------------------------------------

/** A plan row's statuses that mean the section was migrated (ported, or settled as-is / upgraded). */
const MIGRATED = new Set(["partial", "done", "as-is", "upgrade"]);
/** Left out by a decision: shown beside the number with its reason, never counted as migrated. */
const LEFT_OUT = new Set(["skipped", "vanished"]);

export interface TemplateProgress {
  id: string;
  kind: string;
  sections: number;
  migrated: number;
  pending: number;
  leftOut: Array<{ section: string; status: string; reason: string }>;
  /** Sections no plan row names: counted pending. */
  unplanned: string[];
  /** migrated / sections; null = not measured (no plan, or no section read). */
  pct: number | null;
  /**
   * The newest parity score of a plan page standing for it; null = no run measured one. `said`: its groups in words
   * (`groupsSaid`); `atTarget` is absent when no target is recorded.
   */
  score: {
    value: number | null;
    page: string;
    runId: string;
    said?: string;
    atTarget?: boolean;
  } | null;
  /** A plan page stands for it; false = an open item: the plan does not cover this template. */
  covered: boolean;
  /**
   * Its sections the score does not cover: an app of theirs was left out (#1067). Listed beside `score`
   * always, so a number that skipped a section never reads as the whole template. Absent = none.
   */
  notCovered?: NotCovered[];
}

export interface InventoryProgress {
  /** False with no inventory or no plan: every figure below is then null ("not measured"). */
  measured: boolean;
  why?: string;
  inventory: {
    status: Inventory["status"];
    partial?: Inventory["partial"];
    finishedAt: string;
  } | null;
  store: {
    /** Mean of the templates' pct: each template counts once, whatever its number of routes. */
    pct: number | null;
    weighting: "each template once";
    templates: number;
    measuredTemplates: number;
  };
  templates: TemplateProgress[];
  /** Templates no plan page stands for: the plan must cover the inventory. */
  uncovered: string[];
  /** Plan rows that name no section the inventory saw: listed, never counted. */
  stale: string[];
}

type PlanLike = Pick<MigrationPlan, "pages" | "components">;
type Row = PlanLike["components"][number];

const rowNames = (c: Row): string[] =>
  [c.name, c.liveType, c.liveName, ...(c.aliases ?? [])]
    .filter((x): x is string => typeof x === "string" && !!x)
    .map((x) => x.toLowerCase());

/**
 * Per template: its sections against the plan's rows. The denominator is the inventory's sections,
 * all of them: a section left out by decision stays in it and is not migrated, so a decision cannot
 * raise the number; it is listed beside with its reason. A section with no plan row is pending.
 *
 * The store figure weights each template once. A figure by routes is not given: the routes of a kind
 * are sampled, not read, and the product template's thousands of routes would make the store's
 * number the product page's.
 */
export function inventoryProgress(
  inv: Inventory | null,
  plan: PlanLike | null,
  scores: Map<
    string,
    { score: number | null; runId: string; said?: string; atTarget?: boolean }
  > = new Map(),
  /** Sections whose app the owner left out (`notCoveredBy`): left out like a skipped row, with the app's reason. */
  appsLeftOut: NotCovered[] = [],
): InventoryProgress {
  const empty = (why: string): InventoryProgress => ({
    measured: false,
    why,
    inventory: inv
      ? {
          status: inv.status,
          ...(inv.partial ? { partial: inv.partial } : {}),
          finishedAt: inv.finishedAt,
        }
      : null,
    store: {
      pct: null,
      weighting: "each template once",
      templates: inv?.templates.length ?? 0,
      measuredTemplates: 0,
    },
    templates: [],
    uncovered: [],
    stale: [],
  });
  if (!inv) return empty("no inventory: run `parity inventory --prod <url>`");
  if (!inv.templates.length) return empty("the inventory read no template");
  const meta = new Map(inv.sections.map((s) => [s.id, s]));
  const keysOf = (id: string) =>
    [id, meta.get(id)?.component, meta.get(id)?.block]
      .filter((x): x is string => !!x)
      .map((x) => x.toLowerCase());
  const rowFor = (id: string): Row | undefined => {
    const keys = keysOf(id);
    return plan?.components.find((c) => rowNames(c).some((n) => keys.includes(n)));
  };
  const byKind = new Map<string, number>();
  for (const t of inv.templates) byKind.set(t.kind, (byKind.get(t.kind) ?? 0) + 1);

  const templates: TemplateProgress[] = inv.templates.map((t) => {
    const all = [...t.sections, ...t.viewportOnly];
    const leftOut: TemplateProgress["leftOut"] = [];
    const unplanned: string[] = [];
    let migrated = 0;
    const notCovered = appsLeftOut.filter((n) => all.includes(n.section));
    for (const id of all) {
      const row = rowFor(id);
      const app = notCovered.find((n) => n.section === id);
      if (app)
        leftOut.push({ section: id, status: "app left out", reason: `app ${app.app}: ${app.why}` });
      else if (!row) unplanned.push(id);
      else if (LEFT_OUT.has(row.status))
        leftOut.push({
          section: id,
          status: row.status,
          reason: row.reference?.note?.trim() || `marked ${row.status}, no reason written`,
        });
      else if (MIGRATED.has(row.status) || row.verified?.verdict === "pass") migrated++;
    }
    const members = new Set(t.members.map(normPath));
    const pages = (plan?.pages ?? []).filter(
      (p) => members.has(normPath(p.path)) || (byKind.get(t.kind) === 1 && p.kind === t.kind),
    );
    const scored = pages.map((p) => ({ page: p.path, r: scores.get(p.path) })).find((x) => x.r);
    return {
      id: t.id,
      kind: t.kind,
      sections: all.length,
      migrated,
      pending: all.length - migrated - leftOut.length,
      leftOut,
      unplanned,
      pct: plan && all.length ? Math.round((migrated / all.length) * 100) : null,
      score: scored?.r
        ? {
            ...{ value: scored.r.score, page: scored.page, runId: scored.r.runId },
            ...(scored.r.said ? { said: scored.r.said } : {}),
            ...(scored.r.atTarget === undefined ? {} : { atTarget: scored.r.atTarget }),
          }
        : null,
      covered: pages.length > 0,
      ...(notCovered.length ? { notCovered } : {}),
    };
  });
  if (!plan) return { ...empty("no plan: nothing says what was migrated"), templates };
  const seen = new Set(inv.sections.flatMap((s) => keysOf(s.id)));
  const measuredT = templates.filter((t) => t.pct !== null);
  return {
    measured: measuredT.length > 0,
    ...(measuredT.length ? {} : { why: "no template has a section read" }),
    inventory: {
      status: inv.status,
      ...(inv.partial ? { partial: inv.partial } : {}),
      finishedAt: inv.finishedAt,
    },
    store: {
      pct: measuredT.length
        ? Math.round(measuredT.reduce((s, t) => s + (t.pct as number), 0) / measuredT.length)
        : null,
      weighting: "each template once",
      templates: templates.length,
      measuredTemplates: measuredT.length,
    },
    templates,
    uncovered: templates.filter((t) => !t.covered).map((t) => t.id),
    stale: plan.components.filter((c) => !rowNames(c).some((n) => seen.has(n))).map((c) => c.name),
  };
}
