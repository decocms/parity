import { classifyPath } from "../engine/sitemap-discover.ts";
import { type LoginMode, classifyLoginMode } from "../engine/login/mode.ts";
import { LOGIN_ADAPTERS, type LoginAdapter } from "../engine/platforms/index.ts";
import { fetchSitemap, parseSitemap } from "../diff/sitemap.ts";
import { detectPlatform } from "../learned/platform.ts";
import { classifyLiveStack, isDecoTanstack } from "../migrate/sources/classify.ts";
import { type Access, type FastStoreRecommendation, recommendFastStoreTarget } from "./recommend.ts";

/**
 * `parity intake detect` — research a live site from public signals, so the
 * wizard can pre-fill the intake. Nothing here is a new fingerprint: the stack
 * verdict is `classifyLiveStack`, the commerce platform is `detectPlatform`,
 * "already deco on TanStack" is the `$_TSR` marker of `engine/variant.ts`, the
 * login verdict is `classifyLoginMode` (the same classifier `login-flow` uses,
 * fed with what a plain HTTP fetch can see), and the sitemap is `diff/sitemap`.
 *
 * Every verdict carries its evidence, and `unknown` means "the signals do not
 * say": a static fetch cannot see a login that mounts client-side, and guessing
 * there is how a wizard pre-fills the wrong migration. Read-only: GETs only.
 */
export type DetectedPlatform =
  | "vtex-io"
  | "deco-fresh"
  | "deco-tanstack"
  | "faststore"
  | "wake"
  | "shopify"
  // Never detected from a page: set by the wizard when the source is a .fig upload.
  | "figma"
  | "unknown";

export type DetectedKind = "framework" | "storefront-replatform" | "commerce-backend-swap" | "framework-upgrade" | "unknown";

type Ownership = "platform" | "site-code" | "none" | "unknown";

export interface Detection {
  prodUrl: string;
  platform: DetectedPlatform;
  /** Commerce backend, from `classifyLiveStack` (falls back to `detectPlatform`). */
  commerce: string;
  vtexAccount?: string;
  decoSite?: string;
  htmx: boolean;
  checkout: Ownership;
  login: LoginMode;
  sitemap: {
    present: boolean;
    url?: string;
    isIndex?: boolean;
    childSitemaps?: number;
    /** URLs read from the root sitemap, or from its first child when the root is an index. */
    sampled?: number;
    kinds?: Record<string, number>;
  };
  /** Per field (`platform`, `vtexAccount`, `login`, ...): the signals behind the verdict. */
  evidence: Record<string, string[]>;
  suggestedKind: DetectedKind;
  /** Playbook path under skills/, relative to `agentKitRoot()` — only for a frontend that has one. */
  suggestedSource?: string;
  /** Registered target id; absent when nothing can be suggested. */
  suggestedTarget?: string;
  alternativeTargets?: string[];
  /**
   * A VTEX IO store going to FastStore: which of the two FastStore targets, and why, from the access in the context
   * (`recommendFastStoreTarget`). The person can always choose `other`.
   */
  faststore?: FastStoreRecommendation;
  note?: string;
}

const SOURCE_PLAYBOOK: Partial<Record<DetectedPlatform, string>> = {
  "vtex-io": "skills/source-vtex-io/SKILL.md",
  "deco-fresh": "skills/source-deco-fresh/SKILL.md",
  "deco-tanstack": "skills/source-deco-tanstack/SKILL.md",
  faststore: "skills/source-faststore-v4/SKILL.md",
  figma: "skills/source-figma/SKILL.md",
};

const first = (re: RegExp, text: string) => re.exec(text)?.[1]?.toLowerCase();

/** The VTEX account a text names in its asset or backend hosts (`acme.vtexassets.com`); undefined = none. */
export const vtexAccountIn = (text: string): string | undefined =>
  first(/\/\/([a-z0-9-]+)\.vtexassets\.com/i, text) ??
  first(/\/\/([a-z0-9-]+)\.vteximg\.com\.br/i, text) ??
  first(/\/\/([a-z0-9-]+)\.vtexcommercestable\.com\.br/i, text) ??
  first(/\/\/([a-z0-9-]+)\.myvtex\.com/i, text);
const vtexHeaders = (h: Record<string, string>) =>
  Object.keys(h).filter((k) => k.startsWith("x-vtex")).concat(/vtex/i.test(`${h["powered-by"] ?? ""} ${h["x-powered-by"] ?? ""}`) ? ["powered-by: vtex"] : []);

/**
 * What a page cannot tell: the deco TanStack MAJOR (`@decocms/blocks` is not in the HTML) and the
 * target the owner picked. `frameworkMajor` comes from a local checkout (`detectDecoTanstackMajor`);
 * absent it, a deco TanStack site keeps the conservative backend-swap verdict rather than a guessed upgrade.
 */
export interface DetectContext {
  frameworkMajor?: number | null;
  target?: string;
  /** What the person said they can open of the store: decides which FastStore target is recommended (`recommend.ts`). */
  access?: { repo?: Access; config?: Access };
}

/** Pure: a deco TanStack site's route from its major and chosen target. */
export function routeDecoTanstack(ctx: DetectContext): Pick<Detection, "suggestedKind" | "suggestedTarget" | "note"> {
  const { frameworkMajor: major, target } = ctx;
  if (target && target !== "tanstack-deco" && target !== "tanstack")
    return { suggestedKind: "storefront-replatform", suggestedTarget: target, note: `deco TanStack${major ? ` v${major}` : ""} source ported to ${target}.` };
  if (major && major < 8)
    return { suggestedKind: "framework-upgrade", suggestedTarget: "tanstack-deco", note: `deco TanStack v${major}: upgrade in place to @decocms/blocks 8.` };
  if (major === 8)
    return { suggestedKind: "commerce-backend-swap", note: "Already on @decocms/blocks 8: nothing to upgrade; only a commerce backend swap applies." };
  return { suggestedKind: "commerce-backend-swap", note: "Already on the target stack: only a commerce backend swap applies (framework major unknown from the page; pass a checkout to detect it)." };
}

/** Pure: the home page in, the platform verdict and its evidence out. */
export function detectFromPage(
  url: string,
  html: string,
  headers: Record<string, string> = {},
  ctx: DetectContext = {},
): Pick<Detection, "platform" | "commerce" | "vtexAccount" | "decoSite" | "htmx" | "evidence" | "suggestedKind" | "suggestedSource" | "suggestedTarget" | "alternativeTargets" | "faststore" | "note" | "prodUrl"> {
  const s = classifyLiveStack(html);
  const evidence: Record<string, string[]> = { platform: [...s.evidence] };
  const vh = vtexHeaders(headers);
  const ioMarkers = [
    /render-server|vtex\.render-server/i.test(html) ? "render-server" : "",
    /\/_v\/(segment|private|public)\b/.test(html) ? "/_v/ paths" : "",
    ...vh,
  ].filter(Boolean);

  let platform: DetectedPlatform = "unknown";
  if (s.frontend === "vtex-io") platform = "vtex-io";
  else if (s.frontend === "faststore") {
    platform = "faststore";
    if (/\/api\/graphql/.test(html)) evidence.platform?.push("/api/graphql");
  } else if (s.frontend === "deco-fresh") platform = "deco-fresh";
  else if (s.frontend === "wake") platform = "wake";
  else if (isDecoTanstack(html, s.commerce, headers)) {
    platform = "deco-tanstack";
    evidence.platform?.push("$_TSR");
  } else if (s.commerce === "shopify" || detectPlatform({ url, html, headers }) === "shopify") {
    platform = "shopify";
    evidence.platform?.push("shopify markers");
  } else if (ioMarkers.length >= 2 && s.commerce === "vtex") {
    // Not the Store Framework runtime, but two independent IO tells and the VTEX backend agree.
    platform = "vtex-io";
    evidence.platform?.push(...ioMarkers);
  }
  if (platform === "vtex-io" && ioMarkers.length) evidence.platform?.push(...ioMarkers);

  const account = vtexAccountIn(html);
  const vtexAccount = account ?? (headers["x-vtex-account"] || undefined);
  if (vtexAccount) evidence.vtexAccount = [account ? "asset/backend host in the HTML" : "x-vtex-account header"];
  const decoSite =
    first(/\/\/([a-z0-9-]+)\.deco\.site\b/i, html) ??
    first(/assets\.decocache\.com\/([a-z0-9-]+)\//i, html) ??
    first(/deco-sites\/([a-z0-9-]+)\b/i, html);
  if (decoSite && (platform === "deco-fresh" || platform === "deco-tanstack")) evidence.decoSite = ["asset/site host in the HTML"];

  let suggestedKind: DetectedKind = "unknown";
  let suggestedTarget: string | undefined;
  let alternativeTargets: string[] | undefined;
  let note: string | undefined;
  let faststore: FastStoreRecommendation | undefined;
  if (platform === "deco-fresh") {
    suggestedKind = "framework";
    suggestedTarget = "tanstack-deco";
  } else if (platform === "deco-tanstack") {
    const r = routeDecoTanstack(ctx);
    suggestedKind = r.suggestedKind;
    suggestedTarget = r.suggestedTarget;
    note = r.note;
  } else if (platform !== "unknown") {
    suggestedKind = "storefront-replatform";
    suggestedTarget = "tanstack-deco";
    // Nothing on the page points at a target: say it is a default, or it reads as a finding.
    note = "The suggested target is parity's default for a hosted storefront, not something read from the site.";
    if (platform === "vtex-io") {
      faststore = recommendFastStoreTarget(ctx.access ?? {});
      alternativeTargets = [faststore.target, faststore.other.target];
    }
  }
  // `custom` is unknown and `deco` a framework: neither names a commerce backend.
  const seen = detectPlatform({ url, html, headers });
  const fallback = seen === "custom" || seen === "deco" ? "unknown" : seen;
  const out: ReturnType<typeof detectFromPage> = {
    prodUrl: url,
    platform,
    commerce: s.commerce !== "unknown" ? s.commerce : fallback,
    htmx: s.htmx,
    evidence,
    suggestedKind,
  };
  if (vtexAccount) out.vtexAccount = vtexAccount;
  if (decoSite && evidence.decoSite) out.decoSite = decoSite;
  const playbook = SOURCE_PLAYBOOK[platform];
  if (playbook) out.suggestedSource = playbook;
  if (suggestedTarget) out.suggestedTarget = suggestedTarget;
  if (alternativeTargets) out.alternativeTargets = alternativeTargets;
  if (faststore) out.faststore = faststore;
  if (note) out.note = note;
  return out;
}

/** Pure: a fetched /login page as the classifier's evidence. A form that mounts client-side stays `unknown`. */
export function loginModeFromFetch(siteUrl: string, finalUrl: string, status: number, html: string, headers: Record<string, string>): LoginMode {
  const any = (test: (a: LoginAdapter) => boolean) => LOGIN_ADAPTERS.some(test);
  const frame = any((a) => a.frameHtml.test(html));
  const lower = html.toLowerCase();
  return classifyLoginMode({
    finalUrl,
    siteHost: new URL(siteUrl).host,
    hasForm: /<input[^>]+type=["']?(email|password)/i.test(html) || frame,
    // A fetched page is not run, so its runtime global can only be found as text.
    ioRuntime: any((a) => lower.includes(a.runtimeGlobal.toLowerCase()) || a.runtimeHtml.test(html)),
    vtexidUi: frame,
    entryMissing: status >= 400 || html.trim().length === 0,
    platformAssets: any((a) => a.asset.test(html)),
    platformServed: any((a) => a.servedBy(headers)),
  });
}

/** Pure: who owns /checkout. Only a platform signal is reported; absence of one is `unknown`, not `site-code`. */
export function checkoutOwner(siteUrl: string, finalUrl: string, status: number, headers: Record<string, string>): { owner: Ownership; evidence: string[] } {
  if (status === 404) return { owner: "none", evidence: ["/checkout answered 404"] };
  const host = new URL(finalUrl).host;
  const site = new URL(siteUrl).host.replace(/^www\./, "");
  const offSite = host.replace(/^www\./, "") !== site && !host.endsWith(`.${site}`);
  if (offSite && /vtexcommercestable|myvtex|vtex\.com|shopify|checkout\./i.test(host)) return { owner: "platform", evidence: [`redirects to ${host}`] };
  const vh = vtexHeaders(headers);
  if (vh.length) return { owner: "platform", evidence: vh };
  if (/\/checkouts?\//.test(new URL(finalUrl).pathname)) return { owner: "platform", evidence: ["/checkouts/ path"] };
  return { owner: "unknown", evidence: ["no platform signal on /checkout"] };
}

const get = async (url: string, f: typeof fetch) => {
  const res = await f(url, { redirect: "follow", signal: AbortSignal.timeout(15_000), headers: { "user-agent": "Mozilla/5.0 (compatible; parity-intake)" } });
  const headers: Record<string, string> = {};
  res.headers.forEach((v, k) => {
    headers[k] = v;
  });
  return { url: res.url || url, status: res.status, headers, html: await res.text() };
};

export async function detectUrl(url: string, fetchFn: typeof fetch = (...a) => fetch(...a), ctx: DetectContext = {}): Promise<Detection> {
  const home = await get(url, fetchFn);
  const base = detectFromPage(home.url, home.html, home.headers, ctx);
  const origin = new URL(home.url).origin;

  const probe = async <T>(fn: () => Promise<T>): Promise<T | null> => fn().catch(() => null);
  const [login, checkout, sitemap] = await Promise.all([
    probe(async () => {
      let last: { mode: LoginMode; path: string } | null = null;
      for (const path of ["/login", "/account"]) {
        const r = await get(origin + path, fetchFn);
        const mode = loginModeFromFetch(origin, r.url, r.status, r.html, r.headers);
        last = { mode, path };
        if (mode === "platform" || mode === "site-code") break;
      }
      return last;
    }),
    probe(async () => {
      const r = await get(`${origin}/checkout`, fetchFn);
      return checkoutOwner(origin, r.url, r.status, r.headers);
    }),
    probe(async () => {
      const root = await fetchSitemap(origin);
      if (!root) return { present: false } as Detection["sitemap"];
      let parsed = parseSitemap(root.xml);
      const out: Detection["sitemap"] = { present: true, url: root.url, isIndex: parsed.isIndex };
      if (parsed.isIndex) {
        out.childSitemaps = parsed.childSitemaps.length;
        const child = parsed.childSitemaps[0] ? await fetchSitemap(origin, parsed.childSitemaps[0]) : null;
        parsed = child ? parseSitemap(child.xml) : { ...parsed, urls: [] };
      }
      out.sampled = parsed.urls.length;
      const kinds: Record<string, number> = {};
      for (const u of parsed.urls) {
        let k = "other";
        try {
          k = classifyPath(new URL(u).pathname);
        } catch {
          /* unparseable URL stays other */
        }
        kinds[k] = (kinds[k] ?? 0) + 1;
      }
      out.kinds = kinds;
      return out;
    }),
  ]);

  return {
    ...base,
    checkout: checkout?.owner ?? "unknown",
    login: login?.mode ?? "unknown",
    sitemap: sitemap ?? { present: false },
    evidence: {
      ...base.evidence,
      checkout: checkout?.evidence ?? ["probe failed"],
      login: login ? [`${login.path}: ${login.mode}`] : ["probe failed"],
      sitemap: sitemap?.present ? [`${sitemap.url}`] : ["no sitemap.xml / sitemap_index.xml"],
    },
  };
}
