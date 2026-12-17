import { resolveSitemapUrls } from "../diff/sitemap.ts";
import { politeFetch } from "../engine/noise.ts";
import type { CheckResult, Issue } from "../types/schema.ts";
import { isLocalhost } from "../util/localhost.ts";
import type { CheckContext } from "./index.ts";

/**
 * URL compatibility sweep: every URL prod's sitemap lists is a URL search engines and
 * bookmarks hold. For a bounded sample, ask both sides (no redirect followed) and compare what
 * each does with the path, plus the trailing-slash twin. `redirects-parity` only sees the pages
 * the run happened to capture; the sitemap is where the legacy slugs live (VTEX PDPs
 * `<name>-<7 digits>-<3 digits>[-<sku>]/p`).
 *
 * Only prod's answer sets the bar: a URL prod itself 404s or errors on protects nothing. A
 * localhost cand answers HTTP like a dev server, not like the deployed redirect table, so its
 * findings are all `inconclusive`. Origins come from the captured pages, so the sweep needs a
 * run with pages on both sides.
 */
const SWEEP_MAX_URLS = 20;
const CONCURRENCY = 4;
const TIMEOUT_MS = 10_000;

type Outcome =
  | { kind: "ok" }
  | { kind: "redirect"; status: number; path: string }
  | { kind: "gone"; status: number }
  | { kind: "error" };

export async function urlCompatSweep(ctx: CheckContext): Promise<CheckResult> {
  const start = Date.now();
  const prodSeed = ctx.prodPages[0]?.url;
  const candSeed = ctx.candPages[0]?.url;
  if (!prodSeed || !candSeed) return skip(start, "sem páginas nos dois lados — nada a varrer");
  const prodOrigin = new URL(prodSeed).origin;
  const candOrigin = new URL(candSeed).origin;

  const sitemap = await resolveSitemapUrls(prodOrigin, undefined, { decoFallback: false, scope: ctx.scope });
  const paths = samplePaths(sitemap);
  if (paths.length === 0) return skip(start, ctx.scope ? "nothing compared: no sitemap URL of prod is inside routes.json" : "sitemap de prod vazio ou ausente — nada a varrer");

  const lenient = isLocalhost(candOrigin);
  const issues: Issue[] = [];
  let compared = 0;
  const probes = paths.flatMap((p) => [p, toggleSlash(p)]);
  await mapLimit(probes, CONCURRENCY, async (path) => {
    const prod = await outcome(prodOrigin, path);
    if (prod.kind === "gone" || prod.kind === "error") return; // prod protects nothing here
    const cand = await outcome(candOrigin, path);
    compared++;
    const issue = judge(path, prod, cand, lenient);
    if (issue) issues.push(issue);
  });

  if (compared === 0) return skip(start, "prod não respondeu nenhuma URL do sitemap — nada a validar");
  issues.sort((a, b) => a.id.localeCompare(b.id));
  const live = issues.filter((i) => !i.inconclusive);
  return {
    name: "url-compat-sweep",
    status: live.some((i) => i.severity === "high") ? "fail" : issues.length > 0 ? "warn" : "pass",
    severity: "high",
    durationMs: Date.now() - start,
    summary: `${compared} URL(s) do sitemap de prod comparada(s) (amostra de ${paths.length}), ${issues.length} divergência(s)${lenient ? " (cand local: inconclusivo)" : ""}`,
    issues,
  };
}

function judge(path: string, prod: Outcome, cand: Outcome, lenient: boolean): Issue | undefined {
  const base = { category: "seo" as const, check: "url-compat-sweep", page: path };
  const mk = (kind: string, severity: Issue["severity"], summary: string, soft = false): Issue => ({
    ...base,
    id: `url-compat:${kind}:${path}`,
    severity,
    summary,
    ...(lenient || soft ? { inconclusive: true } : {}),
  });
  if (cand.kind === "error") return mk("cand-unreachable", "medium", `Candidato não respondeu a ${path}`, true);
  if (prod.kind === "ok") {
    if (cand.kind === "gone") return mk("gone", "high", `${path}: prod responde 200, candidato ${cand.status}`);
    if (cand.kind === "redirect")
      return mk("cand-redirects", "medium", `${path}: prod responde 200, candidato redireciona (${cand.status}) para ${cand.path}`, true);
    return undefined;
  }
  if (prod.kind === "redirect") {
    if (cand.kind === "gone") return mk("gone", "high", `${path}: prod redireciona para ${prod.path}, candidato ${cand.status}`);
    if (cand.kind === "ok") return mk("redirect-lost", "medium", `${path}: prod redireciona para ${prod.path}, candidato serve 200 no lugar`);
    if (cand.kind === "redirect" && cand.path !== prod.path)
      return mk("redirect-target", "medium", `${path}: redirect diverge, prod→${prod.path} cand→${cand.path}`, true);
  }
  return undefined;
}

async function outcome(origin: string, path: string): Promise<Outcome> {
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await politeFetch(new URL(path, origin), {
      signal: controller.signal,
      redirect: "manual",
      headers: { "User-Agent": "Mozilla/5.0 (compatible; parity-cli/0.1)" },
    });
    await res.body?.cancel();
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      return loc ? { kind: "redirect", status: res.status, path: pathOf(loc, origin) } : { kind: "error" };
    }
    if (res.status >= 200 && res.status < 300) return { kind: "ok" };
    return { kind: "gone", status: res.status };
  } catch {
    return { kind: "error" };
  } finally {
    clearTimeout(t);
  }
}

/** Evenly spaced, so a long sitemap is sampled across its sections rather than its first page. */
function samplePaths(urls: string[]): string[] {
  const paths = [...new Set(urls.map((u) => pathOf(u, "https://x.invalid")))].filter((p) => p !== "/");
  if (paths.length <= SWEEP_MAX_URLS) return paths;
  const step = paths.length / SWEEP_MAX_URLS;
  return Array.from({ length: SWEEP_MAX_URLS }, (_, i) => paths[Math.floor(i * step)]!);
}

function pathOf(url: string, origin: string): string {
  try {
    const u = new URL(url, origin);
    return u.pathname + u.search;
  } catch {
    return url;
  }
}

function toggleSlash(path: string): string {
  const [p = "", q = ""] = path.split(/(?=\?)/);
  return (p.endsWith("/") ? p.slice(0, -1) : `${p}/`) + q;
}

async function mapLimit<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) await fn(items[next++]!);
    }),
  );
}

function skip(start: number, summary: string): CheckResult {
  return {
    name: "url-compat-sweep",
    status: "skipped",
    severity: "high",
    durationMs: Date.now() - start,
    summary,
    issues: [],
  };
}
