/**
 * The content a VTEX IO store showed on its live pages, as decofiles of the `faststore-deco-file` target: what a
 * store whose repository and IO configuration nobody can read still tells anyone who opens it.
 *
 * Input is what the capture already wrote: the block tree it read from `window.__RUNTIME__` (`blocks.json`, each
 * block's resolved props), which page each tree root was seen on, each page's `<head>`, and the images it downloaded
 * (`assets/content/`). Output is the files, the images to copy and the open items. Pure and deterministic: the same
 * capture gives the same bytes, so a second run commits nothing.
 *
 * What holds:
 *   - Nothing is invented. A field is written only from a prop the block had; a block this does not know, and that
 *     carries text, is an open item naming its tree path, never a guessed section.
 *   - What the outside cannot know is open, with where it was seen: content under a condition or a visibility
 *     layout (a segment, a schedule, a session: the capture saw one side), and which products a collection id holds.
 *   - The section keys are the template's (`site/sections/<Name>.tsx`, `.deco/index.ts`). A page may name a section
 *     the target has not ported yet: the caller lists those as open, and the page renders without it until then.
 *   - A downloaded image is taken into `public/content/` and referenced by its site path; one that was not
 *     downloaded keeps its source URL, and is open: it still depends on the source's CDN.
 */
import type { PageKind } from "../../engine/sitemap-discover.ts";
import type { VtexBlock } from "./runtime.ts";

export interface LivePage {
  path: string;
  kind: PageKind;
  /** The block-tree roots (`store.home`, `store.search#category`) read on this page; absent on older captures. */
  vtexRoots?: string[];
  head?: { title?: string; description?: string };
}

export interface OpenItem {
  /** The page it was seen on; null for a block of the header or the footer, seen on every page. */
  page: string | null;
  /** The tree path of the block it was seen at. */
  at: string;
  what: string;
}

export interface DecofileSet {
  /** Target-relative path → the decofile's JSON. */
  files: Record<string, unknown>;
  /** Images to copy: capture-relative `from` (`assets/content/x.jpg`) → target-relative `to`. */
  assets: Array<{ from: string; to: string }>;
  pages: Array<{ path: string; file: string; sections: string[] }>;
  /** Captured pages none of whose blocks were seen: nothing to write. */
  unsourced: string[];
  open: OpenItem[];
}

export const PAGES_DIR = ".deco/blocks";
export const CONTENT_ASSETS = "public/content";
const key = (name: string) => `site/sections/${name}.tsx`;

type Props = Record<string, unknown>;
const str = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim() ? v.trim() : undefined;
/** The first of these props that is a non-empty string. */
const pick = (p: Props | null, ...names: string[]): string | undefined => {
  for (const n of names) {
    const v = str(p?.[n]);
    if (v) return v;
  }
  return undefined;
};
const strings = (v: unknown): string[] =>
  typeof v === "string"
    ? [v]
    : Array.isArray(v)
      ? v.flatMap(strings)
      : v && typeof v === "object"
        ? Object.values(v).flatMap(strings)
        : [];
/** Drops undefined values, so a field nobody saw is absent rather than `null`. */
const compact = <T extends Props>(o: T): T =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;

const head = (b: VtexBlock) => b.blockName.split(".")[0] ?? b.blockName;
/** The page template a block belongs to (`store.home`): its tree path's first segment, a block of its own or not. */
export const rootOf = (treePath: string) => treePath.split("/")[0] ?? treePath;
const LAYOUT = /^(header|footer)/;
/** Layout plumbing: its children are the content. */
const CONTAINER =
  /^(flex-layout|responsive-layout|stack-layout|sticky-layout|tab-layout|disclosure-layout|modal-layout|drawer|overlay-layout|__fold__|store|blog|condition-layout|experimental__visibility-layout|visibility-layout|search-result-layout|search-layout|product-summary-list)$/;
/** A layout that shows its children only under a condition the capture saw one side of. */
const CONDITIONAL =
  /^(condition-layout|condition|experimental__visibility-layout|visibility-layout)$/;
const MOBILE = /^responsive-layout\.(mobile|phone)$/;
/** A slot IO puts around a page's rows: where a store's header and footer are. */
const SLOT = /^\$(before|after)_/;
const LINK = /^(menu-item|link|link\.\w+)$/;

/** A link as a block holds it: `menu-item`'s `itemProps`, a `link`'s `label`/`href`. */
function linkOf(b: VtexBlock): { label: string; href: string } | null {
  const p = b.props;
  const item = (p?.itemProps && typeof p.itemProps === "object" ? p.itemProps : p) as Props | null;
  const label = pick(item, "text", "label", "title") ?? pick(p, "text", "label", "title");
  const href = pick(item, "href", "url") ?? pick(p, "href", "url");
  return label && href ? { label, href } : null;
}

/** The slug of a page's decofile name: `/` is `home`, `/s` `search`, the product template `product`. */
export function pageSlug(path: string): string {
  if (path === "/") return "home";
  return (
    path
      .replace(/^\/+|\/+$/g, "")
      .replace(/[:*]/g, "")
      .replace(/[^\w-]+/g, "-")
      .replace(/-+/g, "-")
      .toLowerCase() || "home"
  );
}

/** The path the page answers: a product page is the template every product URL takes, not the one product seen. */
export const routeOf = (p: { path: string; kind: string }) =>
  p.kind === "pdp" ? "/:slug/p" : p.kind === "search" ? "/s" : p.path;

/** One page's decofile, as the target's catch-all route reads it. */
export const pageDecofile = (
  route: string,
  head: LivePage["head"],
  sections: Array<{ __resolveType: string }>,
) => ({
  __resolveType: "page",
  name: head?.title ?? route,
  path: route,
  seo: compact({
    __resolveType: "site/sections/Seo.ts",
    title: head?.title,
    description: head?.description,
  }),
  sections,
});

export function buildDecofiles(input: {
  pages: LivePage[];
  blocks: VtexBlock[];
  /** Absolute image URL → capture-relative file the capture downloaded it to. */
  images: Record<string, string>;
}): DecofileSet {
  const { blocks } = input;
  const order = new Map(blocks.map((b, i) => [b.treePath, i]));
  const children = new Map<string, VtexBlock[]>();
  for (const b of blocks) {
    if (!b.parent) continue;
    const list = children.get(b.parent);
    if (list) list.push(b);
    else children.set(b.parent, [b]);
  }
  for (const list of children.values())
    list.sort((a, b) => (order.get(a.treePath) ?? 0) - (order.get(b.treePath) ?? 0));
  const kidsAt = (treePath: string) => children.get(treePath) ?? [];
  const kids = (b: VtexBlock) => kidsAt(b.treePath);
  const descendants = (b: VtexBlock): VtexBlock[] => kids(b).flatMap((k) => [k, ...descendants(k)]);

  const open: OpenItem[] = [];
  const assets = new Map<string, string>();
  const say = (page: string | null, b: VtexBlock, what: string) =>
    open.push({ page, at: b.treePath, what });

  /** Every image string in `v` taken into the target, or left on the source's CDN and said. */
  const rehost = (v: unknown, page: string | null, at: VtexBlock): unknown => {
    if (typeof v === "string") {
      const local = input.images[v.trim()];
      if (local) {
        const name = local.split("/").at(-1) as string;
        assets.set(local, `${CONTENT_ASSETS}/${name}`);
        return `/content/${name}`;
      }
      if (/^https?:\/\/[^\s]*(vtexassets\.com|vteximg\.com\.br|\/arquivos\/)/i.test(v))
        say(page, at, `image ${v} was not downloaded: it is still served by the source's CDN`);
      return v;
    }
    if (Array.isArray(v)) return v.map((x) => rehost(x, page, at));
    if (v && typeof v === "object")
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, rehost(x, page, at)]));
    return v;
  };

  type Section = { __resolveType: string } & Props;
  const section = (name: string, props: Props, page: string | null, at: VtexBlock): Section => ({
    __resolveType: key(name),
    ...(rehost(compact(props), page, at) as Props),
  });

  /** The sections one block stands for, walking into layouts. */
  const sectionsOf = (b: VtexBlock, page: string): Section[] => {
    const h = head(b);
    const p = b.props;
    if (MOBILE.test(b.blockName)) {
      // The desktop branch holds the same content: writing both would show it twice.
      if (kids(b).length)
        say(page, b, "the mobile-only branch is not written; the desktop branch is");
      return [];
    }
    if (CONDITIONAL.test(h) || CONDITIONAL.test(b.blockName))
      say(
        page,
        b,
        "content under a condition (segment, schedule or session): only what this visit saw is written",
      );
    if (h === "rich-text") {
      const text = pick(p, "text");
      return text ? [section("RichText", { content: text }, page, b)] : [];
    }
    if (h === "info-card")
      return [
        section(
          "Hero",
          {
            title: pick(p, "headline"),
            subtitle: pick(p, "subhead"),
            ctaLabel: pick(p, "callToActionText"),
            ctaHref: pick(p, "callToActionUrl"),
            image: pick(p, "imageUrl", "mobileImageUrl"),
          },
          page,
          b,
        ),
      ];
    if (h === "image") {
      const src = pick(p, "src", "imageUrl");
      if (!src) return [];
      const link = p?.link && typeof p.link === "object" ? (p.link as Props) : null;
      return [
        section("Image", { src, alt: pick(p, "alt", "title"), href: pick(link, "url") }, page, b),
      ];
    }
    if (/^(slider-layout|carousel)$/.test(h) || b.blockName === "list-context.image-list") {
      const fromProp = Array.isArray(p?.images) ? (p.images as Props[]) : [];
      const fromKids = descendants(b)
        .filter((d) => head(d) === "image")
        .map((d) => d.props ?? {});
      const slides = [...fromProp, ...fromKids].flatMap((x) => {
        const image = pick(x, "image", "src", "imageUrl");
        if (!image) return [];
        const link = x.link && typeof x.link === "object" ? (x.link as Props) : null;
        return [
          compact({
            image,
            alt: pick(x, "alt", "description"),
            href: pick(link, "url") ?? pick(x, "url"),
          }),
        ];
      });
      if (slides.length) return [section("BannerCarousel", { slides }, page, b)];
      return kids(b).flatMap((k) => sectionsOf(k, page));
    }
    if (h === "shelf" || b.blockName === "list-context.product-list" || h === "product-list") {
      const collection = pick(p, "collection");
      if (collection)
        say(
          page,
          b,
          `shelf by collection ${collection}: which products the collection holds is set in the VTEX admin, which this run cannot read; the shelf keeps the id as seen`,
        );
      const count = typeof p?.maxItems === "number" ? p.maxItems : undefined;
      return [
        section(
          "ProductShelf",
          {
            collection,
            category: pick(p, "category"),
            query: pick(p, "fullText", "query"),
            orderBy: pick(p, "orderBy"),
            count,
            hideUnavailableItems:
              typeof p?.hideUnavailableItems === "boolean" ? p.hideUnavailableItems : undefined,
          },
          page,
          b,
        ),
      ];
    }
    if (CONTAINER.test(h) || kids(b).length) return kids(b).flatMap((k) => sectionsOf(k, page));
    const text = strings(p).filter((s) => /[a-z]{3}/i.test(s) && !/^[\w-]+$/.test(s));
    if (text.length)
      say(
        page,
        b,
        `not placed: ${b.blockName} holds ${text.length} text field(s) no section here maps`,
      );
    return [];
  };

  // ---- the header and the footer: one decofile each, from the first page that has them ---------------------------
  const files: Record<string, unknown> = {};
  /**
   * The blocks the header (or footer) is made of, on the first page that has one: a row of the page named so, or what
   * sits in the slot IO serialises it in (`store.home/$before_header.full/header.full`, `store.home/$after_footer/…`,
   * as `engine/platforms/vtex.ts` reads it). The capture drops the slot itself (`readVtexBlockTree`), so what was in
   * one has a parent no block stands for: read as a row of the page, the header of a real store was never written.
   */
  const layoutOf = (prefix: "header" | "footer"): VtexBlock[] => {
    const slotted = (b: VtexBlock) => {
      const root = rootOf(b.treePath);
      if (!b.parent || b.parent === root) return null;
      const slot = b.parent.slice(root.length + 1);
      return b.parent === `${root}/${slot}` && SLOT.test(slot) ? slot : null;
    };
    const top = (b: VtexBlock) => {
      if (b.parent === rootOf(b.treePath)) return head(b).startsWith(prefix);
      const slot = slotted(b);
      return slot !== null && (slot.includes(prefix) || head(b).startsWith(prefix));
    };
    const first = blocks.find(top);
    if (!first) return [];
    return slotted(first) ? blocks.filter((b) => b.parent === first.parent && top(b)) : [first];
  };
  const within = (tops: VtexBlock[]) => tops.flatMap((t) => [t, ...descendants(t)]);
  /** The same link twice (a desktop and a mobile menu of one header) is one link. */
  const once = <T>(xs: T[]): T[] => [...new Map(xs.map((x) => [JSON.stringify(x), x])).values()];
  const headers = layoutOf("header");
  const header = headers[0];
  if (header) {
    const all = within(headers);
    const links = once(all.filter((d) => LINK.test(d.blockName)).flatMap((d) => linkOf(d) ?? []));
    const logo = all.find((d) => head(d) === "logo");
    files[`${PAGES_DIR}/Header.json`] = section(
      "Header",
      {
        logoText: pick(logo?.props ?? null, "title", "alt"),
        logo: pick(logo?.props ?? null, "url", "src"),
        links: links.length ? links : undefined,
      },
      null,
      header,
    );
  }
  const footers = layoutOf("footer");
  const footer = footers[0];
  if (footer) {
    // A column is a menu (or a list of links) under the footer, headed by the text right before it, if any.
    const columns: Array<{ heading: string; links: Array<{ label: string; href: string }> }> = [];
    let copyright: string | undefined;
    for (const d of within(footers)) {
      if (/^(menu|vtex\.menu)$/.test(head(d)) || d.blockName === "list-context.link-list") {
        const links = descendants(d)
          .filter((x) => LINK.test(x.blockName))
          .flatMap((x) => linkOf(x) ?? []);
        if (links.length)
          columns.push({ heading: pick(d.props, "title", "label") ?? "", links: once(links) });
      } else if (head(d) === "rich-text" && /©|\(c\)|copyright/i.test(pick(d.props, "text") ?? ""))
        copyright = pick(d.props, "text");
    }
    files[`${PAGES_DIR}/Footer.json`] = section(
      "Footer",
      { columns: columns.length ? once(columns) : undefined, copyright },
      null,
      footer,
    );
  }

  // ---- one decofile per page route ---------------------------------------------------------------------------------
  const pages: DecofileSet["pages"] = [];
  const unsourced: string[] = [];
  const seenRoutes = new Set<string>();
  for (const page of input.pages) {
    const route = routeOf(page);
    if (seenRoutes.has(route)) continue;
    const mine = [...new Set(page.vtexRoots ?? [])].filter((r) => kidsAt(r).length);
    if (!mine.length) {
      unsourced.push(page.path);
      continue;
    }
    seenRoutes.add(route);
    const top = mine.flatMap((r) => kidsAt(r));
    const first = top[0] as VtexBlock;
    const sections = top
      .filter((k) => !LAYOUT.test(head(k)))
      .flatMap((k) => {
        const said = open.length;
        const got = sectionsOf(k, page.path);
        // A row that gives no section and says why not would leave the page with no trace of it: a third party's
        // widget holds no text of its own, and is exactly the one a person has to decide about.
        if (!got.length && open.length === said)
          say(
            page.path,
            k,
            `nothing written for ${k.blockName}${k.component ? ` (${k.component.split("/")[0]})` : ""}: none of its props maps a section here, so the page has no block for it`,
          );
        return got;
      });
    // The product and the listing come from the URL at request time (the store's public search), not from the page.
    const listing =
      page.kind === "plp" ||
      page.kind === "search" ||
      mine.some((r) => r.startsWith("store.search"));
    if (page.kind === "pdp") sections.unshift(section("ProductDetails", {}, page.path, first));
    else if (listing) sections.unshift(section("ProductGallery", {}, page.path, first));
    if (listing && page.kind !== "search")
      say(
        page.path,
        first,
        `a listing at ${page.path}: every other category path needs a page of its own or a route pattern`,
      );
    const file = `${PAGES_DIR}/pages-${pageSlug(route)}.json`;
    files[file] = pageDecofile(route, page.head, sections);
    pages.push({ path: page.path, file, sections: sections.map((s) => s.__resolveType) });
  }
  return {
    files,
    assets: [...assets]
      .map(([from, to]) => ({ from, to }))
      .sort((a, b) => a.to.localeCompare(b.to)),
    pages,
    unsourced,
    open,
  };
}

/** The bytes of one decofile: two-space JSON and a final newline, the template's own. */
export const decofileText = (json: unknown) => `${JSON.stringify(json, null, 2)}\n`;

/** The `site/sections/*.tsx` keys a `.deco/index.ts` registers: read as text, the way it is written. */
export function registeredSections(indexTs: string): Set<string> {
  return new Set(
    [...indexTs.matchAll(/["'](site\/sections\/[\w/-]+\.tsx?)["']\s*:/g)].map(
      (m) => m[1] as string,
    ),
  );
}

/**
 * What the capture's detector calls the element each section above renders (its row's `role`, else its name), in the
 * order a row is tried against them: a `hero` is the `Hero` an info card writes when the page has one, else the
 * carousel it is on a store whose first banner is a slider. Kept beside the code that writes each section, so a
 * section added there is joined here, not in a table of the porter's own (#1078).
 */
const DETECTED: Array<[string, RegExp]> = [
  ["Header", /^header/],
  ["Footer", /^footer/],
  ["Hero", /^hero/],
  ["BannerCarousel", /^(banner|carousel|slider|slideshow|hero)/],
  ["Image", /^(image|banner|picture)/],
  ["ProductShelf", /^(shelf|product-?(list|shelf|carousel|summary)|products)/],
  ["ProductDetails", /^(pdp|buy|product-?(details|info|page|main))/],
  ["ProductGallery", /^(gallery|plp|listing|search-?result|product-?(grid|gallery))/],
  ["RichText", /^(text|rich-?text|promo|paragraph|content)/],
];

/** `site/sections/BannerCarousel.tsx` → `BannerCarousel`. */
export const sectionName = (k: string) => /^site\/sections\/(.+)\.tsx?$/.exec(k)?.[1] ?? k;
const norm = (p: string) => p.replace(/\/+$/, "") || "/";

export interface SectionKeys {
  /** Each row and the keys the content will name it by; empty = no section of the content maps it. */
  rows: Record<string, string[]>;
  /** Each key the content names and the props its decofiles carry. */
  props: Record<string, string[]>;
  /** Each written page and the keys it names, its layout's included. */
  pages: Record<string, string[]>;
}

/**
 * The section keys the content will use, joined to the plan's rows before anything is ported: the same
 * `buildDecofiles` output the content step writes, so a porter registers exactly what a page will name.
 */
export function sectionKeys(
  set: DecofileSet,
  rows: Array<{ name: string; role?: string; scope?: string | null }>,
  pages: Array<{ path: string; components?: string[] }>,
): SectionKeys {
  const props: Record<string, string[]> = {};
  const note = (s: unknown) => {
    if (!s || typeof s !== "object") return;
    const { __resolveType: k, ...rest } = s as Props;
    if (typeof k !== "string" || !k.startsWith("site/sections/")) return;
    props[k] = [...new Set([...(props[k] ?? []), ...Object.keys(rest)])].sort();
  };
  for (const json of Object.values(set.files)) {
    const sections = (json as Props).sections;
    if (Array.isArray(sections)) sections.forEach(note);
    else note(json);
  }
  const layout = ["Header", "Footer"].map(key).filter((k) => props[k]);
  const written: Record<string, string[]> = {};
  for (const p of set.pages) written[norm(p.path)] = [...new Set([...p.sections, ...layout])];
  const pick = (keys: string[], r: { name: string; role?: string }) => {
    const as = (r.role || r.name).toLowerCase();
    const exact = keys.find((k) => sectionName(k).toLowerCase() === as);
    if (exact) return exact;
    for (const [name, re] of DETECTED)
      if (keys.includes(key(name)) && re.test(as)) return key(name);
    return undefined;
  };
  const out: Record<string, string[]> = {};
  for (const r of rows) {
    const on =
      r.scope === "global"
        ? [layout]
        : pages
            .filter((p) => p.components?.some((c) => c.toLowerCase() === r.name.toLowerCase()))
            .map((p) => written[norm(p.path)] ?? []);
    out[r.name] = [...new Set(on.flatMap((keys) => pick(keys, r) ?? []))];
  }
  return { rows: out, props, pages: written };
}
