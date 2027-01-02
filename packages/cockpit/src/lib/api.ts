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
import { AUTH_EVENT, hubFetch, signedIn } from "./session.ts";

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
   * (returns a no-op): the app polls `loadNewEvents` (lib/hub.ts).
   */
  subscribe(
    onEvent: (e: { ts: string; type: string; seq?: number; [k: string]: unknown }) => void,
    since?: number,
    onStatus?: (s: StreamStatus) => void,
  ): () => void;
}
/** `live`: the stream is open. `reconnecting`: it dropped and EventSource is retrying. `polling`: no stream (the bridge). */
export type StreamStatus = "live" | "reconnecting" | "polling";

/** The app is served at `/` (one migration) or under `/m/<id>/` (several). */
export const httpBase = (): string => /^\/m\/[^/]+/.exec(location.pathname)?.[0] ?? "";

export const httpSource: Source = {
  kind: "http",
  async json(path) {
    try {
      const r = await hubFetch(`${httpBase()}${path}`);
      return r.ok ? await r.json() : null;
    } catch {
      return null;
    }
  },
  async text(path) {
    try {
      const r = await hubFetch(`${httpBase()}${path}`);
      return r.ok ? await r.text() : null;
    } catch {
      return null;
    }
  },
  async call(name, args) {
    try {
      const r = await hubFetch(`${httpBase()}/api/tool/${name}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(args),
      });
      if (!r.ok) return { isError: true, text: ((await r.json().catch(() => null)) as { error?: string } | null)?.error ?? `HTTP ${r.status}` };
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
    es.onerror = () => {
      onStatus?.("reconnecting");
      // The hub cuts the stream when the session ends or moves to another organization: the gate looks before it reopens.
      if (signedIn()) globalThis.dispatchEvent?.(new Event(AUTH_EVENT));
    };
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
    case "/api/capabilities":
      return { name: "CAPABILITIES", args: {} };
    case "/api/time":
      return { name: "TIME", args: u.searchParams.has("round") ? { round: Number(u.searchParams.get("round")) } : {} };
    case "/api/cost":
      return { name: "COST", args: u.searchParams.has("by") ? { by: u.searchParams.get("by") } : {} };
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
      return { name: "NEW_SINCE", args: {}, unwrap: (v) => (v as { items?: unknown[] }).items ?? null };
    case "/api/sessions/chat":
      return { name: "SESSION_CHAT", args: { key: "", ...Object.fromEntries(u.searchParams) } };
    case "/api/approvals":
      return { name: "APPROVALS", args: {} };
    case "/api/coverage":
      return { name: "COVERAGE", args: {} };
    case "/api/inventory":
      return { name: "INVENTORY", args: {} };
    case "/api/scenarios":
      return { name: "SCENARIOS", args: {} };
    case "/api/qa/checklist":
      return { name: "QA_CHECKLIST", args: {} };
    case "/api/agents":
      return { name: "AGENTS_REPORT", args: {} };
    case "/api/routes":
      return { name: "ROUTES_SCOPE", args: {} };
    case "/api/migrations":
      // `?archived=1` is the browser home's (see BROWSER_ONLY); the tool lists what the hub shows by default.
      return u.searchParams.has("archived") ? null : { name: "MIGRATIONS_LIST", args: {} };
  }
  const round = /^\/api\/rounds\/(.+)$/.exec(u.pathname);
  return round ? { name: "ROUNDS", args: { name: decodeURIComponent(round[1] as string) } } : null;
}

const LEGACY = "only the pre-React page of `parity cockpit` reads it, on loopback";
const IMAGE = "a binary image: a view in a host has no network and gets JSON";
const SIDE = "side by side: it opens in the browser";
const SETTINGS = "hub settings and accounts: they are managed with the admin token, which no tool carries";
/**
 * Every other read route of the server, and why no tool answers it. With `routeToTool` this is the whole
 * list: tests/server/hub-reads.test.ts finds the routes in the server's source and fails on one that is in
 * neither. A key that ends in "/" covers what is under it.
 */
export const BROWSER_ONLY: Record<string, string> = {
  "/api/stream": "an open SSE stream: NEW_SINCE reads the same log by the same cursor",
  "/api/tools": "the tool-usage block of the dashboard: not drawn in a host yet, so no tool reads it (`parity tools --json` is the same JSON)",
  "/api/tools/all": "every migration the person may see, added up: a host is scoped to one migration",
  "/api/previews": SIDE,
  "/api/step-progress": "what a running setup step does now, for the web app's first screen: the MCP bundle has no room for its line",
  "/api/embeddable": SIDE,
  "/api/pane": SIDE,
  "/api/live": SIDE,
  "/api/design/pages": `${SIDE} (a model has DESIGN_PAGES)`,
  "/api/design/frame": IMAGE,
  "/api/scenarios/shot": IMAGE,
  "/api/heatmap": IMAGE,
  "/api/qa/checklist/evidence": IMAGE,
  "/api/plan/component/shot": IMAGE,
  "/api/recorded": "the recorded store's pages, for the web app's setup: the MCP bundle has no room for the gallery",
  "/api/recorded/page": "one recorded page's sections, for the web app's gallery: drawn beside its pictures, which a host cannot load",
  "/api/recorded/shot": IMAGE,
  "/api/recorded/section": IMAGE,
  "/api/plan/component": LEGACY,
  "/api/state": LEGACY,
  "/api/plan": LEGACY,
  "/api/board": LEGACY,
  "/api/page": LEGACY,
  "/api/runs": LEGACY,
  "/api/run": LEGACY,
  "/api/bench": LEGACY,
  "/api/bench/result": LEGACY,
  "/api/tasks": LEGACY,
  "/api/tasks/": LEGACY,
  "/api/settings": LEGACY,
  "/api/jobs/": LEGACY,
  "/api/migrations/archived": "archived migrations are listed and opened from the browser's home",
  "/api/hub-settings": SETTINGS,
  "/api/hub-chat": SETTINGS,
  "/api/hub-accounts": SETTINGS,
  "/api/org-accounts": "an organization's credentials: they are managed by its admin, signed in, on the settings page",
  "/api/store-source": "an organization's list of stores: its admin configures it on the settings page, and the new-migration form reads the rows",
  "/api/chat": "the general chat runs an agent on the hub's machine, with the admin token; a host has its own conversation",
  "/api/sessions/ask": "a question the general chat answers for a session: the same agent, the same admin token",
  "/api/intake/": "the new-migration wizard: launching takes the admin token",
  "/api/loop/run": "the run loop is started and paused in the browser, by an admin (signed in, or with the admin token)",
  "/api/measure-now": "a measurement asked by hand is an admin's, in the browser; its report is a page, not data",
  "/api/measure-now/": "the same: its stop and its report",
  "/api/drift-now": "the source's changes are asked for by an admin, in the browser, beside a measurement asked by hand",
  "/api/golden-again": "production is recorded again as an admin asks, in the browser, beside the source's changes",
  "/api/contract": "the run contract is read where it is confirmed: in the browser, by the owner (admin token or an owner's session)",
  "/api/ceiling": "it is read where an admin changes it: in the browser",
  "/api/workers": "the workers joined to this hub live in its process, not in the migration's files a host's tools read",
  "/api/worker/relay/": "a joined worker's model relay: its agent calls it with its task's token, no page reads it",
};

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

/** The parts of the host's answer to `ui/initialize` that the App uses. */
export interface HostContext {
  theme?: "light" | "dark";
  displayMode?: string;
  availableDisplayModes?: string[];
}
export interface HostCapabilities {
  /** Which kinds of content `ui/update-model-context` takes. */
  updateModelContext?: Record<string, unknown>;
}
export interface Host {
  context: HostContext;
  capabilities: HostCapabilities;
}
/** The mode the fullscreen button leads to; null = the host does not offer it, so there is no button. */
export function nextDisplayMode({ context }: Host): "inline" | "fullscreen" | null {
  const to = context.displayMode === "fullscreen" ? "inline" : "fullscreen";
  return context.availableDisplayModes?.includes(to) ? to : null;
}
/** The host takes text as context for its conversation. An empty declaration names no kind it refuses. */
export function takesContext({ capabilities }: Host): boolean {
  const c = capabilities.updateModelContext;
  return !!c && ("text" in c || Object.keys(c).length === 0);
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
      // The schema's name is `appInfo`: a host on the official SDK refuses the handshake without it.
      appInfo: { name: "parity-hub", version: "1" },
      clientInfo: { name: "parity-hub", version: "1" },
      appCapabilities: { availableDisplayModes: ["inline", "fullscreen"] },
    });
    notify("ui/notifications/initialized");
    return (r ?? {}) as { hostContext?: HostContext; hostCapabilities?: HostCapabilities };
  }
  return { rpc, notify, init };
}

let current: Source = httpSource;
export const source = (): Source => current;
export const useSource = (s: Source) => {
  current = s;
};
