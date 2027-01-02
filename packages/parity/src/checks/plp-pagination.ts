import { classifyPath } from "../engine/sitemap-discover.ts";
import { type RoutesScope, inScope } from "../scope/routes.ts";
import type { CheckResult, FlowCapture, Issue, PageCapture } from "../types/schema.ts";
import type { CheckContext } from "./index.ts";
import { hrefOverlap } from "./lib/pagination-overlap.ts";
import { urlPageKey } from "./lib/pairing.ts";
import { extractOrderedProductHrefs, noProductLinksWhy } from "./lib/plp-sort-order.ts";
import { probeTimeoutMs } from "./lib/probe-timeout.ts";
import { productPathShape } from "./lib/product-evidence.ts";
import { TOLERANCES } from "./tolerances.ts";

/**
 * PLP pagination parity.
 *
 * Two complementary sources of evidence feed this check:
 *
 *  1. INTERACTIVE (preferred, when available): the `plp` flow
 *     (`engine/flows/simple.ts`) drives the page like a user would —
 *     clicking a "next page" link, clicking "load more", or scrolling —
 *     and records `detect-pagination-mode` / `paginate` / `verify-pagination`
 *     steps. This is the only way to catch "load more" and infinite-scroll
 *     sites correctly; a `?page=N` fetch against those is meaningless (the
 *     server ignores the param by design, not by bug).
 *
 *  2. FETCH-BASED FALLBACK (cheap, always available in single-check mode):
 *     fetch `?page=2` / `?page=3` against BOTH prod and cand and verify
 *     both return 200, the product set differs from page 1, and cross-side
 *     counts are within ~30%. This is the classic "TanStack site ignores
 *     ?page=N" detector. It's only TRUSTED for a side when that side's
 *     interactive mode is "page-link", "none"/unknown, or when no `plp`
 *     flow ran at all — fetching `?page=2` against a load-more/infinite-
 *     scroll site is a known false-positive source (issue: M2 roadmap).
 */
export async function plpPagination(ctx: CheckContext): Promise<CheckResult> {
  const start = Date.now();
  const issues: Issue[] = [];
  if (ctx.rc.profile === "content") {
    // A content site has no listing to paginate; a URL shaped like one (/lookbook on a blog) is not.
    return {
      name: "plp-pagination",
      status: "skipped",
      severity: "medium",
      durationMs: 0,
      summary: "content site (profile: content): no product listing to paginate",
      issues: [],
    };
  }

  const prodStep = pickPlpStepData(ctx.prodFlows);
  const candStep = pickPlpStepData(ctx.candFlows);

  if (prodStep && candStep) {
    const prodPaginates = prodStep.verifyStatus === "ok";
    if (prodPaginates && (candStep.mode === "none" || candStep.verifyStatus === "failed")) {
      issues.push({
        id: "plp-pagination:interactive:cand-broken",
        severity: "critical",
        category: "functional",
        check: "plp-pagination",
        summary:
          candStep.mode === "none"
            ? `[cand] prod paginates interactively (mode="${prodStep.mode}") but cand shows no pagination affordance at all`
            : `[cand] prod paginates interactively (mode="${prodStep.mode}") but cand's pagination action (mode="${candStep.mode}") failed verification`,
        details: `prod verify-pagination: ${JSON.stringify(prodStep.detail ?? {})}\ncand verify-pagination: ${JSON.stringify(candStep.detail ?? {})}`,
      });
    } else if (
      prodStep.mode !== "unknown" &&
      candStep.mode !== "unknown" &&
      prodStep.mode !== candStep.mode
    ) {
      issues.push({
        id: "plp-pagination:interactive:mode-changed",
        severity: "medium",
        category: "functional",
        check: "plp-pagination",
        summary: `pagination mode changed: prod="${prodStep.mode}" → cand="${candStep.mode}" — could be an intentional redesign, not necessarily a bug`,
        inconclusive: true,
      });
    }
  }

  const { prodPlp, candPlp } = await resolvePlpPair(ctx);

  if (!prodPlp && !candPlp) {
    // Even with no URL to fetch against, the interactive flow may have
    // already produced issues above (e.g. it ran plp-only, no purchase-
    // journey, and captured verify-pagination data straight from steps).
    if (issues.length > 0) {
      return {
        name: "plp-pagination",
        status: "fail",
        severity: "high",
        durationMs: Date.now() - start,
        summary: `${issues.length} pagination issue(s) from interactive flow data — see details`,
        issues,
      };
    }
    return {
      name: "plp-pagination",
      status: "skipped",
      severity: "medium",
      durationMs: Date.now() - start,
      summary:
        "no PLP page to probe — no flow landed on one, no requested page is a PLP, and none was discoverable from the home; ?page=N is never probed on a non-PLP",
      issues: [],
    };
  }

  const data: Record<string, unknown> = {};
  // Sides whose server HTML had no product links to compare (client-rendered listing, or no
  // listing URL): not judged. The checks below only fire on `> 0` products, so a side with none
  // used to fall through them all and the run said "working on both sides" about a side it never
  // read (same flaw as plp-sorting, which had it on the sort order).
  const unjudged: Partial<Record<"prod" | "cand", string>> = {};
  /** What prod answered for page N; absent when it was not asked. */
  const prodStatus: Record<number, number> = {};

  for (const [side, plp] of [
    ["prod", prodPlp],
    ["cand", candPlp],
  ] as const) {
    if (!plp) continue;
    const stepData = side === "prod" ? prodStep : candStep;
    if (
      stepData &&
      stepData.mode !== "page-link" &&
      stepData.mode !== "none" &&
      stepData.mode !== "unknown"
    ) {
      // Interactive mode is load-more/infinite-scroll — a `?page=N` fetch
      // probe is meaningless here (the server ignoring the param is
      // expected behavior, not a bug) and was a known false-positive
      // source. Trust the interactive verdict instead.
      data[`${side}_page_counts`] = { skippedFetchProbe: true, reason: `mode=${stepData.mode}` };
      continue;
    }
    // Page 1 is the listing WITHOUT a page param. The URL may already carry one: a `--pages` entry
    // like `/category?page=2` is a legitimate paired PLP, and fetching it as "page 1" compared page
    // 2 with itself and filed a critical "?page=N is being ignored" on a site that paginates fine.
    const page1 = await fetchPlpProducts(withoutPage(plp));
    if (side === "prod") prodStatus[1] = page1.status;
    if (page1.status !== 200) {
      data[`${side}_page_counts`] = { page1: { status: page1.status, products: 0 } };
      unjudged[side] = `listing ${answered(page1.status)}`;
      // The page itself is missing: one finding. Its `?page=N` fail for the same reason, and each
      // filed its own.
      if (side === "cand")
        issues.push({
          id: `plp-pagination:cand:page1:status-${page1.status}`,
          severity: "high",
          category: "functional",
          check: "plp-pagination",
          summary: `[cand] the listing itself ${answered(page1.status)} (expected 200) — there is no pagination to judge`,
          page: urlPageKey(plp, PROBE_VIEWPORT),
          details: `Probed URL: ${withoutPage(plp)}`,
        });
      continue;
    }
    const page2 = await fetchPlpProducts(withPage(plp, 2));
    const page3 = await fetchPlpProducts(withPage(plp, 3));
    if (side === "prod") {
      prodStatus[2] = page2.status;
      prodStatus[3] = page3.status;
    }
    if (page1.productPaths.length === 0) {
      unjudged[side] = page1.why;
    } else if (page1.productPaths.length < MIN_LISTING_PRODUCTS) {
      // A content page with a shelf is not a paginated listing: one product on /lookbook (a blog
      // home) was "page=2 shows the same 1 products", filed critical on both sides every round.
      unjudged[side] =
        `only ${page1.productPaths.length} product link(s) on page 1: a shelf, not a paginated listing`;
      data[`${side}_page_counts`] = { page1: { status: page1.status, products: page1.productPaths.length } };
      continue;
    }
    data[`${side}_page_counts`] = {
      page1: { status: page1.status, products: page1.productPaths.length },
      page2: { status: page2.status, products: page2.productPaths.length },
      page3: { status: page3.status, products: page3.productPaths.length },
    };

    // Non-200 page = pagination broken
    for (const [n, result] of [
      [2, page2],
      [3, page3],
    ] as const) {
      if (result.status !== 200) {
        issues.push({
          id: `plp-pagination:${side}:page${n}:status-${result.status}`,
          severity: "high",
          category: "functional",
          check: "plp-pagination",
          summary: `[${side}] page=${n} returned HTTP ${result.status} (expected 200) — pagination breaks under ?page=${n}`,
          page: urlPageKey(plp, PROBE_VIEWPORT),
          details: `Probed URL: ${withPage(plp, n)}`,
        });
      }
    }

    // Same products on page 2 as page 1 → pagination is a no-op
    if (page1.productPaths.length > 0 && page2.status === 200) {
      const overlap = setOverlap(page1.productPaths, page2.productPaths);
      if (overlap > 0.9) {
        issues.push({
          id: `plp-pagination:${side}:page2-identical`,
          severity: "critical",
          category: "functional",
          check: "plp-pagination",
          summary: `[${side}] page=2 shows the same ${page1.productPaths.length} products as page=1 (${(overlap * 100).toFixed(0)}% overlap) — ?page=N is being ignored`,
          page: urlPageKey(plp, PROBE_VIEWPORT),
          details: `Probed URL: ${withPage(plp, 2)}\nPage 1 first product: ${page1.productPaths[0] ?? "(none)"}\nPage 2 first product: ${page2.productPaths[0] ?? "(none)"}`,
        });
      }
    }

    if (page2.productPaths.length > 0 && page3.status === 200) {
      const overlap = setOverlap(page2.productPaths, page3.productPaths);
      if (overlap > 0.9) {
        issues.push({
          id: `plp-pagination:${side}:page3-identical`,
          severity: "critical",
          category: "functional",
          check: "plp-pagination",
          summary: `[${side}] page=3 shows the same products as page=2 (${(overlap * 100).toFixed(0)}% overlap) — pagination capped or broken`,
          page: urlPageKey(plp, PROBE_VIEWPORT),
          details: `Probed URL: ${withPage(plp, 3)}`,
        });
      }
    }
  }

  // Cross-side: prod and cand should have similar product counts on each
  // page (within 30%). Wildly different counts mean the migrated index
  // dropped items or has a different page size.
  if (prodPlp && candPlp) {
    const prodCounts = data.prod_page_counts as { page2: { products: number } } | undefined;
    const candCounts = data.cand_page_counts as { page2: { products: number } } | undefined;
    if (prodCounts && candCounts && "page2" in prodCounts && "page2" in candCounts) {
      const p = prodCounts.page2.products;
      const c = candCounts.page2.products;
      if (p > 0 && Math.abs(p - c) / p > TOLERANCES.network.plpPage2CountDelta.value) {
        issues.push({
          id: "plp-pagination:cross-side-count-divergence",
          severity: "medium",
          category: "functional",
          check: "plp-pagination",
          summary: `page=2 product count diverges: prod=${p}, cand=${c} (Δ ${Math.abs(p - c)}, >30%)`,
        });
      }
    }
  }

  // Prod ignoring ?page=N the same way is the site's behaviour, not a migration regression: the
  // cand finding is kept for the record but cannot fail the run (it did, as 4 of 8 criticals).
  for (const kind of ["page2-identical", "page3-identical"]) {
    const prod = issues.find((i) => i.id === `plp-pagination:prod:${kind}`);
    const cand = issues.find((i) => i.id === `plp-pagination:cand:${kind}`);
    if (prod && cand) {
      for (const i of [prod, cand]) {
        i.inconclusive = true;
        i.severity = "low";
        i.summary += " — prod does the same";
      }
    }
  }

  // The same non-200 on both sides for a page is the site's (a category with fewer pages answers
  // 404 for `?page=3` on prod too): kept as a note, it cannot fail the candidate. Seen live as two
  // `high` findings, one of them filed on prod's URL, counted against a candidate that matched prod.
  // The SAME code, not any non-200: prod 404 with a candidate 500 is the candidate breaking, and it
  // stays a live finding.
  const nothingCompared: Issue[] = [];
  for (const n of [2, 3]) {
    const prod = issues.find((i) => i.id.startsWith(`plp-pagination:prod:page${n}:status-`));
    const cand = issues.find((i) => i.id.startsWith(`plp-pagination:cand:page${n}:status-`));
    if (!prod || !cand) continue;
    // Whatever the codes, a page 2 neither side served compared no product: that is "nothing
    // compared", never a pass (it goes to `notJudged` below).
    if (n === 2) nothingCompared.push(prod, cand);
    if (prod.id.split(":status-")[1] !== cand.id.split(":status-")[1]) continue;
    for (const i of [prod, cand]) {
      i.inconclusive = true;
      i.severity = "low";
      i.summary += " — prod does the same";
    }
  }
  // Prod not read (no answer, a block, its own 5xx, or no listing at all) is no reference: whether
  // it ignores `?page=N` or 404s the same way is unknown, so the candidate is not blamed for it. A
  // 5xx of the candidate needs no reference, unless prod answered the very same.
  for (const i of issues) {
    const m = /^plp-pagination:cand:page(\d)(?:-identical|:status-(\d+))$/.exec(i.id);
    if (!m || i.inconclusive) continue;
    const n = Number(m[1]);
    const code = Number(m[2] ?? 200);
    // "Identical" is page N against page N-1, so prod's both have to be read to say it does not.
    const unread = (m[2] ? [1, n] : [1, n - 1, n]).find((k) => prodStatus[k] !== undefined && !prodRead(k, prodStatus[k]!));
    if (unread === undefined || (code >= 500 && code !== prodStatus[n])) continue;
    i.inconclusive = true;
    i.severity = "low";
    i.summary += ` — not judged: prod's page ${unread} ${answered(prodStatus[unread]!)}`;
    if (n <= 2) nothingCompared.push(i);
  }
  // What is left on prod's side alone is about the reference, not the candidate (which then does
  // better): recorded, never a defect of the site under test.
  for (const i of issues) {
    if (!i.id.startsWith("plp-pagination:prod:") || i.inconclusive) continue;
    i.inconclusive = true;
    i.severity = "low";
    i.summary += " — prod only: the reference, not the candidate";
  }

  // A side with no links is judged only if it still raised a finding (its page=N was a non-200).
  for (const side of ["prod", "cand"] as const) {
    const why = unjudged[side];
    if (!why || issues.some((i) => i.id.startsWith(`plp-pagination:${side}:`))) continue;
    issues.push({
      id: `plp-pagination:${side}:unjudged`,
      severity: "low",
      inconclusive: true,
      category: "functional",
      check: "plp-pagination",
      page: urlPageKey((side === "prod" ? prodPlp : candPlp) as string, PROBE_VIEWPORT),
      summary: `[${side}] pagination not judged: ${why} — the ?page=N probe had nothing to compare`,
      details:
        'Pagination is judged from the product links in the server HTML of page 1, 2 and 3. Without them on a side, "no overlap" and "counts match" prove nothing.',
    });
  }
  const live = issues.filter((i) => !i.inconclusive);
  // "prod does the same" compared nothing that could pass: neither side paginates by ?page=N.
  const notJudged = issues.filter(
    (i) =>
      i.id.endsWith(":unjudged") ||
      (i.inconclusive && i.id.endsWith("-identical")) ||
      (i.inconclusive && nothingCompared.includes(i)),
  );
  const status: CheckResult["status"] =
    live.length > 0 ? "fail" : notJudged.length > 0 ? "skipped" : "pass";
  // Notes that did not stop the comparison (the same non-200 on both sides, a prod-only finding):
  // the summary names them instead of claiming everything worked.
  const notes = issues.filter((i) => i.inconclusive && !notJudged.includes(i));

  return {
    name: "plp-pagination",
    status,
    severity: "high",
    durationMs: Date.now() - start,
    summary:
      live.length > 0
        ? `${live.length} pagination issue(s) — see details`
        : notJudged.length > 0
          ? `nothing compared: ${notJudged.map((i) => i.summary).join("; ")}`
          : notes.length > 0
            ? `no pagination regression vs prod; notes: ${notes.map((i) => i.summary).join("; ")}`
            : "PLP pagination working on both sides (tested page=2 + page=3)",
    issues,
    data,
  };
}

const answered = (status: number) => (status === 0 ? "never answered" : `answered HTTP ${status}`);

/** Page 1 is the listing, so only a 200 is a reference; a later page may be a real 404 (fewer pages). */
const prodRead = (page: number, status: number) =>
  status === 200 || (page > 1 && (status === 404 || status === 410));

/**
 * nav-links-health probes the header's links, so a listing missing on the candidate is filed there
 * too: one dead link, scored twice. Checks cannot read each other's results while they run, so this
 * runs after them, on what was really filed (predicting it would drop a link nav did not probe).
 * Only a `high` of nav takes it over: a `low` one would make the missing page cheaper.
 */
export function foldMissingListing(results: CheckResult[]): void {
  const plp = results.find((r) => r.name === "plp-pagination");
  const own = plp?.issues.find((i) => i.id.startsWith("plp-pagination:cand:page1:status-"));
  if (!plp || !own || own.inconclusive) return;
  const bare = (path: string) => path.replace(/(.)\/+$/, "$1");
  const path = bare((own.page ?? "").split("::")[0] ?? "");
  const nav = results
    .find((r) => r.name === "nav-links-health")
    ?.issues.find((i) => i.severity === "high" && !i.inconclusive && i.id.startsWith("nav:broken:") && bare(i.id.slice("nav:broken:".length)) === path);
  if (!nav) return;
  own.inconclusive = true;
  own.severity = "low";
  own.summary += ` — counted once, as ${nav.id}`;
  if (plp.issues.some((i) => !i.inconclusive)) return;
  plp.status = "skipped";
  plp.summary = `nothing compared: ${own.summary}`;
}

interface PlpFetchResult {
  status: number;
  productPaths: string[];
  /** On a 200 with no product link: why there is nothing to compare. */
  why?: string;
}

/** One product link on page 1 is a content page linking a product, not a listing to paginate. */
const MIN_LISTING_PRODUCTS = 2;

/** The probe fetches with a mobile user agent, so its page key is the mobile viewport's. */
const PROBE_VIEWPORT = "mobile";

async function fetchPlpProducts(url: string): Promise<PlpFetchResult> {
  try {
    const res = await fetch(url, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
      },
      // Some PLPs are 5-10MB on a fresh response; cap the read so a
      // misbehaving site can't hang the check.
      signal: AbortSignal.timeout(probeTimeoutMs(url, 15_000)),
    });
    if (res.status !== 200) {
      return { status: res.status, productPaths: [] };
    }
    const html = await res.text();
    const productPaths = extractOrderedProductHrefs(html);
    return {
      status: 200,
      productPaths,
      ...(productPaths.length === 0 ? { why: noProductLinksWhy(html) } : {}),
    };
  } catch (err) {
    return { status: 0, productPaths: [] };
  }
}

function withoutPage(url: string): string {
  try {
    const u = new URL(url);
    u.searchParams.delete("page");
    return u.toString();
  } catch {
    return url;
  }
}

function withPage(url: string, n: number): string {
  try {
    const u = new URL(url);
    u.searchParams.set("page", String(n));
    return u.toString();
  } catch {
    const sep = url.includes("?") ? "&" : "?";
    return `${url}${sep}page=${n}`;
  }
}

/**
 * Fallback for `parity check plp-pagination` (no journey ran first).
 * Fetches the home page and picks the first href that looks like a
 * category PLP — a depth-1 or depth-2 path not containing `/p` (product),
 * `/cart`, `/checkout`, `/account`, etc.
 */
/**
 * Pure part of `discoverPlpFromHome`: given already-fetched home HTML, pick
 * the first href that looks like a category PLP. Exported so callers that
 * already have the HTML (e.g. `parity migrate`, which loads it via the
 * browser to bypass bot protection) can reuse the heuristic without a
 * second, node-`fetch`-based request that a bot-protected site would 403.
 */
export function pickPlpFromHomeHtml(html: string, homeUrl: string): string | null {
  const candidates = new Set<string>();
  const re = /href="([^"]+)"/gi;
  for (;;) {
    const m = re.exec(html);
    if (!m) break;
    const href = m[1];
    if (!href) continue;
    // An href lifted from a script's template string (`${x}`, `{{x}}`) is not a link.
    if (/\$\{|\{\{|%7B|<%/i.test(href)) continue;
    // Skip non-PLP hrefs
    if (
      /^https?:\/\//.test(href) ||
      href.startsWith("#") ||
      href === "/" ||
      productPathShape(href) === "product" ||
      /\/(p|cart|carrinho|checkout|account|conta|login|wishlist|favoritos)(\/|$|\?)/i.test(href) ||
      /\.(jpg|png|webp|css|js|svg|ico|woff)/i.test(href)
    ) {
      continue;
    }
    const segments = href.split("?")[0]!.split("/").filter(Boolean);
    if (segments.length === 0 || segments.length > 3) continue;
    candidates.add(href.split("?")[0]!);
  }
  // Drop institutional / non-category landings (about, contact, help, policies,
  // blog, careers, …) so `category-auto` lands on a real PLP, not an
  // institutional page (issue #200).
  const INSTITUTIONAL =
    /(sobre|about|institucional|contato|contact|ajuda|help|faq|blog|trabalhe|careers|carreiras|politica|policy|privacidade|privacy|termos|terms|troca|devolu|garantia|warranty|lojas|stores|imprensa|press|sustentab|newsletter)/i;
  const filtered = Array.from(candidates).filter((c) => !INSTITUTIONAL.test(c));
  // Shortest category-looking path wins (a category index vs a deep landing).
  const sorted = (filtered.length ? filtered : Array.from(candidates)).sort(
    (a, b) => a.length - b.length,
  );
  const pick = sorted[0];
  if (!pick) return null;
  try {
    return new URL(pick, new URL(homeUrl)).toString();
  } catch {
    return null;
  }
}

/** Exported for reuse by `plp-sorting.ts`. */
export async function discoverPlpFromHome(homeUrl: string): Promise<string | null> {
  try {
    const res = await fetch(homeUrl, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
      },
      signal: AbortSignal.timeout(probeTimeoutMs(homeUrl, 15_000)),
    });
    if (!res.ok) return null;
    return pickPlpFromHomeHtml(await res.text(), homeUrl);
  } catch {
    return null;
  }
}

/**
 * Whether the fetch probes may treat `url` as a PLP. The home is the case that
 * matters: a flow's captured pages start with it, and `/?page=2` on a home that
 * ignores `page` "repeats page 1" by design — a false critical (#478). So does
 * a journey step that landed on /login or a PDP.
 */
export function looksLikePlpUrl(url: string): boolean {
  try {
    // No depth cap: real PLPs nest (`/mini/infantil/camisetas`,
    // `/c/feminino/vestidos`), and classifyPath files those under "other".
    const kind = classifyPath(new URL(url).pathname);
    return kind !== "home" && kind !== "pdp" && kind !== "auth" && kind !== "search";
  } catch {
    return false;
  }
}

/**
 * Where's this side's PLP, in order of trust: the page a flow navigated to,
 * then a PLP among the explicitly paired pages (`--pages`, carry `pairKey`),
 * then a category link scraped from the home (single-check mode). Null when
 * none is a PLP — the caller skips rather than probing a non-PLP.
 */
export async function resolvePlpUrl(
  flows: CheckContext["prodFlows"],
  pages: CheckContext["prodPages"],
  scope?: RoutesScope | null,
): Promise<string | null> {
  // A PLP outside routes.json is not this migration's: null reads as "no PLP" (skipped), and the
  // home is not even fetched to look for one when the home itself is out.
  const url = await resolvePlpUrlUnscoped(flows, pages, scope);
  return url && scope && !inScope(new URL(url, pages[0]?.url).pathname, scope) ? null : url;
}

/**
 * The listing both sides are judged on. Production's is the candidate's own path: each side used to look for one, so
 * two listings were compared, or, with none found on production, the candidate was judged alone and a store that
 * ignores `?page=N` itself read as two criticals of the new site.
 */
export async function resolvePlpPair(
  ctx: CheckContext,
): Promise<{ prodPlp: string | null; candPlp: string | null }> {
  const candPlp = await resolvePlpUrl(ctx.candFlows, ctx.candPages, ctx.scope);
  const prodAt = ctx.prodPages[0]?.url ?? ctx.prodFlows[0]?.pages[0]?.url;
  if (!candPlp || !prodAt)
    return { prodPlp: await resolvePlpUrl(ctx.prodFlows, ctx.prodPages, ctx.scope), candPlp };
  const u = new URL(candPlp);
  return { prodPlp: new URL(u.pathname + u.search, prodAt).toString(), candPlp };
}

async function resolvePlpUrlUnscoped(
  flows: CheckContext["prodFlows"],
  pages: CheckContext["prodPages"],
  scope?: RoutesScope | null,
): Promise<string | null> {
  const fromFlow = pickPlpUrl(flows);
  if (fromFlow) return fromFlow;
  const paired = pages.find((p) => p.pairKey && looksLikePlpUrl(p.finalUrl || p.url));
  if (paired) return paired.finalUrl || paired.url;
  if (pages.length === 0) return null;
  if (scope && !inScope(new URL(pages[0]!.url).pathname, scope)) return null;
  const discovered = await discoverPlpFromHome(pages[0]!.url);
  return discovered && looksLikePlpUrl(discovered) ? discovered : null;
}

/** Exported for reuse by `plp-sorting.ts` — same "where's the PLP" heuristic. */
export function pickPlpUrl(flows: CheckContext["prodFlows"]): string | null {
  for (const fc of flows) {
    // The interactive `plp` flow captures the PLP page directly too (no
    // purchase-journey required) — so a `--flows plp`-only run can still
    // feed this check a URL instead of falling all the way back to
    // scraping the home page.
    if (fc.flow !== "purchase-journey" && fc.flow !== "plp") continue;
    if (fc.flow === "purchase-journey") {
      const plpStep = fc.steps?.find((s) => s.name === "navigate-plp" && s.status === "ok");
      if (plpStep?.url && looksLikePlpUrl(plpStep.url)) return plpStep.url;
    }
    // Fallback: any PLP-looking URL in the captured pages
    const plpPage: PageCapture | undefined = fc.pages.find((p) => looksLikePlpUrl(p.url));
    if (plpPage) return plpPage.url;
  }
  return null;
}

/** Overlap helper used by the fetch-based fallback — re-exported from the
 *  shared pure module so this file and `engine/flows/simple.ts` can't
 *  drift on the overlap formula. */
const setOverlap = hrefOverlap;

interface PlpStepPaginationData {
  /** Mode reported by `detect-pagination-mode` ("unknown" if that step is missing). */
  mode: string;
  /** Status of `verify-pagination` ("skipped" for mode=none, null if the step never ran). */
  verifyStatus: "ok" | "skipped" | "failed" | null;
  detail?: Record<string, unknown>;
}

/**
 * Pull the interactive pagination verdict out of a side's `plp` FlowCapture,
 * if one ran. Returns null when no `plp` flow (with these steps) is present
 * — the caller then falls back entirely to the fetch-based probe for that
 * side, exactly like before this feature existed.
 */
function pickPlpStepData(flows: FlowCapture[]): PlpStepPaginationData | null {
  for (const fc of flows) {
    if (fc.flow !== "plp") continue;
    const steps = fc.steps ?? [];
    const detectStep = steps.find((s) => s.name === "detect-pagination-mode");
    const verifyStep = steps.find((s) => s.name === "verify-pagination");
    if (!detectStep && !verifyStep) continue;
    const mode = (detectStep?.detail?.mode as string | undefined) ?? "unknown";
    return { mode, verifyStatus: verifyStep?.status ?? null, detail: verifyStep?.detail };
  }
  return null;
}
