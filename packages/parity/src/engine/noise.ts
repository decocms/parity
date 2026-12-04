import chalk from "chalk";
import type { Browser, BrowserContext, Page } from "playwright";
import { isLocalhost } from "../util/localhost.ts";

/**
 * Polite crawling (#769). Parity runs against a client's production store, whose capacity is not
 * ours: a sweep that opens six pages, fires 25 link probes and walks a sitemap at once can pile
 * connections onto the origin, collect 429s, or trip a WAF rule that blocks our egress IP for the
 * rest of the migration. Every request parity makes on purpose to a live store goes through one
 * per-host limiter: a token bucket (rate + burst), an in-flight cap, jitter, and a backoff on
 * 429/503 that honours `Retry-After`. Profile numbers are ARTEX's `egress` profiles.
 *
 * Local hosts (the candidate's dev server) bypass it: we own that capacity, and pacing it would
 * only slow the run.
 */

export const NOISE_PROFILE_NAMES = ["off", "quiet", "balanced", "aggressive"] as const;
export type NoiseProfileName = (typeof NOISE_PROFILE_NAMES)[number];

export interface NoiseProfile {
  name: NoiseProfileName;
  /** Token refill per host, requests per second. 0 = off. */
  rps: number;
  burst: number;
  maxInFlight: number;
  /** Each send waits a uniform [0, min(jitter / rps, 250 ms)]. */
  jitter: number;
  /** How long an identical plain GET is served from the in-run cache. */
  cacheTtlMs: number;
  /** Retries after a 429/503, GET/HEAD only. */
  maxRetries: number;
  /** Backoff without `Retry-After`, doubled per retry. */
  baseDelayMs: number;
  /** Cap of one backoff: a longer `Retry-After` pauses the host this long and is not retried. */
  maxDelayMs: number;
}

export const NOISE_PROFILES: Record<NoiseProfileName, NoiseProfile> = {
  off: {
    name: "off",
    rps: 0,
    burst: 0,
    maxInFlight: Number.POSITIVE_INFINITY,
    jitter: 0,
    cacheTtlMs: 0,
    maxRetries: 0,
    baseDelayMs: 0,
    maxDelayMs: 0,
  },
  quiet: {
    name: "quiet",
    rps: 2,
    burst: 4,
    maxInFlight: 1,
    jitter: 0.5,
    cacheTtlMs: 60_000,
    maxRetries: 3,
    baseDelayMs: 2_000,
    maxDelayMs: 60_000,
  },
  balanced: {
    name: "balanced",
    rps: 5,
    burst: 10,
    maxInFlight: 2,
    jitter: 0.2,
    cacheTtlMs: 30_000,
    maxRetries: 3,
    baseDelayMs: 1_000,
    maxDelayMs: 30_000,
  },
  aggressive: {
    name: "aggressive",
    rps: 20,
    burst: 40,
    maxInFlight: 4,
    jitter: 0.1,
    cacheTtlMs: 10_000,
    maxRetries: 2,
    baseDelayMs: 500,
    maxDelayMs: 10_000,
  },
};

export function isNoiseProfileName(v: unknown): v is NoiseProfileName {
  return (NOISE_PROFILE_NAMES as readonly unknown[]).includes(v);
}

/** `Retry-After` is either delta-seconds or an HTTP-date. */
export function retryAfterMs(value: string | null | undefined, now = Date.now()): number | null {
  if (!value?.trim()) return null;
  const secs = Number(value.trim());
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const at = Date.parse(value);
  return Number.isNaN(at) ? null : Math.max(0, at - now);
}

export interface PoliteOptions {
  /**
   * Started once the request has its slot, not when the caller built it: an
   * `AbortSignal.timeout` created before the call would spend itself in the queue, and a link probe
   * that times out while waiting its turn reads as a broken link.
   */
  timeoutMs?: number;
  /** `false` for probes whose repeat is the point (a second GET to observe a cache HIT). */
  dedupe?: boolean;
}

interface HostState {
  tokens: number;
  refilledAt: number;
  inFlight: number;
  waiters: Array<() => void>;
  notBefore: number;
}

interface Snapshot {
  status: number;
  statusText: string;
  headers: [string, string][];
  url: string;
  body: ArrayBuffer;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const NULL_BODY = new Set([101, 204, 205, 304]);

function parse(input: string | URL): URL | null {
  try {
    const u = new URL(input);
    return u.protocol === "http:" || u.protocol === "https:" ? u : null;
  } catch {
    return null;
  }
}

export class NoiseLimiter {
  private hosts = new Map<string, HostState>();
  private cache = new Map<string, { exp: number; res: Promise<Snapshot> }>();

  constructor(
    readonly profile: NoiseProfile,
    private log: (line: string) => void = (l) => console.error(chalk.yellow(l)),
    private random: () => number = Math.random,
  ) {}

  private bypass(url: URL | null): url is null {
    return url === null || this.profile.rps <= 0 || isLocalhost(url.href);
  }

  private state(host: string): HostState {
    let h = this.hosts.get(host);
    if (!h) {
      h = {
        tokens: this.profile.burst,
        refilledAt: Date.now(),
        inFlight: 0,
        waiters: [],
        notBefore: 0,
      };
      this.hosts.set(host, h);
    }
    return h;
  }

  /** Wait for a slot and a token on the URL's host; call the returned function when the request is done. */
  async acquire(input: string | URL): Promise<() => void> {
    const url = parse(input);
    if (this.bypass(url)) return () => {};
    const p = this.profile;
    const h = this.state(url.host);
    while (h.inFlight >= p.maxInFlight) await new Promise<void>((r) => h.waiters.push(r));
    h.inFlight++;
    for (;;) {
      const now = Date.now();
      h.tokens = Math.min(p.burst, h.tokens + ((now - h.refilledAt) / 1000) * p.rps);
      h.refilledAt = now;
      const wait = Math.max(h.notBefore - now, h.tokens >= 1 ? 0 : ((1 - h.tokens) / p.rps) * 1000);
      if (wait <= 0) break;
      await sleep(wait);
    }
    h.tokens -= 1;
    const jitter = this.random() * Math.min((p.jitter / p.rps) * 1000, 250);
    if (jitter > 0) await sleep(jitter);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      h.inFlight--;
      h.waiters.shift()?.();
    };
  }

  /**
   * Record a response status. On 429/503 the whole host pauses (every caller, not just this one —
   * the origin said it is overloaded, not that this URL is) and one line is logged. Returns the
   * backoff in ms, or null when the status asks for none.
   */
  observe(
    input: string | URL,
    status: number,
    retryAfter?: string | null,
    attempt = 0,
  ): number | null {
    if (status !== 429 && status !== 503) return null;
    const url = parse(input);
    if (this.bypass(url)) return null;
    const p = this.profile;
    const fromHeader = retryAfterMs(retryAfter);
    const delay = fromHeader ?? p.baseDelayMs * 2 ** attempt;
    const h = this.state(url.host);
    h.notBefore = Math.max(h.notBefore, Date.now() + Math.min(delay, p.maxDelayMs));
    this.log(
      `[noise] ${status} from ${url.host}: backing off ${(Math.min(delay, p.maxDelayMs) / 1000).toFixed(1)}s${fromHeader != null ? " (Retry-After)" : ""} [${p.name}]`,
    );
    return delay;
  }

  /** `fetch`, paced per host. Identical plain GETs within `cacheTtlMs` share one request. */
  async fetch(
    input: string | URL,
    init: RequestInit = {},
    opts: PoliteOptions = {},
  ): Promise<Response> {
    const url = parse(input);
    if (this.bypass(url)) return fetch(input, withTimeout(init, opts.timeoutMs));
    const method = (init.method ?? "GET").toUpperCase();
    if (method !== "GET" || init.body != null || opts.dedupe === false)
      return this.send(url, init, opts);
    const key = `${url.href} ${init.redirect ?? ""} ${JSON.stringify([...new Headers(init.headers)])}`;
    const now = Date.now();
    let hit = this.cache.get(key);
    if (!hit || (hit.exp > 0 && hit.exp <= now)) {
      for (const [k, v] of this.cache) if (v.exp > 0 && v.exp <= now) this.cache.delete(k);
      // ponytail: waiters share the first caller's signal; if it aborts they all get the abort.
      const entry = { exp: 0, res: this.send(url, init, opts).then(snapshot) };
      entry.res.then(
        () => {
          entry.exp = Date.now() + this.profile.cacheTtlMs;
        },
        () => {
          if (this.cache.get(key) === entry) this.cache.delete(key);
        },
      );
      this.cache.set(key, entry);
      hit = entry;
    }
    return toResponse(await hit.res);
  }

  private async send(url: URL, init: RequestInit, opts: PoliteOptions): Promise<Response> {
    const method = (init.method ?? "GET").toUpperCase();
    for (let attempt = 0; ; attempt++) {
      const release = await this.acquire(url);
      let res: Response;
      try {
        res = await fetch(url, withTimeout(init, opts.timeoutMs));
      } finally {
        release();
      }
      const delay = this.observe(url, res.status, res.headers.get("retry-after"), attempt);
      const retryable = (method === "GET" || method === "HEAD") && init.body == null;
      if (
        delay == null ||
        !retryable ||
        attempt >= this.profile.maxRetries ||
        delay > this.profile.maxDelayMs
      )
        return res;
      await res.body?.cancel();
    }
  }
}

function withTimeout(init: RequestInit, timeoutMs?: number): RequestInit {
  return timeoutMs ? { ...init, signal: AbortSignal.timeout(timeoutMs) } : init;
}

async function snapshot(res: Response): Promise<Snapshot> {
  return {
    status: res.status,
    statusText: res.statusText,
    headers: [...res.headers],
    url: res.url,
    body: await res.arrayBuffer(),
  };
}

function toResponse(s: Snapshot): Response {
  const r = new Response(NULL_BODY.has(s.status) ? null : s.body.slice(0), {
    status: s.status,
    statusText: s.statusText,
    headers: s.headers,
  });
  Object.defineProperty(r, "url", { value: s.url });
  return r;
}

// Off until the CLI picks a profile, so library callers and tests keep plain `fetch` semantics.
let current = new NoiseLimiter(NOISE_PROFILES.off);

export function setNoiseProfile(name: NoiseProfileName): NoiseLimiter {
  current = new NoiseLimiter(NOISE_PROFILES[name]);
  return current;
}

export const noise = (): NoiseLimiter => current;

export const politeFetch = (input: string | URL, init?: RequestInit, opts?: PoliteOptions) =>
  current.fetch(input, init, opts);

const gated = new WeakSet<Page>();

/**
 * A browser navigation holds a slot for the whole `goto` and reports a 429/503 to the host's
 * backoff. It is never cached: a navigation is the measurement, and two captures of one URL are
 * two observations. The subresources the page then loads are not paced — a real visitor loads
 * them too.
 */
function gatePage(page: Page): Page {
  if (gated.has(page)) return page;
  gated.add(page);
  const raw = page.goto.bind(page);
  page.goto = (async (url: string, options?: Parameters<Page["goto"]>[1]) => {
    const limiter = current;
    const release = await limiter.acquire(url);
    try {
      const res = await raw(url, options);
      if (res) limiter.observe(url, res.status(), res.headers()["retry-after"]);
      return res;
    } finally {
      release();
    }
  }) as Page["goto"];
  return page;
}

function gateContext(ctx: BrowserContext): BrowserContext {
  ctx.on("page", gatePage);
  const rawNewPage = ctx.newPage.bind(ctx);
  ctx.newPage = (async () => gatePage(await rawNewPage())) as BrowserContext["newPage"];
  return ctx;
}

/** Called by `launchBrowser`, the one place a browser is made, so no call site has to opt in. */
export function gateNavigations(browser: Browser): Browser {
  const rawNewContext = browser.newContext.bind(browser);
  browser.newContext = (async (o?: Parameters<Browser["newContext"]>[0]) =>
    gateContext(await rawNewContext(o))) as Browser["newContext"];
  const rawNewPage = browser.newPage.bind(browser);
  browser.newPage = (async (o?: Parameters<Browser["newPage"]>[0]) =>
    gatePage(await rawNewPage(o))) as Browser["newPage"];
  return browser;
}
