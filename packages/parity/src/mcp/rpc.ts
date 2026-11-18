/**
 * JSON-RPC 2.0 / MCP dispatch, with no transport attached.
 *
 * The repo already declined the MCP SDK once, on the client side, because
 * talking to a Studio endpoint is one POST (`src/board/studio.ts` says so). A
 * server is more protocol than that — a handshake, a tool list, a call
 * envelope — but it is still four methods over newline-delimited JSON, and a
 * dependency that carries a transport abstraction and a session manager would
 * be paying for a framework to answer four messages.
 *
 * Split from the transport so the whole protocol surface is testable without
 * spawning a process and pumping stdin.
 */

export const MCP_PROTOCOL_VERSION = "2024-11-05";

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  /** Absent on a notification, which takes no response. */
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

/** Standard JSON-RPC codes, plus MCP's use of -32602 for a bad tool call. */
export const RpcError = {
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
} as const;

export interface ToolResult {
  /** MCP content blocks: text (JSON or a table), plus images for the DESIGN_RENDER tool. */
  content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>;
  isError?: boolean;
}

export interface ToolDef {
  name: string;
  description: string;
  /** JSON Schema for the arguments object. */
  inputSchema: Record<string, unknown>;
  /** True when calling this mutates the plan. Gated by the server's write flag. */
  writes?: boolean;
  /** Listed verbatim in tools/list — MCP Apps links a tool to its `ui://` view here. */
  _meta?: Record<string, unknown>;
  handler: (args: Record<string, unknown>) => Promise<ToolResult> | ToolResult;
}

export const ok = (text: string): ToolResult => ({ content: [{ type: "text", text }] });
export const fail = (text: string): ToolResult => ({
  content: [{ type: "text", text }],
  isError: true,
});
export const image = (png: Uint8Array, text: string): ToolResult => ({
  content: [
    { type: "image", data: Buffer.from(png).toString("base64"), mimeType: "image/png" },
    { type: "text", text },
  ],
});
/** JSON payload, pretty-printed: an agent reads it, a human also reads it. */
export const json = (value: unknown): ToolResult => ok(JSON.stringify(value, null, 2));

/** A readable resource. The hub uses it for the MCP App view (`ui://parity/hub`). */
interface ResourceDef {
  uri: string;
  name: string;
  description?: string;
  mimeType: string;
  text: () => string;
  _meta?: Record<string, unknown>;
}

export interface ServerInfo {
  name: string;
  version: string;
}

export interface DispatchOptions {
  tools: ToolDef[];
  serverInfo: ServerInfo;
  /**
   * When false, tools marked `writes` are listed but refuse to run.
   *
   * Listed rather than hidden on purpose: a client that cannot see the tool
   * concludes the server does not support the operation, whereas one that gets
   * a refusal naming the flag learns what to ask the human for.
   */
  allowWrites: boolean;
  /** Absent on stdio, which keeps answering with MCP_PROTOCOL_VERSION unchanged. */
  resources?: ResourceDef[];
  /**
   * Versions this server will echo back when the client asks for one of them
   * (Streamable HTTP clients send the header on every request and 400 on a
   * mismatch). Anything else falls back to MCP_PROTOCOL_VERSION.
   */
  protocolVersions?: string[];
}

/**
 * Handle one request. Returns null for a notification (no `id`), which the
 * spec says must not be answered — answering one makes strict clients drop the
 * connection.
 */
export async function dispatch(
  req: JsonRpcRequest,
  opts: DispatchOptions,
): Promise<JsonRpcResponse | null> {
  const isNotification = req.id === undefined;
  const id = req.id ?? null;
  const reply = (result: unknown): JsonRpcResponse | null =>
    isNotification ? null : { jsonrpc: "2.0", id, result };
  const error = (code: number, message: string): JsonRpcResponse | null =>
    isNotification ? null : { jsonrpc: "2.0", id, error: { code, message } };

  switch (req.method) {
    case "initialize": {
      const asked = req.params?.protocolVersion;
      const version =
        typeof asked === "string" && opts.protocolVersions?.includes(asked)
          ? asked
          : MCP_PROTOCOL_VERSION;
      return reply({
        protocolVersion: version,
        capabilities: opts.resources ? { tools: {}, resources: {} } : { tools: {} },
        serverInfo: opts.serverInfo,
      });
    }

    // Notifications the handshake sends. Acknowledged by returning null, not by
    // an empty result.
    case "notifications/initialized":
    case "initialized":
      return null;

    case "ping":
      return reply({});

    case "tools/list":
      return reply({
        tools: opts.tools.map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
          ...(t._meta ? { _meta: t._meta } : {}),
        })),
      });

    case "resources/list":
      if (!opts.resources) return error(RpcError.methodNotFound, `method not found: ${req.method}`);
      return reply({
        resources: opts.resources.map((r) => ({
          uri: r.uri,
          name: r.name,
          description: r.description,
          mimeType: r.mimeType,
        })),
      });

    case "resources/read": {
      if (!opts.resources) return error(RpcError.methodNotFound, `method not found: ${req.method}`);
      const uri = typeof req.params?.uri === "string" ? req.params.uri : null;
      const res = opts.resources.find((r) => r.uri === uri);
      if (!res) return error(RpcError.invalidParams, `unknown resource: ${uri}`);
      return reply({
        contents: [
          {
            uri: res.uri,
            mimeType: res.mimeType,
            text: res.text(),
            ...(res._meta ? { _meta: res._meta } : {}),
          },
        ],
      });
    }

    case "tools/call": {
      const name = typeof req.params?.name === "string" ? req.params.name : null;
      if (!name) return error(RpcError.invalidParams, "tools/call requires params.name");
      const tool = opts.tools.find((t) => t.name === name);
      if (!tool) return error(RpcError.invalidParams, `unknown tool: ${name}`);
      if (tool.writes && !opts.allowWrites) {
        return reply(
          fail(
            `${name} mutates the migration plan and this server is read-only. Restart it with --allow-writes.`,
          ),
        );
      }
      const args =
        typeof req.params?.arguments === "object" && req.params.arguments !== null
          ? (req.params.arguments as Record<string, unknown>)
          : {};
      try {
        return reply(await tool.handler(args));
      } catch (err) {
        // A thrown handler is reported as a tool error, not a protocol error:
        // the call was well-formed and the client should see the reason rather
        // than a dead connection.
        return reply(fail(`${name} failed: ${(err as Error).message}`));
      }
    }

    default:
      return error(RpcError.methodNotFound, `method not found: ${req.method}`);
  }
}

/**
 * Parse one line of input into a request, or return the error response to send.
 * Blank lines are ignored (`null` for both), since stdio framing produces them.
 */
export function parseLine(line: string): { req: JsonRpcRequest } | { res: JsonRpcResponse } | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return {
      res: {
        jsonrpc: "2.0",
        id: null,
        error: { code: RpcError.parse, message: "invalid JSON" },
      },
    };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return {
      res: {
        jsonrpc: "2.0",
        id: null,
        error: { code: RpcError.invalidRequest, message: "expected a JSON-RPC object" },
      },
    };
  }
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.method !== "string") {
    return {
      res: {
        jsonrpc: "2.0",
        id: (obj.id as string | number | null) ?? null,
        error: { code: RpcError.invalidRequest, message: "missing method" },
      },
    };
  }
  return { req: obj as unknown as JsonRpcRequest };
}
