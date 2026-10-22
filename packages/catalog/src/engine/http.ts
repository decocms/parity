import { sleep } from "./io.ts";

type CallResult<T> = { status: number; json: T; total?: number };
export type Call = <T = unknown>(
  method: string,
  path: string,
  body?: unknown,
) => Promise<CallResult<T>>;
export type Api = {
  call: Call;
  stats: { requests: number; r429: number; throttleSleeps: number };
};

export type ClientOpts = {
  base: string;
  headers: Record<string, string>;
  /** Requests per second while the platform's bucket is healthy. */
  rate: number;
};

/**
 * A JSON client that paces request starts at `rate` req/s, drops to 1 req/s when the platform
 * reports a nearly empty bucket (`x-rate-limit-remaining` ≤ 50), and honours 429 `retry-after`.
 *
 * A POST is never retried on a 5xx: an upstream that downloads images inside the request can time
 * out after the record was created, and a blind retry duplicates it. Callers look the record up
 * instead (the engine's `find` step).
 */
export function httpClient(o: ClientOpts): Api {
  const stats = { requests: 0, r429: 0, throttleSleeps: 0 };
  let last = 0;
  let remainingSeen = Number.POSITIVE_INFINITY;
  const call: Call = async <T>(method: string, path: string, body?: unknown) => {
    for (let i = 0; ; i++) {
      // reserve the slot synchronously so concurrent workers stay spaced
      last = Math.max(Date.now(), last + 1000 / (remainingSeen > 50 ? o.rate : 1));
      const wait = last - Date.now();
      if (wait > 0) await sleep(wait);
      stats.requests++;
      const r = await fetch(o.base + path, {
        method,
        headers: { "Content-Type": "application/json", ...o.headers },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(240_000),
      });
      if (r.status === 429 || (r.status >= 502 && method !== "POST")) {
        if (r.status === 429) stats.r429++;
        if (i >= 6) throw new Error(`${method} ${path}: HTTP ${r.status} after retries`);
        const ra =
          Number(r.headers.get("retry-after")) * 1000 ||
          Number(r.headers.get("x-rate-limit-reset")) ||
          1000 * 2 ** i;
        await sleep(ra + 100);
        continue;
      }
      if (r.headers.has("x-rate-limit-remaining")) {
        remainingSeen = Number(r.headers.get("x-rate-limit-remaining"));
        if (remainingSeen <= 2) {
          stats.throttleSleeps++;
          await sleep(Number(r.headers.get("x-rate-limit-reset")) || 1000);
        }
      }
      const text = await r.text();
      let json: unknown = text;
      try {
        json = JSON.parse(text);
      } catch {
        /* non-JSON bodies are reported as text */
      }
      if (!r.ok && r.status !== 404) {
        const detail =
          typeof json === "string" ? json.slice(0, 200) : JSON.stringify(json).slice(0, 300);
        throw new Error(`${method} ${path}: HTTP ${r.status} ${detail}`);
      }
      return {
        status: r.status,
        json: json as T,
        total: Number(r.headers.get("x-total-count")) || undefined,
      };
    }
  };
  return { call, stats };
}
