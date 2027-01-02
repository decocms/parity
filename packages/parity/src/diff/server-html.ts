/**
 * The HTML two servers sent, reduced to what a person wrote and compared (#999 d): elements in their order,
 * classes, attributes and text. What a framework adds is taken out by `SERVER_HTML_RULES` and nothing else: every
 * rule is listed in the report with how much it touched on each side, so a difference that was hidden can be found.
 *
 * Attributes and classes are compared as sets (their order means nothing), `style` by its declarations, whitespace
 * collapsed. Only `<body>`: the head is `meta-seo-parity`'s.
 */
import type * as cheerio from "cheerio";
import { diffArrays } from "diff";
import { PAGE_SECTION_ADAPTERS, type PageSectionAdapter } from "../engine/platforms/index.ts";
import { loadHtml } from "./load-html.ts";

export const SERVER_HTML_RULES = {
  machinery: "script, style, link, meta, template and noscript elements are left out",
  comments: "HTML comments (hydration and island markers) are left out",
  "framework-attributes":
    "attributes a framework writes for itself (data-reactroot, data-manifest-key, hx-*, inline on* handlers, nonce…) are left out",
  "bare-wrappers":
    "a div or span with no attribute left and one element as its whole content is replaced by that element",
  "generated-ids":
    "ids made at render time (:r1:, radix-…, a uuid, a long number), and what points at them, read as *",
  "generated-classes":
    "the generated part of a class (css-1x2y3z, Card_root__a1B2c) reads as *; the part before it is kept",
  "asset-names":
    "the hash in a file name or folder and the cache-busting query (v, _v, ver, __cb) read as *; a URL on either side's own host is compared by its path",
  numbers:
    "digits in text, alt, title, aria-label and placeholder read as #: a price or a stock count changes between two requests",
} as const;
export type ServerHtmlRule = keyof typeof SERVER_HTML_RULES;
export type RuleCounts = Partial<Record<ServerHtmlRule, number>>;

// domhandler is not a direct dependency: take the node type from what cheerio hands back.
type Node = ReturnType<ReturnType<cheerio.CheerioAPI>["contents"]>[number];

const MACHINERY = new Set(["script", "style", "link", "meta", "template", "noscript"]);
const FRAMEWORK_ATTR =
  /^(data-(react|server-rendered|hk$|v-|n-head|fresh|frsh|island|manifest-key|deco|tsr|tanstack|astro|svelte|nextjs|turbo|partial)|_ng|hx-|f-|on[a-z]+$|nonce$|jsaction$)/;
const REFERS_TO_ID = new Set(
  "id for form list aria-controls aria-labelledby aria-describedby aria-owns aria-activedescendant".split(
    " ",
  ),
);
const GENERATED_ID =
  /^(:|«|_r_|_R_|radix-|headlessui-|react-aria)|\d{4,}|(?=[0-9a-f-]*\d)[0-9a-f]{8}/i;
const URLS = new Set(
  "href src srcset poster action data-src data-srcset data-href content".split(" "),
);
const PROSE = new Set(["alt", "title", "aria-label", "placeholder"]);

/** One element's start (`tag`), its end (`/tag`, only when it holds something), or a run of text (`#`). */
export interface Token {
  tag: string;
  /** What is compared: everything about the token, normalised. */
  key: string;
  classes: string[];
  attrs: Record<string, string>;
  text?: string;
}
/** A part of the page a person would name, with the tokens it spans. */
export interface Section {
  name: string;
  from: number;
  to: number;
  /** What marked it: the platform whose root it is, a landmark, or a block of a page that marks none. */
  by?: string;
  tag?: string;
  /** Its first heading, as a reader would name it when the two stacks call it differently. */
  heading?: string;
}
export interface ServerDoc {
  tokens: Token[];
  sections: Section[];
  rules: RuleCounts;
  /** With `structureOnly`: the texts, links, images and options read as `*`, because they are the product's. */
  masked?: number;
}

/** Said beside the rules when it ran: it is not one of them, a page of the same product never meets it. */
export const PRODUCT_VALUES_RULE =
  "the two show different products: every text, link, image source, alt and option value reads as *, so only what the page is made of is compared";

const squash = (s: string) => s.replace(/\s+/g, " ").trim();

/** `ownHosts`: both sides' hosts. A candidate links to the domain it will live on, or to the one it is on now. */
export function readServerHtml(
  html: string,
  pageUrl: string,
  ownHosts: string[],
  o: { structureOnly?: boolean } = {},
): ServerDoc {
  const $ = loadHtml(html);
  const rules: RuleCounts = {};
  let masked = 0;
  const mask = (v: string) => {
    if (v !== "*") masked++;
    return "*";
  };
  const touched = (rule: ServerHtmlRule, before: string, after: string) => {
    if (before !== after) rules[rule] = (rules[rule] ?? 0) + 1;
    return after;
  };
  const prose = (s: string) => {
    const t = squash(s);
    return touched("numbers", t, t.replace(/\d+([.,]\d+)*/g, "#"));
  };
  const url = (raw: string): string => {
    let u: URL;
    try {
      u = new URL(raw, pageUrl);
    } catch {
      return raw;
    }
    if (!/^https?:$/.test(u.protocol)) return raw;
    for (const k of ["v", "_v", "ver", "__cb"]) u.searchParams.delete(k);
    const path = u.pathname
      .replace(/\/(?=[a-z\d_-]*\d)[a-f\d]{16,}(?=\/)/gi, "/*")
      // Letters and digits both: `shoe-12345678.jpg` is a product's number, not a hash.
      .replace(/([.-])(?=[\w-]*\d)(?=[\w-]*[a-z])[\w-]{8,}(?=\.[a-z\d]+$)/i, (all, sep: string) =>
        /^[.-][a-z]+(-[a-z]+)*-?\d{0,3}$/.test(all) ? all : `${sep}*`,
      );
    const here = ownHosts.includes(u.host);
    const after = `${here ? "" : `//${u.host}`}${path}${u.search}${u.hash}`;
    touched("asset-names", `${u.pathname}${new URL(raw, pageUrl).search}`, `${path}${u.search}`);
    return after;
  };

  const attrsOf = (el: Extract<Node, { attribs: unknown }>) => {
    const attrs: Record<string, string> = {};
    let classes: string[] = [];
    for (const [name, value] of Object.entries(el.attribs as Record<string, string>)) {
      if (FRAMEWORK_ATTR.test(name)) {
        touched("framework-attributes", name, "");
      } else if (name === "class") {
        classes = [...new Set(value.split(/\s+/).filter(Boolean))]
          .map((c) =>
            touched(
              "generated-classes",
              c,
              c
                .replace(/^(css|sc|jsx|svelte|astro)-(?=[a-z]*\d|[a-z]*[A-Z])\w+$/, "$1-*")
                .replace(/__(?=[\w-]*[A-Z\d])[\w-]{5,}$/, "__*"),
            ),
          )
          .sort();
      } else if (name === "style") {
        const style = value.split(";").map((d) => squash(d).replace(/\s*:\s*/, ":"));
        const kept = style.filter(Boolean).sort().join(";");
        if (kept) attrs.style = kept;
      } else if (REFERS_TO_ID.has(name) || (name === "href" && value.startsWith("#"))) {
        attrs[name] = touched(
          "generated-ids",
          value,
          GENERATED_ID.test(value.replace(/^#/, "")) ? "*" : value,
        );
      } else if (o.structureOnly && (URLS.has(name) || PROSE.has(name) || name === "value")) {
        attrs[name] = mask(value);
      } else if (URLS.has(name) && !value.startsWith("#")) {
        attrs[name] = /srcset$/.test(name)
          ? value
              .split(/,\s+/)
              .map((c) => squash(c).replace(/^\S+/, url))
              .join(", ")
          : url(value.trim());
      } else if (PROSE.has(name)) {
        attrs[name] = prose(value);
      } else {
        // `disabled`, `disabled=""` and `disabled="disabled"` say the same.
        attrs[name] = value.toLowerCase() === name ? "" : squash(value);
      }
    }
    return { attrs, classes };
  };

  const tokens: Token[] = [];
  const spans = new Map<unknown, [number, number]>();
  const walk = (parent: Node) => {
    let text = "";
    const flush = () => {
      if (squash(text)) {
        const t = o.structureOnly ? mask(text) : prose(text);
        tokens.push({ tag: "#", key: `#${t}`, classes: [], attrs: {}, text: t });
      }
      text = "";
    };
    for (const n of (parent as { children?: Node[] }).children ?? []) {
      if (n.type === "text") {
        text += n.data;
      } else if (n.type === "comment") {
        // React splits a text with one (`R$ <!-- -->10`): what is around it is one run.
        touched("comments", "x", "");
      } else if (!("attribs" in n)) {
      } else if (MACHINERY.has(n.name)) {
        touched("machinery", "x", "");
      } else {
        flush();
        const from = tokens.length;
        const { attrs, classes } = attrsOf(n);
        const inside = n.children.filter(
          (c) =>
            !(c.type === "text" && !squash(c.data)) &&
            c.type !== "comment" &&
            !("name" in c && MACHINERY.has(c.name)),
        );
        const bare =
          (n.name === "div" || n.name === "span") &&
          !classes.length &&
          !Object.keys(attrs).length &&
          inside.length === 1 &&
          "attribs" in (inside[0] as Node);
        if (bare) {
          touched("bare-wrappers", "x", "");
          walk(n);
        } else {
          const said = Object.keys(attrs).sort();
          const key = `${n.name}|${classes.join(" ")}|${said.map((k) => `${k}=${attrs[k]}`).join("|")}`;
          tokens.push({ tag: n.name, key, classes, attrs });
          walk(n);
          if (tokens.length > from + 1)
            tokens.push({ tag: `/${n.name}`, key: `/${n.name}`, classes: [], attrs: {} });
        }
        spans.set(n, [from, tokens.length]);
      }
    }
    flush();
  };
  const body = $("body")[0] as Node | undefined;
  if (body) walk(body);
  return {
    tokens,
    rules,
    sections: body ? sectionsOf($, body, spans) : [],
    ...(o.structureOnly ? { masked } : {}),
  };
}

const LANDMARK =
  "header, footer, nav, section, [role=banner], [role=contentinfo], [role=navigation]";

/**
 * The outermost section roots and the landmarks holding none; with none, the blocks the page is made of. A root is
 * what the page's platform says starts a section (`PAGE_SECTION_ADAPTERS`, the first that names anything here): two
 * stacks seldom mark their sections alike, and a page split by landmarks alone puts a whole main column, the part a
 * migration changes, in no section at all.
 */
function sectionsOf(
  $: cheerio.CheerioAPI,
  body: Node,
  spans: Map<unknown, [number, number]>,
): Section[] {
  const children = (n: Node) =>
    $(n)
      .children()
      .toArray()
      .filter((c) => spans.has(c));
  const nameIn = (a: PageSectionAdapter, n: Node) =>
    "attribs" in n ? a.nameOf(n.name, n.attribs as Record<string, string>) : null;
  const all = $(body).find("*").toArray() as Node[];
  const adapter = PAGE_SECTION_ADAPTERS.find((a) => all.some((n) => nameIn(a, n) !== null));
  const named = (n: Node) => (adapter ? nameIn(adapter, n) : null);
  const holdsRoot = (n: Node) =>
    ($(n).find("*").toArray() as Node[]).some((d) => named(d) !== null);
  const found: Node[] = [];
  const walk = (n: Node) => {
    for (const c of children(n)) {
      if (named(c) !== null || ($(c).is(LANDMARK) && !holdsRoot(c))) found.push(c);
      else walk(c);
    }
  };
  walk(body);
  // A platform whose components nest can wrap the whole page in one: that one is not a section.
  while (adapter?.nests && found.length === 1 && holdsRoot(found[0] as Node)) {
    const only = found.pop() as Node;
    walk(only);
  }
  let by = adapter?.platform ?? "landmark";
  if (!found.length) {
    let at = body;
    while (children(at).length === 1) at = children(at)[0] as Node;
    found.push(...children(at));
    by = "block";
  }
  return found.map((el) => {
    const [from, to] = spans.get(el) as [number, number];
    const heading = squash($(el).find("h1, h2, h3").first().text()).slice(0, 40);
    const tag = (el as { name: string }).name;
    const key = named(el);
    return {
      name: key || heading || tag,
      from,
      to,
      by: key === null ? "landmark" : by,
      tag,
      heading,
    };
  });
}

/** What a reader finds in a stretch of page: its texts, and where its links go, with how many times each. */
export function contentOf(tokens: Token[]): Map<string, number> {
  const out = new Map<string, number>();
  const add = (x: string) => out.set(x, (out.get(x) ?? 0) + 1);
  for (const t of tokens) {
    if (t.text && t.text.length > 3) add(t.text);
    if (t.attrs.alt && t.attrs.alt.length > 3) add(t.attrs.alt);
    if (t.tag === "a" && t.attrs.href && t.attrs.href !== "/") add(t.attrs.href);
  }
  return out;
}

export interface OneSided {
  name: string;
  /** Texts and links of the section that tell something, and how many of them the other side holds. */
  total: number;
  /** The ones left out: the other server sent them, but fewer times than its page ends up showing them. */
  shared: number;
  inServerHtml: number;
  inRenderedPage: number;
  missing: string[];
}

/** A section of which too much came later on the other side to be called sent, and too little to say it moved. */
export interface Unsettled {
  name: string;
  total: number;
  later: number;
}

/**
 * Sections `from` sends that the other side only has once its page has run (`moved`). Looked up by content, not by
 * position or key: two stacks seldom mark their sections alike. The rendered page is what makes it a statement about
 * WHERE the section renders: content the other side does not have at all is another check's finding.
 *
 * A link the other server sent once and its page shows twice may be the menu's, with the section's own arriving
 * later: it is no sign of either, and a section with more of those than of the rest is not called moved.
 *
 * What is not `moved` is not therefore sent: under `sent` of a section in the server's HTML, it is `unsettled`. Only
 * what the rendered page shows and the server did not send counts against it, so content that differs from one visit
 * to the next does not. A shared link counts when the server sent it to fewer sections than hold it here: a drawer
 * or a carousel that repeats it inside one section lost nothing. And it counts against the sections whose own content
 * mostly came later too, when there is one.
 */
export function onlyOnServerOf(
  from: ServerDoc,
  other: ServerDoc,
  otherRendered: ServerDoc,
  t: { absent: number; present: number; min: number; sent: number },
): { moved: OneSided[]; unsettled: Unsettled[] } {
  const raw = contentOf(other.tokens);
  const live = contentOf(otherRendered.tokens);
  const moved: OneSided[] = [];
  const rest: Array<{ name: string; all: string[] }> = [];
  for (const s of from.sections) {
    const all = [...contentOf(from.tokens.slice(s.from, s.to)).keys()];
    const own = all.filter((x) => !raw.has(x) || (raw.get(x) ?? 0) >= (live.get(x) ?? 0));
    const shared = all.length - own.length;
    const missing = own.filter((x) => !raw.has(x));
    const inServerHtml = own.length - missing.length;
    const inRenderedPage = own.filter((x) => live.has(x)).length;
    if (
      own.length >= t.min &&
      shared <= own.length &&
      inServerHtml / own.length <= t.absent &&
      inRenderedPage / own.length >= t.present
    )
      moved.push({
        ...{ name: s.name, total: own.length, shared, inServerHtml, inRenderedPage, missing },
      });
    else if (all.length >= t.min) rest.push({ name: s.name, all });
  }
  // Without the moved ones: what they hold is late because of them, and the menu is not in doubt for it.
  const holders = new Map<string, number>();
  for (const s of rest) for (const x of s.all) holders.set(x, (holders.get(x) ?? 0) + 1);
  const late = (x: string) => (raw.get(x) ?? 0) < Math.min(live.get(x) ?? 0, holders.get(x) ?? 0);
  const one = (x: string) => holders.get(x) === 1;
  // A late item that several sections hold is late in one of them, not in each: a menu both servers sent whole is
  // not in doubt because a later tile section repeats its links. It goes to the holders whose own content is late
  // too, and to every holder when none is: then nothing tells which one it was. Only a holder that is mostly late can
  // take it: a header whose greeting alone comes later is not where the tiles' links went.
  const mostlyLate = (all: string[]) =>
    all.filter((x) => !late(x)).length / all.length < t.sent && all.some((x) => one(x) && late(x));
  const ownLate = new Set(rest.filter((s) => mostlyLate(s.all)));
  const claimed = new Set(
    rest.flatMap((s) => (ownLate.has(s) ? s.all.filter((x) => !one(x) && late(x)) : [])),
  );
  const unsettled = rest.flatMap((s) => {
    const { name, all } = s;
    const later = all.filter(
      (x) => late(x) && (one(x) || ownLate.has(s) || !claimed.has(x)),
    ).length;
    return (all.length - later) / all.length < t.sent ? [{ name, total: all.length, later }] : [];
  });
  return { moved, unsettled };
}

export const DIFF_KINDS = ["elements", "order", "classes", "attributes", "text"] as const;
export type DiffKind = (typeof DIFF_KINDS)[number];
export interface ServerHtmlDiff {
  /** Tokens on the larger side. */
  nodes: number;
  /**
   * How much of prod's HTML is the same on cand, 0 to 100: its elements and texts found equal and in order. Rounded
   * down, so 100 is all of them. With `unaligned` the order was not looked at, so it is the most it can be.
   */
  samePct: number;
  counts: Record<DiffKind, number>;
  examples: Record<DiffKind, string[]>;
  /** The two are too far apart to be lined up: nothing was counted, and that is not "no difference". */
  unaligned?: true;
}

/** Edits after which two pages are not lined up any more: past it the time grows with its square. */
const MAX_EDITS = 4_000;
const EXAMPLES = 5;
const show = (t: Token) =>
  t.text !== undefined
    ? JSON.stringify(t.text.slice(0, 80))
    : `<${[t.tag, ...t.classes.slice(0, 4)].join(".")}>`;

/** The end of an element is not a second node; its place can still be the only difference (a wrapper moved). */
const real = (ts: Token[]) => ts.filter((t) => !t.tag.startsWith("/"));

export function diffServerHtml(prod: ServerDoc, cand: ServerDoc): ServerHtmlDiff {
  const out: ServerHtmlDiff = {
    nodes: Math.max(prod.tokens.length, cand.tokens.length),
    samePct: 0,
    counts: { elements: 0, order: 0, classes: 0, attributes: 0, text: 0 },
    examples: { elements: [], order: [], classes: [], attributes: [], text: [] },
  };
  const say = (kind: DiffKind, example: string) => {
    out.counts[kind]++;
    if (out.examples[kind].length < EXAMPLES) out.examples[kind].push(example);
  };
  const parts = diffArrays(prod.tokens, cand.tokens, {
    comparator: (a, b) => a.key === b.key,
    maxEditLength: MAX_EDITS,
  });
  const pct = (same: Token[]) =>
    Math.floor((100 * real(same).length) / Math.max(1, real(prod.tokens).length));
  if (!parts) {
    const spare = new Map<string, number>();
    for (const t of cand.tokens) spare.set(t.key, (spare.get(t.key) ?? 0) + 1);
    const anywhere = prod.tokens.filter((t) => {
      const n = spare.get(t.key) ?? 0;
      spare.set(t.key, n - 1);
      return n > 0;
    });
    return { ...out, samePct: pct(anywhere), unaligned: true };
  }
  out.samePct = pct(parts.flatMap((p) => (p.added || p.removed ? [] : p.value)));

  const only: Record<"prod" | "cand", Token[]> = { prod: [], cand: [] };
  const settle = (gone: Token[], came: Token[]) => {
    // Same tag at the same place on both sides is one element that changed, not one lost and one added.
    let next = 0;
    for (const p of gone) {
      const at = came.findIndex((c, i) => i >= next && c.tag === p.tag);
      if (at < 0) {
        only.prod.push(p);
        continue;
      }
      only.cand.push(...came.slice(next, at));
      next = at + 1;
      const c = came[at] as Token;
      if (p.text !== undefined) {
        say("text", `prod ${show(p)}, cand ${show(c)}`);
        continue;
      }
      const lost = p.classes.filter((x) => !c.classes.includes(x));
      const more = c.classes.filter((x) => !p.classes.includes(x));
      const changes = [...lost.map((x) => `-${x}`), ...more.map((x) => `+${x}`)];
      if (changes.length) say("classes", `${show(p)}: ${changes.slice(0, 8).join(" ")}`);
      const names = [...new Set([...Object.keys(p.attrs), ...Object.keys(c.attrs)])];
      const differ = names.filter((n) => p.attrs[n] !== c.attrs[n]);
      const value = (v: string | undefined) => (v === undefined ? "none" : v.slice(0, 80));
      if (differ.length)
        say(
          "attributes",
          `${show(p)}: ${differ
            .slice(0, 3)
            .map((n) => `${n} prod ${value(p.attrs[n])}, cand ${value(c.attrs[n])}`)
            .join("; ")}`,
        );
    }
    only.cand.push(...came.slice(next));
  };
  let gone: Token[] = [];
  let came: Token[] = [];
  for (const part of [...parts, { value: [] as Token[], added: false, removed: false }]) {
    if (part.removed) gone = [...gone, ...part.value];
    else if (part.added) came = [...came, ...part.value];
    else {
      settle(gone, came);
      gone = [];
      came = [];
    }
  }
  const left = real(only.cand);
  for (const p of real(only.prod)) {
    const same = left.findIndex((c) => c.key === p.key);
    if (same >= 0) {
      left.splice(same, 1);
      say("order", `${show(p)} is at another place`);
    } else say(p.text === undefined ? "elements" : "text", `only on prod: ${show(p)}`);
  }
  for (const c of left) say(c.text === undefined ? "elements" : "text", `only on cand: ${show(c)}`);
  const ends = only.prod.length + only.cand.length;
  if (ends && DIFF_KINDS.every((k) => !out.counts[k])) say("order", "an element ends elsewhere");
  return out;
}
