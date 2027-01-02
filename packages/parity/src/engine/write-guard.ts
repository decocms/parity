import type { Browser, CDPSession } from "playwright";
import { ANALYTICS_SINK_URL, collectorAnswer } from "./datalayer.ts";
import { type GuardedRequest, REQUEST_ADAPTERS } from "./platforms/index.ts";

/**
 * `--block-writes` (#1242): what a page sends on load (a newsletter sign-up, a cart write, a beacon)
 * never reaches the store. This file decides what a request is, and stops the ones that write.
 *
 * Telling a write from a read is the hard part. A method is not enough: many stores read their catalog
 * by POST (GraphQL, a search, deco's loader invokes), and stopping those changes the page measured.
 * What is read, in order:
 *   1. a platform adapter (`REQUEST_ADAPTERS`), which knows its own API both ways;
 *   2. GET / HEAD / OPTIONS read (a CORS preflight sends nothing; the request after it is judged);
 *   3. a beacon (`sendBeacon`, `<a ping>`) and a form's own submission write;
 *   4. a GraphQL body with its text: queries read, a mutation writes;
 *   5. PUT / PATCH / DELETE write, and so does a POST of a form, a file or plain text.
 * Anything else is `unknown`: a POST with a JSON body nobody has described. It is STOPPED, because the
 * option promises that nothing writes, and named in the report, because it may have been a read; a
 * comparison that stopped one never reads as identical (`unknownStops`).
 */

export type RequestKind = "read" | "write" | "unknown";

export interface RequestVerdict {
  kind: RequestKind;
  why: string;
}

/** What the browser reports beside the request: `Ping` is a beacon, `Document` a navigation. */
export interface ClassifiedRequest extends GuardedRequest {
  contentType?: string;
  resourceType?: string;
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** The operations of a GraphQL body with its text, or null when the body is not one. */
function graphqlOperations(body: string | null): string[] | null {
  if (!body) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  const list = Array.isArray(parsed) ? parsed : [parsed];
  const texts = list.map((o) => (o as { query?: unknown } | null)?.query);
  if (texts.length === 0 || !texts.every((t): t is string => typeof t === "string")) return null;
  return texts;
}

/** `query`, `mutation`, `subscription` or the anonymous `{` form (a query), with comments skipped. */
const opKeyword = (text: string): string =>
  /^(?:\s|#[^\n]*\n?|,)*(\{|[a-z]+)/i.exec(text)?.[1]?.toLowerCase() ?? "";

export function classifyRequest(r: ClassifiedRequest): RequestVerdict {
  const method = r.method.toUpperCase();
  for (const a of REQUEST_ADAPTERS) {
    const v = a.kind({ method, url: r.url, body: r.body });
    if (v) return v;
  }
  if (SAFE_METHODS.has(method)) return { kind: "read", why: method };
  if (r.resourceType === "Ping") return { kind: "write", why: "a beacon" };
  if (r.resourceType === "Document") return { kind: "write", why: "a form submission" };
  const ops = graphqlOperations(r.body);
  if (ops) {
    const kinds = ops.map(opKeyword);
    if (kinds.every((k) => k === "query" || k === "{"))
      return { kind: "read", why: "a GraphQL query" };
    if (kinds.some((k) => k === "mutation")) return { kind: "write", why: "a GraphQL mutation" };
  }
  if (method !== "POST") return { kind: "write", why: method };
  const type = (r.contentType ?? "").toLowerCase();
  if (/x-www-form-urlencoded|multipart\/form-data|text\/plain/.test(type))
    return { kind: "write", why: `a POST of ${type.split(";")[0]}` };
  return { kind: "unknown", why: "a POST whose body does not say what it does" };
}

/** One request stopped, by host and path: never its query string or body, which can carry a person's data. */
export interface StoppedRequest {
  method: string;
  host: string;
  path: string;
  kind: "write" | "unknown";
  why: string;
  /** How many times it was stopped. */
  count: number;
}

export interface WriteGuard {
  stopped(): StoppedRequest[];
}

const guards = new WeakMap<Browser, WriteGuard>();

/** The guard on this browser, when it was launched with `--block-writes`. */
export function writeGuardOf(browser: Browser | null | undefined): WriteGuard | undefined {
  return browser ? guards.get(browser) : undefined;
}

/** Stops that may have been reads: a comparison that had one is not read as identical. */
export function unknownStops(stopped: readonly StoppedRequest[] | undefined): StoppedRequest[] {
  return (stopped ?? []).filter((s) => s.kind === "unknown");
}

const headerOf = (headers: Record<string, string>, name: string): string | undefined =>
  Object.entries(headers).find(([k]) => k.toLowerCase() === name)?.[1];

/**
 * Pause every request of every target of `browser` and let only the reads go.
 *
 * ONE browser-level CDP `Fetch` session, not `context.route()` and not the per-page session the
 * analytics sink uses. Measured on a local page (Chromium, Playwright 1.59): `context.route` and the
 * page session both let through a `sendBeacon` / `keepalive` sent on `pagehide` when the page is closed
 * or navigated away, which is where a store sends its "session ended" write; the browser session stops
 * those too, along with a service worker's own requests, a dedicated worker's, and a popup's first
 * request. And unlike `context.route` it leaves the HTTP cache on. Both sides of a comparison run in the
 * browser this guards, so both get the same guard.
 *
 * Its cost: every request makes a round trip to this process before it leaves, which is why the
 * vitals are not measured with the option on. Not covered: WebSocket and WebRTC traffic (no request to
 * pause) and requests the browser never exposes a body for (judged by their URL and type alone).
 */
export async function guardWrites(browser: Browser): Promise<WriteGuard> {
  const known = guards.get(browser);
  if (known) return known;
  const stops = new Map<string, StoppedRequest>();
  const cdp: CDPSession = await browser.newBrowserCDPSession();
  cdp.on("Fetch.requestPaused", (e) => {
    const req = e.request as {
      url: string;
      method: string;
      headers: Record<string, string>;
      postData?: string;
      postDataEntries?: { bytes?: string }[];
    };
    const body =
      req.postData ??
      (req.postDataEntries?.length
        ? req.postDataEntries.map((p) => Buffer.from(p.bytes ?? "", "base64").toString()).join("")
        : null);
    // A collector is answered exactly as the analytics sink answers it (204), not failed: the network
    // capture and `analytics-beacon-parity` read that answer, and must read the same with the option on.
    if (ANALYTICS_SINK_URL.test(req.url)) {
      cdp
        .send("Fetch.fulfillRequest", { requestId: e.requestId, ...collectorAnswer(req.headers) })
        .catch(() => undefined);
      return;
    }
    const v = classifyRequest({
      method: req.method,
      url: req.url,
      body,
      contentType: headerOf(req.headers, "content-type"),
      resourceType: e.resourceType,
    });
    if (v.kind === "read") {
      cdp.send("Fetch.continueRequest", { requestId: e.requestId }).catch(() => undefined);
      return;
    }
    const u = URL.canParse(req.url) ? new URL(req.url) : null;
    const host = u?.host ?? "";
    const path = u?.pathname ?? req.url.split(/[?#]/)[0] ?? "";
    const key = `${req.method} ${host}${path}`;
    const hit = stops.get(key);
    if (hit) hit.count++;
    else stops.set(key, { method: req.method, host, path, kind: v.kind, why: v.why, count: 1 });
    cdp
      .send("Fetch.failRequest", { requestId: e.requestId, errorReason: "BlockedByClient" })
      .catch(() => undefined);
  });
  await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] });
  const guard: WriteGuard = {
    stopped: () =>
      [...stops.values()].sort((a, b) => b.count - a.count || a.path.localeCompare(b.path)),
  };
  guards.set(browser, guard);
  return guard;
}

/** Several browsers' stops as one list (a run's pre-flight browser and its main one). */
export function mergeStops(...lists: (readonly StoppedRequest[] | undefined)[]): StoppedRequest[] {
  const by = new Map<string, StoppedRequest>();
  for (const s of lists.flatMap((l) => l ?? [])) {
    const key = `${s.method} ${s.host}${s.path}`;
    const hit = by.get(key);
    if (hit) hit.count += s.count;
    else by.set(key, { ...s });
  }
  return [...by.values()].sort((a, b) => b.count - a.count || a.path.localeCompare(b.path));
}
