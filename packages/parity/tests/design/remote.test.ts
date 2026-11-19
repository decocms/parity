import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDesign } from "../../src/design/provider.ts";
import {
  McpHttpClient,
  RemoteDesign,
  openRemote,
  parseRpcBody,
  publishFig,
  remoteConfig,
} from "../../src/design/remote.ts";
import { mockFetch } from "../helpers/mock-fetch.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";
import { figKiwi, g, solidPng, zip } from "./fixture.ts";

type Call = { method: string; id?: number; params?: any; headers: Record<string, string> };

/**
 * A scripted hosted server: initialize → (SSE or JSON), the initialized notification → 202,
 * every tools/call answered by `tools[name]`. `mockFetch` hands the route only the URL, so the
 * request bodies are read back from the vi.fn it installs.
 */
function server(tools: Record<string, (args: any) => object>, opts: { sse?: boolean } = {}) {
  let n = 0;
  const m = mockFetch(() => {
    const body = (globalThis.fetch as any).mock.calls[n++][1].body as string;
    const req = JSON.parse(body);
    if (req.method === "notifications/initialized") return { status: 202, body: "" };
    const result =
      req.method === "initialize"
        ? {
            protocolVersion: "2025-03-26",
            capabilities: {},
            serverInfo: { name: "x", version: "1" },
          }
        : (tools[req.params.name]?.(req.params.arguments) ?? {
            isError: true,
            content: [{ type: "text", text: "unknown tool" }],
          });
    const msg = JSON.stringify({ jsonrpc: "2.0", id: req.id, result });
    const headers: Record<string, string> =
      req.method === "initialize" ? { "mcp-session-id": "S1" } : {};
    return opts.sse
      ? {
          status: 200,
          headers: { ...headers, "content-type": "text/event-stream" },
          body: `: keep-alive\n\nevent: message\ndata: ${msg}\n\n`,
        }
      : { status: 200, headers: { ...headers, "content-type": "application/json" }, body: msg };
  });
  const calls = (): Call[] =>
    (globalThis.fetch as any).mock.calls.map(([, init]: [string, RequestInit]) => ({
      ...JSON.parse(init.body as string),
      headers: init.headers,
    }));
  return { ...m, calls };
}
const json = (v: unknown) => ({ content: [{ type: "text", text: JSON.stringify(v) }] });

let restore: (() => void) | undefined;
afterEach(() => restore?.());

const client = () => new McpHttpClient("https://mcp.test/api/mcp", "tok");

describe("remote provider", () => {
  it("initializes once, then tools/call with auth and session headers", async () => {
    const s = server({
      figma_get_pages: (a) =>
        json({
          pages: [
            {
              id: "0:1",
              type: "CANVAS",
              name: `P of ${a.file}`,
              frames: [{ id: "0:2", type: "FRAME", name: "F" }],
            },
          ],
        }),
    });
    restore = s.restore;
    const p = new RemoteDesign("abc", client());
    expect(await p.pages()).toEqual([
      {
        id: "0:1",
        type: "CANVAS",
        name: "P of abc",
        frames: [{ id: "0:2", type: "FRAME", name: "F" }],
      },
    ]);
    await p.pages();
    const calls = s.calls();
    expect(calls.map((c) => c.method)).toEqual([
      "initialize",
      "notifications/initialized",
      "tools/call",
      "tools/call",
    ]);
    expect(calls[0]?.headers.authorization).toBe("Bearer tok");
    expect(calls[2]?.headers["mcp-session-id"]).toBe("S1");
    expect(calls[2]?.params).toEqual({ name: "figma_get_pages", arguments: { file: "abc" } });
  });

  it("parses SSE responses too", async () => {
    const s = server(
      { figma_get_texts: () => json({ texts: [{ id: "1:2", name: "T", text: "hi" }] }) },
      { sse: true },
    );
    restore = s.restore;
    expect(await new RemoteDesign("f", client()).texts("1:1")).toEqual([
      { id: "1:2", name: "T", text: "hi" },
    ]);
  });

  it("maps node / search / texts / tokens onto the interface", async () => {
    const s = server({
      figma_get_node: (a) =>
        a.id === "9:9"
          ? { isError: true, content: [{ type: "text", text: "node 9:9 not found" }] }
          : json({ node: { id: a.id, type: "FRAME", children: [] } }),
      figma_search: (a) => json({ results: [{ id: "1:1", type: a.type, name: a.query }] }),
      figma_get_styles: () =>
        json({
          styles: [
            { id: "1:4", name: "Amarelo", styleType: "FILL", type: "ROUNDED_RECTANGLE" },
            { id: "3:3", name: "brand/color", type: "VARIABLE", variableResolvedType: "COLOR" },
          ],
        }),
    });
    restore = s.restore;
    const p = new RemoteDesign("f", client());
    expect(await p.node("1:1", 2)).toMatchObject({ id: "1:1" });
    expect(s.calls().find((c) => c.params?.name === "figma_get_node")?.params.arguments).toEqual({
      file: "f",
      id: "1:1",
      depth: 2,
    });
    expect(await p.node("9:9")).toBeNull();
    expect(await p.search({ query: "x", type: "TEXT" })).toEqual([
      { id: "1:1", type: "TEXT", name: "x" },
    ]);
    const t = await p.tokens();
    expect(t.styles.map((x) => [x.name, x.styleType])).toEqual([["Amarelo", "FILL"]]);
    expect(t.variables.map((x) => [x.name, x.type])).toEqual([["brand/color", "COLOR"]]);
  });

  it("render returns the PNG from the image content, with its real size", async () => {
    const png = solidPng(6, 4, () => [1, 2, 3, 255]);
    const s = server({
      figma_render_node: () => ({
        content: [
          { type: "text", text: "ok" },
          { type: "image", mimeType: "image/png", data: Buffer.from(png).toString("base64") },
        ],
      }),
    });
    restore = s.restore;
    const r = await new RemoteDesign("f", client()).render("1:1", { scale: 3, layer: "Icon" });
    expect(r).toMatchObject({ width: 6, height: 4, scale: 3 });
    expect(r.png).toEqual(png);
    expect(s.calls().at(-1)?.params.arguments).toEqual({
      file: "f",
      id: "1:1",
      scale: 3,
      layer: "Icon",
      area: "box", // the comparison default; display renders ask for "drawn"
    });
  });

  it("render without an image is an error, not an empty picture", async () => {
    const s = server({ figma_render_node: () => ({ content: [{ type: "text", text: "no" }] }) });
    restore = s.restore;
    await expect(new RemoteDesign("f", client()).render("1:1")).rejects.toThrow(/no image/);
  });

  it("surfaces HTTP and JSON-RPC errors", async () => {
    restore = mockFetch(() => ({ status: 401, body: "unauthorized" })).restore;
    await expect(new RemoteDesign("f", client()).pages()).rejects.toThrow(/401/);
    restore();
    restore = mockFetch(() => ({ error: "ENETUNREACH" })).restore;
    await expect(new RemoteDesign("f", client()).pages()).rejects.toThrow(/ENETUNREACH/);
  });

  it("openDesign picks the provider from the source", async () => {
    expect(
      (await openDesign({ remote: { fileId: "f", url: "https://x.test/mcp", token: "t" } })).kind,
    ).toBe("remote");
    expect(openRemote({ fileId: "f" }).file).toBe("f");
  });
});

describe("rpc body parsing", () => {
  it("picks the response with the request id out of an SSE stream", () => {
    const body = `data: {"jsonrpc":"2.0","method":"notifications/progress"}\n\ndata: {"jsonrpc":"2.0","id":7,"result":{"ok":1}}\n\n`;
    expect(parseRpcBody("text/event-stream", body, 7).result).toEqual({ ok: 1 });
    expect(() => parseRpcBody("text/event-stream", body, 8)).toThrow(/no JSON-RPC response/);
  });
  it("joins multi-line data fields", () => {
    expect(
      parseRpcBody("text/event-stream", 'data: {"id":1,\ndata: "result":2}\n\n', 1).result,
    ).toBe(2);
  });
});

describe("remote config", () => {
  let tmp = makeTmpDir();
  beforeEach(() => {
    tmp = makeTmpDir();
  });
  afterEach(() => tmp.cleanup());
  it("env beats the env file beats the default", () => {
    const file = join(tmp.path, ".parity-figma.env");
    writeFileSync(
      file,
      `# c\nPARITY_FIGMA_MCP_URL="https://file.test/mcp"\nexport PARITY_FIGMA_MCP_TOKEN=filetok\n`,
    );
    expect(remoteConfig({}, {}, file)).toEqual({ url: "https://file.test/mcp", token: "filetok" });
    expect(remoteConfig({}, { PARITY_FIGMA_MCP_TOKEN: "envtok" }, file).token).toBe("envtok");
    expect(remoteConfig({ url: "https://arg.test" }, {}, file).url).toBe("https://arg.test");
    expect(remoteConfig({}, {}, join(tmp.path, "missing")).url).toMatch(/^https:\/\/.+\/api\/mcp$/);
  });
});

describe("remote timeout and file id", () => {
  let tmp = makeTmpDir();
  beforeEach(() => {
    tmp = makeTmpDir();
  });
  afterEach(() => {
    tmp.cleanup();
    delete process.env.PARITY_FIGMA_TIMEOUT_MS;
  });

  it("a server that accepts and never answers fails after PARITY_FIGMA_TIMEOUT_MS, not never", async () => {
    const { createServer } = await import("node:http");
    const server = createServer(() => {
      /* never answers */
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    try {
      process.env.PARITY_FIGMA_TIMEOUT_MS = "200";
      const port = (server.address() as { port: number }).port;
      const t0 = Date.now();
      await expect(new McpHttpClient(`http://127.0.0.1:${port}/mcp`).call("figma_get_pages", {})).rejects.toThrow(
        /timed out after 200 ms/,
      );
      expect(Date.now() - t0).toBeLessThan(5000);
    } finally {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    }
  });

  it("the hosted file id comes from migration.json, else from the intake the launcher wrote", async () => {
    const { remoteIdOf } = await import("../../src/design/open.ts");
    expect(remoteIdOf(tmp.path)).toBeUndefined();
    writeFileSync(join(tmp.path, "intake.json"), JSON.stringify({ source: { design: { file: "x.fig", remote: { fileId: "from-intake" } } } }));
    expect(remoteIdOf(tmp.path)).toBe("from-intake");
    writeFileSync(join(tmp.path, "migration.json"), JSON.stringify({ source: { design: { remote: { fileId: "from-state" } } } }));
    expect(remoteIdOf(tmp.path)).toBe("from-state");
  });
});

describe("publishFig", () => {
  it("uploads canvas chunks, registers, then the images", async () => {
    const canvas = figKiwi([{ guid: g(0), type: "DOCUMENT" }]);
    const sha = "ab".repeat(20);
    const fig = zip({
      "canvas.fig": canvas,
      [`images/${sha}`]: solidPng(2, 2, () => [0, 0, 0, 255]),
    });
    const s = server({
      figma_upload_chunk: () => json({ ok: true }),
      figma_register: () => json({ ok: true }),
      figma_upload_images: () => json({ ok: true }),
    });
    restore = s.restore;
    const r = await publishFig(client(), new Blob([fig as BlobPart]), "design.fig");
    expect(r.fileId).toMatch(/^[0-9a-f]{16}$/);
    expect(r).toMatchObject({ images: 1, skippedImages: [] });
    const tools = s.calls().filter((c) => c.method === "tools/call");
    expect(tools.map((c) => c.params.name)).toEqual([
      "figma_upload_chunk",
      "figma_register",
      "figma_upload_images",
    ]);
    expect(tools[1]?.params.arguments).toEqual({ id: r.fileId, name: "design.fig", parts: 1 });
    expect(tools[2]?.params.arguments.images[0].sha1).toBe(sha);
    expect(Buffer.from(tools[0]!.params.arguments.data, "base64")).toEqual(Buffer.from(canvas));
  });
});
