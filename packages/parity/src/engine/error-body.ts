import type { Page, Response } from "playwright";

/**
 * A 2xx whose JSON body says "error". deco's invoke endpoints answer a failed loader with HTTP 200
 * (`{"<key>":{"error":"Unknown handler: ..."}}`), so the status-code checks never see it and the UI
 * silently keeps its fallback. Only a bounded fact is recorded — the endpoint key and a scrubbed,
 * truncated message — never the body: it can carry tokens, cart contents or personal data.
 */
export interface ErrorBodyHit {
  /** Which call: the invoke key (request body / path suffix) so prod and cand line up, else the pathname. */
  key: string;
  message: string;
}

/** Same-origin API-ish paths only; anything else is a page, an asset or a third party. */
const API_PATH = /\/(?:deco|live)\/invoke|\/_serverFn|\/api\//;
const MAX_BODY_BYTES = 64 * 1024;
const MAX_MESSAGE = 160;

export function isInvokeLikePath(pathname: string): boolean {
  return API_PATH.test(pathname);
}

/** Token-like runs (JWTs, API keys, hex ids) and `Bearer x` never survive into a report. */
export function scrubMessage(raw: string): string {
  return raw
    .replace(/Bearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/[A-Za-z0-9_\-.=+/]{24,}/g, "[redacted]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_MESSAGE);
}

function messageOf(v: unknown): string | null {
  if (v === null || v === undefined || v === false || v === "") return null;
  if (Array.isArray(v)) return v.length === 0 ? null : messageOf(v[0]);
  if (typeof v === "string") return v;
  if (typeof v === "object") {
    const m = (v as { message?: unknown }).message;
    return typeof m === "string" ? m : JSON.stringify(v);
  }
  return String(v);
}

/**
 * Error message carried by a parsed 2xx JSON body, or null. Top-level `error`/`errors`, or — the
 * batched invoke shape — any top-level value that is an object with an `error` key.
 */
export function findErrorBody(json: unknown): string | null {
  if (!json || typeof json !== "object" || Array.isArray(json)) return null;
  const o = json as Record<string, unknown>;
  const top = messageOf(o.error) ?? messageOf(o.errors);
  if (top) return scrubMessage(top);
  for (const v of Object.values(o)) {
    if (v && typeof v === "object" && !Array.isArray(v) && "error" in v) {
      const m = messageOf((v as { error?: unknown }).error);
      if (m) return scrubMessage(m);
    }
  }
  return null;
}

/** `{"key": "vtex/loaders/x.ts", ...}` body, or `/live/invoke/<key>` path suffix, else the pathname. */
export function invokeKeyOf(url: string, postData: string | null): string {
  let pathname = url;
  try {
    pathname = new URL(url).pathname;
  } catch {
    /* keep raw */
  }
  if (postData) {
    try {
      const k = (JSON.parse(postData.slice(0, MAX_BODY_BYTES)) as { key?: unknown }).key;
      if (typeof k === "string" && k) return k;
    } catch {
      /* not JSON */
    }
  }
  const m = pathname.match(/\/(?:deco|live)\/invoke\/(.+)$/);
  return m?.[1] ?? pathname;
}

/** Reads the response only when it is a same-origin JSON GET/POST to an API-like path, within the size cap. */
export async function errorBodyOf(
  resp: Response,
  pageOrigin: string,
  /** Called once a body was read and parsed: tells "read, no error" from "never read" (both null). */
  onRead?: () => void,
): Promise<ErrorBodyHit | null> {
  const req = resp.request();
  const type = req.resourceType();
  if (type !== "xhr" && type !== "fetch") return null;
  if (resp.status() < 200 || resp.status() >= 300) return null;
  if (req.method() !== "GET" && req.method() !== "POST") return null;
  let u: URL;
  try {
    u = new URL(resp.url());
  } catch {
    return null;
  }
  if (u.origin !== pageOrigin || !isInvokeLikePath(u.pathname)) return null;
  const headers = resp.headers();
  if (!/json/i.test(headers["content-type"] ?? "")) return null;
  const len = Number.parseInt(headers["content-length"] ?? "", 10);
  if (Number.isFinite(len) && len > MAX_BODY_BYTES) return null;
  const buf = await Promise.race([
    resp.body(),
    new Promise<null>((r) => setTimeout(() => r(null), 3_000)),
  ]).catch(() => null);
  // Truncated JSON does not parse: unread is "no evidence", never "no error".
  if (!buf || buf.byteLength > MAX_BODY_BYTES) return null;
  let json: unknown;
  try {
    json = JSON.parse(buf.toString("utf8"));
  } catch {
    return null;
  }
  onRead?.();
  const message = findErrorBody(json);
  return message ? { key: invokeKeyOf(resp.url(), req.postData()), message } : null;
}

/** Listener for flow steps that fire requests after `capturePage` has already flushed its collectors. */
export function watchErrorBodies(page: Page): {
  hits: () => Promise<ErrorBodyHit[]>;
  /** Bodies read so far, error or not. Await `hits()` first: reads settle there. */
  readCount: () => number;
  stop: () => void;
} {
  const pending: Promise<ErrorBodyHit | null>[] = [];
  let read = 0;
  const onResponse = (r: Response) => {
    let origin: string;
    try {
      origin = new URL(page.url()).origin;
    } catch {
      return;
    }
    pending.push(errorBodyOf(r, origin, () => read++).catch(() => null));
  };
  page.on("response", onResponse);
  return {
    hits: async () => (await Promise.all(pending)).filter((h): h is ErrorBodyHit => h !== null),
    readCount: () => read,
    stop: () => page.off("response", onResponse),
  };
}
