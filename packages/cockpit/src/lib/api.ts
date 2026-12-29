/**
 * Where the cockpit's data comes from. Two sources behind one seam:
 *
 *  - `http`: fetch the hub (the browser, `parity hub`'s web UI). Reads are GETs, tools are POSTs.
 *  - `mcp-bridge`: the cockpit rendered as an MCP App (`ui://parity/hub`) inside a host. The host's
 *    sandbox forbids fetching the hub from the iframe (no `connect-src`), so every call is a
 *    `tools/call` over the host's postMessage JSON-RPC bridge; each read route maps to the hub tool
 *    that returns the same body. SSE has no equivalent: the app polls instead.
 *
 * lib/hub.ts is the only caller; screens never know which source is live.
 */
import { AUTH_EVENT } from "./session.ts";

export interface ToolText {
  isError?: boolean;
  text: string;
}
export interface Source {
  kind: "http" | "mcp-bridge";
  /** A read route's JSON body; null when the route failed or does not exist. */
  json<T>(path: string): Promise<T | null>;
  /** A read route's text body (round files). */
  text(path: string): Promise<string | null>;
  call(name: string, args: Record<string, unknown>): Promise<ToolText>;
  /**
   * Live events after `since` (the last `seq` the caller holds; the stream replays anything past it,
   * so nothing between the backfill and the stream opening is lost). The bridge has no stream
   * (returns a no-op): the app polls `/api/events`.
   */
  subscribe(
    onEvent: (e: { ts: string; type: string; seq?: number; [k: string]: unknown }) => void,
    since?: number,
    onStatus?: (s: StreamStatus) => void,
  ): () => void;
}
/** `live`: the stream is open. `reconnecting`: it dropped and EventSource is retrying. `polling`: no stream (the bridge). */
export type StreamStatus = "live" | "reconnecting" | "polling";

/** A read the hub refused: someone may have lost the session, so the gate looks now. */
const seen = (r: Response): Response => {
  if (r.status === 401 || r.status === 403 || r.status === 503) globalThis.dispatchEvent?.(new Event(AUTH_EVENT));
  return r;
};

/** The app is served at `/` (one migration) or under `/m/<id>/` (several). */
export const httpBase = (): string => /^\/m\/[^/]+/.exec(location.pathname)?.[0] ?? "";

export const httpSource: Source = {
  kind: "http",
  async json(path) {
    try {
      const r = seen(await fetch(`${httpBase()}${path}`));
      return r.ok ? await r.json() : null;
    } catch {
      return null;
    }
  },
  async text(path) {
    try {
      const r = seen(await fetch(`${httpBase()}${path}`));
      return r.ok ? await r.text() : null;
    } catch {
      return null;
    }
  },
  async call(name, args) {
    try {
      const r = await fetch(`${httpBase()}/api/tool/${name}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(args),
      });
      if (!r.ok) return { isError: true, text: ((await seen(r).json().catch(() => null)) as { error?: string } | null)?.error ?? `HTTP ${r.status}` };
      const out = (await r.json()) as { isError?: boolean; content?: Array<{ text?: string }> };
      return { isError: out.isError, text: out.content?.[0]?.text ?? "" };
    } catch (err) {
      return { isError: true, text: (err as Error).message };
    }
  },
  subscribe(onEvent, since, onStatus) {
    if (typeof EventSource === "undefined") {
      onStatus?.("polling");
      return () => {};
    }
    // EventSource resends the last `id:` as Last-Event-ID on its own reconnects; `since` covers the first open.
    const es = new EventSource(`${httpBase()}/events${since ? `?since=${since}` : ""}`);
    es.onopen = () => onStatus?.("live");
    // EventSource retries by itself after an error; the pill says so until onopen fires again.
    es.onerror = () => onStatus?.("reconnecting");
    es.onmessage = (m) => {
      try {
        // The line on disk carries no seq (readers number lines); the stream sends it as the SSE id.
        const seq = Number(m.lastEventId);
        onEvent(Number.isInteger(seq) && seq > 0 ? { ...JSON.parse(m.data), seq } : JSON.parse(m.data));
      } catch {
        /* keep-alive */
      }
    };
    return () => es.close();
  },
};

/** The hub tool behind each read route the cockpit uses. Null = no tool (the route is not available in a host). */
export function routeToTool(path: string): { name: string; args: Record<string, unknown>; unwrap?: (v: unknown) => unknown } | null {
  const u = new URL(path, "http://x");
  switch (u.pathname) {
    case "/api/hub":
      return { name: "RUN_OVERVIEW", args: {} };
    case "/api/overview":
      return { name: "PLAN_OVERVIEW", args: {} };
    case "/api/components":
      return { name: "COMPONENTS", args: {} };
    case "/api/readiness":
      return { name: "READINESS", args: {} };
    case "/api/time":
      return { name: "TIME", args: u.searchParams.has("round") ? { round: Number(u.searchParams.get("round")) } : {} };
    case "/api/sessions":
      return { name: "SESSIONS", args: {} };
    case "/api/usage":
      return { name: "LLM_USAGE", args: {} };
    case "/api/milestones":
      return { name: "MILESTONES", args: {} };
    case "/api/capacity":
      return { name: "CAPACITY", args: {} };
    case "/api/context":
      return { name: "HUB_CONTEXT", args: {} };
    case "/api/card":
      return { name: "COMPONENT_CARD", args: { name: u.searchParams.get("name") ?? "" } };
    case "/api/events":
      // The backfill the board folds its state from: EVENTS_TAIL caps at 500, noise included.
      return { name: "EVENTS_TAIL", args: { limit: 500, all: true }, unwrap: (v) => (v as { events?: unknown[] }).events ?? [] };
    case "/api/migrations":
      // With several migrations RUN_OVERVIEW (no `migration`) answers with the list; with one, the overview.
      return { name: "RUN_OVERVIEW", args: {}, unwrap: (v) => ((v as { migrations?: unknown }).migrations ?? null) };
  }
  const round = /^\/api\/rounds\/(.+)$/.exec(u.pathname);
  return round ? { name: "ROUNDS", args: { name: decodeURIComponent(round[1] as string) } } : null;
}

/**
 * @param rpc one JSON-RPC request through the host (`createBridge().rpc`)
 * @param migration the chosen migration when the hub serves several; sent as `migration` on every call
 */
export function bridgeSource(rpc: (method: string, params: unknown) => Promise<unknown>, migration: () => string | null): Source {
  const call = async (name: string, args: Record<string, unknown>): Promise<ToolText> => {
    const m = migration();
    try {
      const r = (await rpc("tools/call", { name, arguments: m ? { ...args, migration: m } : args })) as {
        isError?: boolean;
        content?: Array<{ text?: string }>;
      };
      return { isError: r?.isError, text: r?.content?.[0]?.text ?? "" };
    } catch (e) {
      return { isError: true, text: (e as Error).message };
    }
  };
  const raw = async (path: string) => {
    const t = routeToTool(path);
    if (!t) return null;
    // The list is the one unscoped read: it must not carry the chosen migration.
    const r = path === "/api/migrations" ? await bridgeCallUnscoped(rpc, t.name, t.args) : await call(t.name, t.args);
    return r.isError ? null : { t, text: r.text };
  };
  return {
    kind: "mcp-bridge",
    async json<T>(path: string) {
      const r = await raw(path);
      if (!r) return null;
      try {
        const v = JSON.parse(r.text);
        return (r.t.unwrap ? r.t.unwrap(v) : v) as T;
      } catch {
        return null;
      }
    },
    async text(path) {
      return (await raw(path))?.text ?? null;
    },
    call,
    subscribe: (_onEvent, _since, onStatus) => {
      onStatus?.("polling");
      return () => {};
    },
  };
}

async function bridgeCallUnscoped(rpc: (m: string, p: unknown) => Promise<unknown>, name: string, args: Record<string, unknown>): Promise<ToolText> {
  try {
    const r = (await rpc("tools/call", { name, arguments: args })) as { isError?: boolean; content?: Array<{ text?: string }> };
    return { isError: r?.isError, text: r?.content?.[0]?.text ?? "" };
  } catch (e) {
    return { isError: true, text: (e as Error).message };
  }
}

/**
 * The host side of the MCP Apps handshake (SEP-1865): `ui/initialize`, then the `initialized`
 * notification — the host sends nothing to the view before it. Requests the host makes of the view
 * (`ping`, `ui/resource-teardown`) are answered with `{}`.
 */
export function createBridge(parent: Window, self: Window, onNotification: (method: string, params: unknown) => void = () => {}) {
  let next = 1;
  const pending = new Map<number, { ok: (v: unknown) => void; err: (e: Error) => void }>();
  self.addEventListener("message", (e: MessageEvent) => {
    if (e.source !== parent) return;
    const m = e.data as { jsonrpc?: string; id?: number; method?: string; params?: unknown; result?: unknown; error?: { message?: string } };
    if (m?.jsonrpc !== "2.0") return;
    if (m.method) {
      if (m.id !== undefined) parent.postMessage({ jsonrpc: "2.0", id: m.id, result: {} }, "*");
      else onNotification(m.method, m.params);
      return;
    }
    const p = m.id === undefined ? undefined : pending.get(m.id);
    if (!p) return;
    pending.delete(m.id as number);
    m.error ? p.err(new Error(m.error.message ?? "host error")) : p.ok(m.result);
  });
  const rpc = (method: string, params: unknown) =>
    new Promise<unknown>((ok, err) => {
      const id = next++;
      pending.set(id, { ok, err });
      parent.postMessage({ jsonrpc: "2.0", id, method, params }, "*");
    });
  const notify = (method: string, params: unknown = {}) => parent.postMessage({ jsonrpc: "2.0", method, params }, "*");
  async function init() {
    const r = await rpc("ui/initialize", {
      protocolVersion: "2026-01-26",
      clientInfo: { name: "parity-hub", version: "1" },
      appCapabilities: {},
    });
    notify("ui/notifications/initialized");
    return (r ?? {}) as { hostContext?: { theme?: "light" | "dark" } };
  }
  return { rpc, notify, init };
}

let current: Source = httpSource;
export const source = (): Source => current;
export const useSource = (s: Source) => {
  current = s;
};
