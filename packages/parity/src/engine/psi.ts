// PageSpeed Insights reader for `parity vitals --psi`. Local Lighthouse reads 96-98 where PSI reads
// 76-90 on the same page (a different machine, a different network model, and a UA that can trigger
// a framework's bot variant), so a local gate passes what the client sees failing. This reads the
// number the client sees.
import { percentile } from "./collect.ts";
import type { LhScores, PsiField, Viewport, WebVitals } from "../types/schema.ts";

const ENDPOINT = "https://www.googleapis.com/pagespeedonline/v5/runPagespeed";
const RETRY_STATUSES = new Set([429, 500, 502, 503, 504]);

export interface PsiSample {
  vitals: WebVitals;
  scores: LhScores;
}

export interface PsiDeps {
  fetch?: typeof fetch;
  /** Injected so tests do not wait out the backoff. */
  sleep?: (ms: number) => Promise<void>;
  key?: string;
  maxRetries?: number;
}

type Audits = Record<string, { numericValue?: number } | undefined>;
interface PsiBody {
  error?: { code?: number; message?: string };
  lighthouseResult?: {
    audits?: Audits;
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

  let lastErr = "";
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (attempt > 0) await sleep(2000 * 2 ** (attempt - 1));
    let res: Response;
    try {
      res = await doFetch(`${ENDPOINT}?${params}`);
    } catch (err) {
      lastErr = `network error: ${(err as Error).name}`;
      continue;
    }
    if (RETRY_STATUSES.has(res.status)) {
      lastErr = `PSI answered ${res.status}`;
      continue;
    }
    const body = (await res.json().catch(() => ({}))) as PsiBody;
    if (!res.ok) throw new Error(`PSI answered ${res.status}: ${body.error?.message ?? "no message"}`);
    return parsePsi(body);
  }
  throw new Error(`${lastErr} after ${maxRetries + 1} attempts`);
}

export function parsePsi(body: PsiBody): PsiSample {
  const lh = body.lighthouseResult;
  const a = lh?.audits ?? {};
  const lcp = num(a["largest-contentful-paint"]?.numericValue);
  // No LCP means Lighthouse did not paint (NO_FCP, runtime error): a read of nothing, not a fast page.
  if (lcp == null) {
    throw new Error(`PSI returned no LCP${lh?.runtimeError ? `: ${lh.runtimeError.code}` : ""}`);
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
    return v.length ? percentile([...v].sort((x, y) => x - y), 50) : null;
  };
  const last = samples[samples.length - 1]!;
  return {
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
