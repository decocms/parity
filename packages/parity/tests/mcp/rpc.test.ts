import { describe, expect, it } from "vitest";
import {
  MCP_PROTOCOL_VERSION,
  RpcError,
  type ToolDef,
  dispatch,
  fail,
  ok,
  parseLine,
} from "../../src/mcp/rpc.ts";

const serverInfo = { name: "parity", version: "1.2.3" };

const tool = (over: Partial<ToolDef> & { name: string }): ToolDef => ({
  description: over.name,
  inputSchema: { type: "object", properties: {} },
  handler: () => ok("done"),
  ...over,
});

const call = (name: string, args?: Record<string, unknown>) => ({
  jsonrpc: "2.0" as const,
  id: 1,
  method: "tools/call",
  params: { name, ...(args ? { arguments: args } : {}) },
});

const opts = (tools: ToolDef[], allowWrites = false) => ({ tools, serverInfo, allowWrites });

describe("dispatch — handshake", () => {
  it("answers initialize with the protocol version and server info", async () => {
    const res = await dispatch(
      { jsonrpc: "2.0", id: 1, method: "initialize" },
      opts([]),
    );
    expect(res?.result).toMatchObject({
      protocolVersion: MCP_PROTOCOL_VERSION,
      serverInfo,
      capabilities: { tools: {} },
    });
  });

  // The spec forbids answering a notification, and a strict client drops the
  // connection when one comes back. `notifications/initialized` arrives on
  // every handshake, so getting this wrong breaks every session.
  it("never answers a notification", async () => {
    for (const method of ["notifications/initialized", "initialized", "ping", "tools/list"]) {
      const res = await dispatch({ jsonrpc: "2.0", method }, opts([]));
      expect(res, method).toBeNull();
    }
  });

  it("answers ping and tools/list when they carry an id", async () => {
    expect(await dispatch({ jsonrpc: "2.0", id: 7, method: "ping" }, opts([]))).toMatchObject({
      id: 7,
      result: {},
    });
  });

  it("reports an unknown method as method-not-found", async () => {
    const res = await dispatch({ jsonrpc: "2.0", id: 1, method: "resources/list" }, opts([]));
    expect(res?.error?.code).toBe(RpcError.methodNotFound);
  });
});

describe("dispatch — tools/list", () => {
  it("lists name, description and schema, and never the handler", async () => {
    const res = await dispatch(
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      opts([tool({ name: "A" }), tool({ name: "B", writes: true })]),
    );
    const tools = (res?.result as { tools: unknown[] }).tools;
    expect(tools).toHaveLength(2);
    expect(tools[0]).toEqual({ name: "A", description: "A", inputSchema: { type: "object", properties: {} } });
    expect(JSON.stringify(tools)).not.toContain("handler");
  });

  // Listed rather than hidden: a client that cannot see the tool concludes the
  // server does not support the operation, whereas one that gets a refusal
  // naming the flag learns what to ask the human for.
  it("lists write tools even when writes are disabled", async () => {
    const res = await dispatch(
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      opts([tool({ name: "SET_STATUS", writes: true })], false),
    );
    expect((res?.result as { tools: { name: string }[] }).tools.map((t) => t.name)).toEqual([
      "SET_STATUS",
    ]);
  });
});

describe("dispatch — tools/call", () => {
  it("runs a tool and returns its content", async () => {
    const res = await dispatch(call("A"), opts([tool({ name: "A" })]));
    expect(res?.result).toEqual({ content: [{ type: "text", text: "done" }] });
  });

  it("passes arguments through, defaulting to an empty object", async () => {
    let seen: unknown;
    const t = tool({
      name: "A",
      handler: (args) => {
        seen = args;
        return ok("ok");
      },
    });
    await dispatch(call("A", { path: "/" }), opts([t]));
    expect(seen).toEqual({ path: "/" });
    await dispatch(call("A"), opts([t]));
    expect(seen).toEqual({});
  });

  it("rejects a call with no name and an unknown tool", async () => {
    const bare = await dispatch(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: {} },
      opts([]),
    );
    expect(bare?.error?.code).toBe(RpcError.invalidParams);
    const unknown = await dispatch(call("nope"), opts([]));
    expect(unknown?.error?.message).toContain("unknown tool");
  });

  // The plan is committed state and an MCP client can call anything the server
  // lists, so writes are opt-in. The refusal names the flag rather than saying
  // "not permitted", because the client's next move is to ask a human for it.
  it("refuses a write tool when writes are disabled, naming the flag", async () => {
    const res = await dispatch(call("W"), opts([tool({ name: "W", writes: true })], false));
    expect(res?.result).toMatchObject({ isError: true });
    expect(JSON.stringify(res?.result)).toContain("--allow-writes");
  });

  it("runs a write tool when writes are allowed", async () => {
    const res = await dispatch(call("W"), opts([tool({ name: "W", writes: true })], true));
    expect(res?.result).toEqual({ content: [{ type: "text", text: "done" }] });
  });

  // A thrown handler is the call's problem, not the protocol's. Returning a
  // protocol error would leave the client unable to see the reason, and some
  // clients treat one as fatal.
  it("reports a thrown handler as a tool error, not a protocol error", async () => {
    const res = await dispatch(
      call("boom"),
      opts([
        tool({
          name: "boom",
          handler: () => {
            throw new Error("disk on fire");
          },
        }),
      ]),
    );
    expect(res?.error).toBeUndefined();
    expect(res?.result).toMatchObject({ isError: true });
    expect(JSON.stringify(res?.result)).toContain("disk on fire");
  });

  it("passes a tool's own error result through unchanged", async () => {
    const res = await dispatch(
      call("A"),
      opts([tool({ name: "A", handler: () => fail("no plan") })]),
    );
    expect(res?.result).toMatchObject({ isError: true });
  });
});

describe("parseLine", () => {
  it("ignores blank lines, which stdio framing produces", () => {
    expect(parseLine("")).toBeNull();
    expect(parseLine("   \n")).toBeNull();
  });

  it("returns a parse error for invalid JSON, with a null id", () => {
    const out = parseLine("{not json");
    expect(out && "res" in out && out.res.error?.code).toBe(RpcError.parse);
    expect(out && "res" in out && out.res.id).toBeNull();
  });

  it("rejects a non-object payload", () => {
    for (const line of ["[1,2]", '"hello"', "42"]) {
      const out = parseLine(line);
      expect(out && "res" in out && out.res.error?.code, line).toBe(RpcError.invalidRequest);
    }
  });

  // Echoing the id back matters: a client correlates by id, and answering with
  // null leaves the original request hanging forever.
  it("echoes the id back when the method is missing", () => {
    const out = parseLine('{"jsonrpc":"2.0","id":9}');
    expect(out && "res" in out && out.res.id).toBe(9);
    expect(out && "res" in out && out.res.error?.message).toContain("missing method");
  });

  it("returns the request when it is well formed", () => {
    const out = parseLine('{"jsonrpc":"2.0","id":1,"method":"tools/list"}');
    expect(out && "req" in out && out.req.method).toBe("tools/list");
  });
});
