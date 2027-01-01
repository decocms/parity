import { normalizeHref } from "../diff/inventory.ts";
import { loadHtml } from "../diff/load-html.ts";
import { politeFetch } from "../engine/noise.ts";
import { inScope } from "../scope/routes.ts";
import type { CheckResult, Issue, PageCapture } from "../types/schema.ts";
import type { CheckContext } from "./index.ts";
import { unitCounts } from "./lib/counts.ts";
import { pairCaptures } from "./lib/pairing.ts";
import { probeTimeoutMs } from "./lib/probe-timeout.ts";
import { productPathShape } from "./lib/product-evidence.ts";
import { TOLERANCES } from "./tolerances.ts";

const NAME = "link-destination";
const MAX_LISTED = TOLERANCES.linkDestination.maxPerPage.value;

type Region = "nav" | "footer" | "content";
interface Link {
  name: string;
  /** As the page writes it, for the issue. */
  label: string;
  /** Normalized destination: what two links are compared by. */
  to: string;
  url: string;
  region: Region;
  /** What tells two links of one name apart: the menu entry or the heading above them. "" = nothing does. */
  container: string;
  /** The list it sits in: a submenu comes and goes whole. */
  list: unknown;
}

const PRICE = /(?:r\$|us\$|\$|€|£)\s*\d/i;
/** Says what the click does, not where it goes: alone, it does not tell which link this is. */
const GENERIC =
  /^(compr\w*|ver|veja|saiba|confira|conheca|descubra|aproveite|clique|acesse|leia|shop|buy|see|view|learn|read|discover|explore|click|more|mais|aqui|here|banner|imagem|image)\b(\s+(agora|mais|tudo|todos|todas|aqui|now|more|all|here|o|a|os|as|\d+))*$|^\d+$/;
/** Controls that one build links and another opens in a drawer: the flows judge them, not the list of links. */
const CONTROL =
  /cart|checkout|sacola|carrinho|login|sign-?in|account|minha-conta|wishlist|favorit/i;
/** Carry the page the visitor is on, so they differ between two pages and not between two destinations. */
const RETURN_PARAM = /^(return_?url|redirect(_?ur[il])?)$/i;

const norm = (s: string) =>
  s
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/\s+/g, " ")
    .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");

const hostOf = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
};
const pathOf = (to: string) => to.split("?")[0] ?? to;

/** Where a URL leads, for comparing: own host, tracking, return address, trailing slash, case and encoding removed. */
function destination(url: string, own: string[]): string | null {
  try {
    const u = new URL(url);
    for (const k of [...u.searchParams.keys()]) if (RETURN_PARAM.test(k)) u.searchParams.delete(k);
    const to = normalizeHref(u.toString(), own);
    return to && decodeURIComponent(to).toLowerCase();
  } catch {
    return null;
  }
}

interface Read {
  links: Link[];
  /** Links left out: nothing names them, or they are a card of a product. */
  unnamed: number;
  /** Names of what is pressed and is not a link: a link that became a button is not gone. */
  buttons: Set<string>;
  /** Regions with something that is closed now: its links may only be written when it opens. */
  closed: Set<Region>;
}

/** Every named link of a page. Exported for the tests. */
export function readLinks(page: PageCapture, own: string[]): Read {
  const $ = loadHtml(page.html ?? "");
  const base = page.finalUrl || page.url;
  // biome-ignore lint/suspicious/noExplicitAny: domhandler is not a direct dependency
  const regionOf = (el: any): Region => {
    const e = $(el);
    if (e.closest("footer,[role=contentinfo]").length) return "footer";
    // A breadcrumb is a `nav` too, and each page has its own.
    if (e.closest('[aria-label*="breadcrumb" i],[class*="breadcrumb" i]').length) return "content";
    return e.closest("header,nav,[role=banner],[role=navigation]").length ? "nav" : "content";
  };
  // biome-ignore lint/suspicious/noExplicitAny: same
  const labelOf = (el: any) =>
    [$(el).text(), $(el).attr("aria-label"), $(el).find("img[alt]").first().attr("alt")]
      .map((s) => (s ?? "").replace(/\s+/g, " ").trim())
      .find((s) => norm(s)) ?? "";
  // biome-ignore lint/suspicious/noExplicitAny: same
  const containerOf = (el: any, name: string): string => {
    for (const up of $(el).parents().toArray()) {
      if (up.name === "body") return "";
      const e = $(up);
      const head =
        up.name === "li"
          ? e.children("a,button,span,summary,p,div").first()
          : e.find("h1,h2,h3,h4,h5,h6,[role=heading]").first();
      const said = head.length ? norm(labelOf(head)) : "";
      if (said && said !== name) return said;
    }
    return "";
  };
  const out: Read = { links: [], unnamed: 0, buttons: new Set(), closed: new Set() };
  $("a[href]").each((_, el) => {
    const href = ($(el).attr("href") ?? "").trim();
    if (!href || /^(#|javascript:|mailto:|tel:|sms:|whatsapp:)/i.test(href)) return;
    let url: string;
    try {
      url = new URL(href, base).toString();
    } catch {
      return;
    }
    const to = destination(url, own);
    if (!to) return;
    const region = regionOf(el);
    const label = labelOf(el);
    const name = norm(label);
    // A shelf's cards are the catalog's: which products show, and at what address, is not a link gone wrong.
    if (
      !name ||
      label.length > 80 ||
      PRICE.test(label) ||
      (region === "content" && productPathShape(to))
    ) {
      out.unnamed++;
      return;
    }
    const list = $(el).closest("ul,ol,[role=menu]").get(0);
    out.links.push({ name, label, to, url, region, container: containerOf(el, name), list });
  });
  $("button,[role=button],summary").each((_, el) => {
    out.buttons.add(norm(labelOf(el)));
  });
  $('[aria-expanded="false"],[aria-haspopup]:not([aria-haspopup="false"])').each((_, el) => {
    out.closed.add(regionOf(el));
  });
  return out;
}

const group = <T>(items: T[], key: (t: T) => string) => {
  const out = new Map<string, T[]>();
  for (const i of items) out.set(key(i), [...(out.get(key(i)) ?? []), i]);
  return out;
};
const oneDestination = (ls: Link[] | undefined) =>
  ls?.length && new Set(ls.map((l) => l.to)).size === 1 ? (ls[0] as Link) : null;

/**
 * The same link on both sides, by what it is called; a name with several destinations, or one that only says "see
 * more", needs its container too. What still does not pair one to one is `unclear`: counted, never a defect.
 */
export function pairLinks(prod: Link[], cand: Link[]) {
  const pairs: Array<{ prod: Link; cand: Link }> = [];
  let unclear = 0;
  for (const [key, ps] of group(prod, (l) => `${l.region} ${l.name}`)) {
    const named = cand.filter((l) => `${l.region} ${l.name}` === key);
    if (!named.length) continue;
    const p = oneDestination(ps);
    const c = oneDestination(named);
    if (p && c && !GENERIC.test(p.name)) {
      pairs.push({ prod: p, cand: c });
      continue;
    }
    const inCand = group(named, (l) => l.container);
    for (const [container, inProd] of group(ps, (l) => l.container)) {
      const a = container && oneDestination(inProd);
      const b = oneDestination(inCand.get(container));
      if (a && b) pairs.push({ prod: a, cand: b });
      else unclear++;
    }
  }
  return { pairs, unclear };
}

/** Where a URL ends after its redirects; null = not known (no answer, or a recording that never asked). */
async function follow(
  url: string,
  // `force-cache`: a golden run answers from the recording, and one that never saw this request is not stale for it.
  cache: RequestCache = "force-cache",
): Promise<{ status: number; url: string } | null> {
  try {
    const res = await politeFetch(
      url,
      { method: "HEAD", redirect: "follow", cache },
      { timeoutMs: probeTimeoutMs(url, 8_000) },
    );
    return { status: res.status, url: res.url || url };
  } catch {
    return null;
  }
}

/**
 * The same for production's address. A recording holds the pages it captured, not the redirects of the links in them,
 * so one that never asked is completed by production itself: only for a link that already differs, and only for where
 * it leads. A refusal (403, 429, 5xx) is not an answer.
 */
async function followProd(url: string) {
  const at = (await follow(url)) ?? (await follow(url, "reload"));
  return at && (at.status < 400 || at.status === 404 || at.status === 410) ? at : null;
}

const isHome = (p: PageCapture) => {
  try {
    return new URL(p.url).pathname === "/";
  } catch {
    return false;
  }
};

/**
 * Where a link leads, against production's link of the same name. The link checks beside this one ask whether a
 * link opens; a menu entry that opens the wrong page opens fine.
 *
 * The header and the footer repeat on every page, so they are judged once, on the home, and filed there: the same
 * menu on thirty pages is one defect, and it must not cost thirty scores. The price is that a header only some other
 * page has is not judged. What is in the content is judged on each page, and is that page's.
 *
 * A link that is gone is filed for the header and the footer only. In the content, `missing-cta` names a lost button
 * and the visual check a lost block; a list of links there also changes with the catalog.
 */
export async function linkDestination(ctx: CheckContext): Promise<CheckResult> {
  const start = Date.now();
  const issues: Issue[] = [];
  const judged: string[] = [];
  const unjudged: string[] = [];
  let compared = 0;
  let leftOut = 0;
  const own = [
    ...new Set(
      [...ctx.prodPages, ...ctx.candPages]
        .flatMap((p) => [hostOf(p.url), hostOf(p.finalUrl)])
        .filter(Boolean)
        .flatMap((h) => [h, h.replace(/^www\./, ""), `www.${h.replace(/^www\./, "")}`]),
    ),
  ];
  const judgedHere = (l: Link) =>
    !ctx.scope || !l.to.startsWith("/") || inScope(pathOf(l.to), ctx.scope);
  const { pairs } = pairCaptures(ctx.prodPages, ctx.candPages);
  const seenChrome = new Set<string>();
  const homes: Array<{ key: string; prod: Read; cand: Read }> = [];

  for (const { prod, cand, key } of pairs) {
    const p = readLinks(prod, own);
    const c = readLinks(cand, own);
    const home = isHome(prod);
    if (home) homes.push({ key, prod: p, cand: c });
    const here = pathOf(destination(prod.finalUrl || prod.url, own) ?? "");
    const mine = (l: Link) =>
      l.region === "content"
        ? // To the page itself with another query: a filter, a sort or a pager. Platforms spell those differently.
          pathOf(l.to) !== here
        : home;
    const prodLinks = p.links.filter((l) => mine(l) && judgedHere(l));
    const { pairs: same, unclear } = pairLinks(prodLinks, c.links);
    leftOut += unclear + p.unnamed;
    compared += same.length;
    (same.length ? judged : unjudged).push(key);

    const wrong = same.filter(
      (s) =>
        s.prod.to !== s.cand.to && !(s.prod.region === "content" && pathOf(s.cand.to) === here),
    );
    const found = await Promise.all(
      wrong.map(async ({ prod: a, cand: b }): Promise<Issue | null> => {
        const id = `${NAME}:wrong:${a.region === "content" ? key : a.region}:${a.name}${a.container ? `:${a.container}` : ""}`;
        // The header of the phone and of the desktop are one menu.
        if (a.region !== "content" && seenChrome.has(id)) return null;
        seenChrome.add(id);
        const [inProd, inCand] = await Promise.all([followProd(a.url), follow(b.url)]);
        const endsAt = (f: { url: string } | null) => f && destination(f.url, own);
        // Production's address redirects to the candidate's, or the other way round: one place, two addresses.
        if (endsAt(inProd) === b.to || endsAt(inCand) === a.to) return null;
        if (inProd && endsAt(inProd) === endsAt(inCand)) return null;
        if (inProd && (inProd.status === 404 || inProd.status === 410)) {
          leftOut++; // already broken in production: another destination is no regression
          return null;
        }
        // Production did not say: the candidate may carry the same redirect.
        if (!inProd && a.to.startsWith("/")) {
          const ported = await follow(
            new URL(
              new URL(a.url).pathname + new URL(a.url).search,
              cand.finalUrl || cand.url,
            ).toString(),
          );
          if (ported && endsAt(ported) === b.to) return null;
        }
        // Not known where production's own address ends, so not known that this is another place.
        const unknown = !inProd && a.to.startsWith("/");
        const where = a.region === "nav" ? "Header" : a.region === "footer" ? "Footer" : "Content";
        return {
          id,
          severity: unknown ? "low" : a.region === "content" ? "medium" : "high",
          ...(unknown ? { inconclusive: true } : {}),
          category: "functional",
          check: NAME,
          page: key,
          rootCause: id,
          summary: `${where} link "${a.label}" should go to ${a.to}, goes to ${b.to}`,
          details: `Production: ${a.url}\nCandidate: ${b.url}${a.container ? `\nUnder: ${a.container}` : ""}${unknown ? "\nProduction did not answer for its address: if it redirects to the candidate's, this is not a defect." : ""}`,
          suggestedFix: `Point "${a.label}" at ${a.to}.`,
        };
      }),
    );
    const live = found.filter((i): i is Issue => i !== null);
    const inContent = (i: Issue) => i.id.startsWith(`${NAME}:wrong:${key}:`);
    const [content, chrome] = [live.filter(inContent), live.filter((i) => !inContent(i))];
    issues.push(...chrome, ...content.slice(0, MAX_LISTED));
    // A page whose every link differs has one cause (another URL scheme), so the rest cost one finding together.
    if (content.length > MAX_LISTED)
      issues.push({
        ...(content[MAX_LISTED] as Issue),
        id: `${NAME}:overflow:${key}`,
        rootCause: `${NAME}:overflow:${key}`,
        summary: `${content.length - MAX_LISTED} more content link(s) lead somewhere else on ${key}`,
        details: content
          .slice(MAX_LISTED)
          .map((i) => i.summary)
          .join("\n"),
      });
  }

  for (const region of ["nav", "footer"] as const) {
    const first = homes[0];
    if (!first) break;
    // Over every viewport: a menu may only be written for the one that shows it.
    const on = homes.flatMap((h) => h.cand.links);
    const has = (l: Link) =>
      on.some((c) => c.name === l.name || c.to === l.to) ||
      homes.some((h) => h.cand.buttons.has(l.name));
    const inProd = homes.flatMap((h) => h.prod.links).filter((l) => l.region === region);
    // A side with no link at all in the region was not read as one (a header made of plain `div`s).
    if (!on.some((c) => c.region === region)) {
      leftOut += inProd.length;
      continue;
    }
    const closed = homes.some((h) => h.cand.closed.has(region));
    const gone = [
      ...new Map(
        inProd
          .filter((l) => judgedHere(l) && !CONTROL.test(l.to) && !GENERIC.test(l.name) && !has(l))
          .map((l) => [`${l.name} ${l.to}`, l] as const),
      ).values(),
    ];
    // A whole list gone beside a closed menu: the candidate may only write it when the menu opens.
    const later = (l: Link) =>
      closed && !!l.list && inProd.filter((x) => x.list === l.list).every((x) => !has(x));
    const answers = await Promise.all(gone.map(async (l) => ({ l, at: await followProd(l.url) })));
    const kept = answers
      .filter(({ at }) => at?.status !== 404 && at?.status !== 410)
      .map(({ l }) => l);
    leftOut += gone.length - kept.length;
    for (const [inconclusive, ls] of [
      [false, kept.filter((l) => !later(l))],
      [true, kept.filter(later)],
    ] as const) {
      if (!ls.length) continue;
      const id = `${NAME}:${inconclusive ? "not-seen" : "gone"}:${region}`;
      const names = ls
        .slice(0, 5)
        .map((l) => `"${l.label}"`)
        .join(", ");
      issues.push({
        id,
        severity: inconclusive ? "low" : "high",
        ...(inconclusive ? { inconclusive: true } : {}),
        category: "functional",
        check: NAME,
        page: first.key,
        rootCause: id,
        summary: `${region === "nav" ? "Header" : "Footer"} link(s) of production ${inconclusive ? "not seen on the candidate, whose menu is closed" : "gone from the candidate"}: ${names}${ls.length > 5 ? ` and ${ls.length - 5} more` : ""}`,
        details: ls.map((l) => `${l.label} → ${l.to}`).join("\n"),
      });
    }
  }

  const live = issues.filter((i) => !i.inconclusive);
  const none = compared === 0 && live.length === 0;
  return {
    name: NAME,
    status: live.some((i) => i.severity === "high")
      ? "fail"
      : issues.length
        ? "warn"
        : none
          ? "skipped"
          : "pass",
    severity: "high",
    durationMs: Date.now() - start,
    summary: none
      ? `nothing compared: no link could be paired by name (${leftOut} left out)`
      : `${compared} link(s) compared by name, ${live.length} finding(s), ${leftOut} left out (no name, a product, or a name with several destinations)`,
    issues,
    data: { links: compared, leftOut },
    ...unitCounts({ unit: "page-pair", judged, unjudged, issues, informational: () => true }),
  };
}
