// PageSpeed Insights reader for `parity vitals --psi`. Local Lighthouse reads 96-98 where PSI reads
// 76-90 on the same page (a different machine, a different network model, and a UA that can trigger
// a framework's bot variant), so a local gate passes what the client sees failing. This reads the
// number the client sees.
import type { LhScores, PsiField, Viewport, WebVitals } from "../types/schema.ts";

const ENDPOINT = "https://www.googleapis.com/pagespeedonline/v5/runPagespeed";
const RETRY_STATUSES = new Set([429, 500, 502, 503, 504]);
const RETRY_AFTER_CAP_MS = 120_000;
/**
 * PSI wraps a Lighthouse failure in a 500, so the status alone says "transient" when the page is
 * simply unloadable. Retrying these burns the quota and ends in the same answer: fail at once with
 * PSI's own message. PROTOCOL_TIMEOUT and the like stay retryable.
 */
const DETERMINISTIC =
  /FAILED_DOCUMENT_REQUEST|ERRORED_DOCUMENT_REQUEST|DNS_FAILURE|INVALID_URL|NO_FCP|NO_LCP|NOT_HTML/;

export interface PsiSample {
  /** Where Lighthouse ended up after redirects; absent when PSI did not report it. */
  finalUrl?: string;
  vitals: WebVitals;
  scores: LhScores;
}

export interface PsiDeps {
  fetch?: typeof fetch;
  /** Injected so tests do not wait out the backoff. */
  sleep?: (ms: number) => Promise<void>;
  key?: string;
  maxRetries?: number;
  /** Per attempt. PSI itself can take a minute, so this is generous; default 90 s. */
  timeoutMs?: number;
}

type Audits = Record<string, { numericValue?: number } | undefined>;
interface PsiBody {
  error?: { code?: number; message?: string };
  lighthouseResult?: {
    audits?: Audits;
    finalDisplayedUrl?: string;
    finalUrl?: string;
    categories?: { performance?: { score?: number | null } };
    runtimeError?: { code?: string; message?: string };
  };
  loadingExperience?: {
    overall_category?: string;
    metrics?: Record<string, { percentile?: number } | undefined>;
  };
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** One PSI run. Throws on any failure: an unread side must surface as an error, never as a zero. */
export async function fetchPsi(
  url: string,
  strategy: Viewport,
  deps: PsiDeps = {},
): Promise<PsiSample> {
  const doFetch = deps.fetch ?? fetch;
  const sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const key = deps.key ?? process.env.PARITY_PSI_KEY;
  const params = new URLSearchParams({ url, strategy, category: "performance" });
  // The key rides in the query string, so nothing below may print the request URL.
  if (key) params.set("key", key);
  const maxRetries = deps.maxRetries ?? 3;
  const timeoutMs = deps.timeoutMs ?? 90_000;
  // A keyless quota is tiny and shared: back off harder so a retry is not another 429.
  const baseMs = key ? 2000 : 5000;
  const scrub = (m: string) => (key ? m.split(key).join("***") : m);

  let lastErr = "";
  let timeouts = 0;
  let waitMs = 0;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (attempt > 0) await sleep(waitMs);
    waitMs = baseMs * 2 ** attempt;
    let res: Response;
    try {
      res = await doFetch(`${ENDPOINT}?${params}`, { signal: AbortSignal.timeout(timeoutMs) });
    } catch (err) {
      const name = (err as Error).name;
      lastErr =
        name === "TimeoutError"
          ? `PSI did not answer within ${timeoutMs / 1000}s`
          : `network error: ${name}`;
      // A page that hangs Lighthouse once will usually hang it again: one retry, then give up.
      if (name === "TimeoutError" && ++timeouts > 1) break;
      continue;
    }
    const body = (await res.json().catch(() => ({}))) as PsiBody;
    const msg = scrub(body.error?.message ?? "");
    if (!res.ok) {
      if (RETRY_STATUSES.has(res.status) && !DETERMINISTIC.test(msg)) {
        lastErr = `PSI answered ${res.status}${msg ? `: ${msg}` : ""}`;
        const ra = retryAfterMs(res.headers.get("retry-after"));
        if (ra != null) waitMs = Math.min(ra, RETRY_AFTER_CAP_MS);
        continue;
      }
      throw new Error(`PSI answered ${res.status}: ${msg || "no message"}`);
    }
    const sample = parsePsi(body);
    assertSameSite(url, sample.finalUrl);
    return sample;
  }
  throw new Error(`${lastErr} after ${maxRetries + 1} attempts`);
}

/** Retry-After is delta-seconds or an HTTP date. */
function retryAfterMs(h: string | null): number | null {
  if (!h) return null;
  const secs = Number(h);
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const at = Date.parse(h);
  return Number.isNaN(at) ? null : Math.max(0, at - Date.now());
}

/**
 * A candidate that redirects to prod, a login or a consent wall would be measured as "the page" and
 * read as a pass or a fail of something else. `www.` is folded: an apex/www canonical redirect is not
 * a different site.
 */
export function assertSameSite(requested: string, final: string | undefined): void {
  if (!final) return;
  const host = (u: string) => {
    try {
      return new URL(u).host.replace(/^www\./, "");
    } catch {
      return undefined;
    }
  };
  const [want, got] = [host(requested), host(final)];
  if (want && got && want !== got) {
    throw new Error(`PSI was redirected to another site (${got}): not the page asked for`);
  }
}

export function parsePsi(body: PsiBody): PsiSample {
  const lh = body.lighthouseResult;
  const a = lh?.audits ?? {};
  const lcp = num(a["largest-contentful-paint"]?.numericValue);
  // No LCP means Lighthouse did not paint (NO_FCP, runtime error): a read of nothing, not a fast page.
  if (lcp == null) {
    const re = lh?.runtimeError;
    throw new Error(
      `PSI returned no LCP${re ? `: ${re.code}${re.message ? ` (${re.message})` : ""}` : ""}`,
    );
  }
  const m = body.loadingExperience?.metrics;
  const f = (k: string) => num(m?.[k]?.percentile);
  const cls = f("CUMULATIVE_LAYOUT_SHIFT_SCORE");
  const field: PsiField | undefined = m
    ? {
        lcp: f("LARGEST_CONTENTFUL_PAINT_MS"),
        // CrUX reports CLS multiplied by 100.
        cls: cls == null ? null : cls / 100,
        fcp: f("FIRST_CONTENTFUL_PAINT_MS"),
        ttfb: f("EXPERIMENTAL_TIME_TO_FIRST_BYTE"),
        inp: f("INTERACTION_TO_NEXT_PAINT"),
        category: body.loadingExperience?.overall_category,
      }
    : undefined;
  const perf = num(lh?.categories?.performance?.score);
  return {
    finalUrl: lh?.finalDisplayedUrl ?? lh?.finalUrl,
    vitals: {
      lcp,
      cls: num(a["cumulative-layout-shift"]?.numericValue),
      fcp: num(a["first-contentful-paint"]?.numericValue),
      ttfb: num(a["server-response-time"]?.numericValue),
      inp: null,
      tbt: num(a["total-blocking-time"]?.numericValue),
      si: num(a["speed-index"]?.numericValue),
      source: "psi",
      ...(field ? { field } : {}),
    },
    scores: {
      performance: perf == null ? null : Math.round(perf * 100),
      accessibility: null,
      bestPractices: null,
      seo: null,
    },
  };
}

/** N runs, per-metric median (like local `--runs`). One failed run fails the side: a partial median would hide it. */
export async function measurePsi(
  url: string,
  strategy: Viewport,
  runs: number,
  deps: PsiDeps = {},
): Promise<PsiSample> {
  const samples: PsiSample[] = [];
  for (let i = 0; i < Math.max(1, runs); i++) samples.push(await fetchPsi(url, strategy, deps));
  const med = (pick: (s: PsiSample) => number | null | undefined) => {
    const v = samples.map(pick).filter((x): x is number => x != null);
    // Lower median: an even N averaging the middle pair would invent a fractional score no run produced.
    return v.length ? [...v].sort((x, y) => x - y)[Math.floor((v.length - 1) / 2)]! : null;
  };
  const last = samples[samples.length - 1]!;
  return {
    ...(last.finalUrl ? { finalUrl: last.finalUrl } : {}),
    vitals: {
      ...last.vitals,
      lcp: med((s) => s.vitals.lcp),
      cls: med((s) => s.vitals.cls),
      fcp: med((s) => s.vitals.fcp),
      ttfb: med((s) => s.vitals.ttfb),
      tbt: med((s) => s.vitals.tbt),
      si: med((s) => s.vitals.si),
    },
    scores: { ...last.scores, performance: med((s) => s.scores.performance) },
  };
}
