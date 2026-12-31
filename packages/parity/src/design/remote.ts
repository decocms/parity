// DesignProvider over a hosted figma-file MCP. Deliberately not the MCP SDK: parity's own
// MCP is hand-rolled (src/mcp/rpc.ts) and this needs three calls — initialize, the
// initialized notification, tools/call — over Streamable HTTP, where the server may answer
// either with plain JSON or with an SSE stream carrying the JSON-RPC response.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { extractCanvas, listZipEntries, readZipEntry } from "./fig/zip.ts";
import { pngSize } from "./png.ts";
import type {
  DesignHit,
  DesignNode,
  DesignPage,
  DesignProvider,
  DesignRender,
  DesignText,
  DesignTokens,
} from "./provider.ts";

const DEFAULT_REMOTE_URL = "https://sites-figma-file.deco.site/api/mcp";

export type RemoteConfig = { fileId: string; url?: string; token?: string };

/** env > `~/.parity-figma.env` (KEY=VALUE lines) > default URL. */
export function remoteConfig(
  c: Partial<RemoteConfig> = {},
  env: NodeJS.ProcessEnv = process.env,
  envFile = join(homedir(), ".parity-figma.env"),
): { url: string; token?: string } {
  const file: Record<string, string> = {};
  if (existsSync(envFile))
    for (const line of readFileSync(envFile, "utf8").split("\n")) {
      const m = line.match(/^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
      if (m) file[m[1]!] = m[2]!.replace(/^(['"])(.*)\1$/, "$2");
    }
  return {
    url: c.url ?? env.PARITY_FIGMA_MCP_URL ?? file.PARITY_FIGMA_MCP_URL ?? DEFAULT_REMOTE_URL,
    token: c.token ?? env.PARITY_FIGMA_MCP_TOKEN ?? file.PARITY_FIGMA_MCP_TOKEN,
  };
}

type RpcResponse = {
  id?: number | string;
  result?: any;
  error?: { code: number; message: string };
};

/** Pick the JSON-RPC response out of a plain-JSON or SSE body. */
export function parseRpcBody(contentType: string, body: string, id: number): RpcResponse {
  if (!contentType.includes("text/event-stream")) return JSON.parse(body);
  // An SSE event is `data:` lines (joined by \n) ended by a blank line.
  for (const event of body.split(/\r?\n\r?\n/)) {
    const data = event
      .split(/\r?\n/)
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).replace(/^ /, ""))
      .join("\n");
    if (!data) continue;
    try {
      const msg = JSON.parse(data) as RpcResponse;
      if (msg.id === id) return msg;
    } catch {
      /* keep-alive or non-JSON event */
    }
  }
  throw new Error("no JSON-RPC response for the request in the SSE stream");
}

export class McpHttpClient {
  private nextId = 1;
  private session?: string;
  private ready?: Promise<void>;
  /** `o`: the hub's store source passes its own guarded fetch and a shorter timeout (store-source.ts). */
  constructor(
    private url: string,
    private token?: string,
    private o: { fetch?: typeof fetch; timeoutMs?: number } = {},
  ) {}

  private headers(): Record<string, string> {
    return {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
      ...(this.session ? { "mcp-session-id": this.session } : {}),
    };
  }

  private async post(body: object, expect: number | null): Promise<RpcResponse | null> {
    // A hosted server that accepts and never answers would hang a render, an audit or the hub's
    // design pane forever. The signal also bounds reading the body.
    const ms = this.o.timeoutMs ?? (Number(process.env.PARITY_FIGMA_TIMEOUT_MS) || 60_000);
    let text: string;
    let res: Response;
    try {
      res = await (this.o.fetch ?? fetch)(this.url, {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(ms),
      });
      const sid = res.headers.get("mcp-session-id");
      if (sid) this.session = sid;
      text = await res.text();
    } catch (e) {
      if ((e as Error).name === "TimeoutError")
        throw new Error(`MCP request timed out after ${ms} ms (PARITY_FIGMA_TIMEOUT_MS)`);
      throw e;
    }
    if (!res.ok) throw new Error(`MCP ${res.status}: ${text.slice(0, 200)}`);
    if (expect === null) return null;
    return parseRpcBody(res.headers.get("content-type") ?? "", text, expect);
  }

  private async rpc(method: string, params: object): Promise<any> {
    const id = this.nextId++;
    const msg = await this.post({ jsonrpc: "2.0", id, method, params }, id);
    if (msg?.error) throw new Error(`${method}: ${msg.error.message}`);
    return msg?.result;
  }

  private init(): Promise<void> {
    this.ready ??= (async () => {
      await this.rpc("initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "parity", version: "0" },
      });
      await this.post({ jsonrpc: "2.0", method: "notifications/initialized" }, null);
    })();
    return this.ready;
  }

  /** Raw `tools/call` result (`content` blocks); a tool-level error throws. */
  async call(name: string, args: object): Promise<{ content: any[]; structuredContent?: any }> {
    await this.init();
    const result = await this.rpc("tools/call", { name, arguments: args });
    const content: any[] = result?.content ?? [];
    if (result?.isError)
      throw new Error(content.find((c) => c.type === "text")?.text ?? `${name} failed`);
    return { content, structuredContent: result?.structuredContent };
  }

  /** JSON payload of a tool: structuredContent, else the first text block parsed. */
  async json(name: string, args: object): Promise<any> {
    const { content, structuredContent } = await this.call(name, args);
    if (structuredContent) return structuredContent;
    const text = content.find((c) => c.type === "text")?.text;
    if (text === undefined) throw new Error(`${name}: no JSON payload in the result`);
    return JSON.parse(text);
  }
}

export class RemoteDesign implements DesignProvider {
  readonly kind = "remote" as const;
  constructor(
    readonly file: string,
    private client: McpHttpClient,
  ) {}

  async pages(): Promise<DesignPage[]> {
    return (await this.client.json("figma_get_pages", { file: this.file })).pages;
  }

  async node(id: string, depth = 1): Promise<DesignNode | null> {
    try {
      return (await this.client.json("figma_get_node", { file: this.file, id, depth })).node;
    } catch (e) {
      if (/not found/i.test((e as Error).message)) return null;
      throw e;
    }
  }

  async search(q: { query?: string; type?: string; under?: string }): Promise<DesignHit[]> {
    return (
      await this.client.json("figma_search", {
        file: this.file,
        query: q.query ?? "",
        type: q.type,
        under: q.under,
      })
    ).results;
  }

  async texts(id: string): Promise<DesignText[]> {
    return (await this.client.json("figma_get_texts", { file: this.file, id })).texts;
  }

  async tokens(): Promise<DesignTokens> {
    const { styles } = await this.client.json("figma_get_styles", { file: this.file });
    const out: DesignTokens = { styles: [], variables: [] };
    for (const n of styles ?? []) {
      if (typeof n.type === "string" && n.type.startsWith("VARIABLE"))
        out.variables.push({ id: n.id, name: n.name, type: n.variableResolvedType, value: n });
      else out.styles.push({ id: n.id, name: n.name, styleType: n.styleType, value: n });
    }
    return out;
  }

  async render(id: string, opts: { scale?: number; layer?: string; area?: "box" | "drawn" } = {}): Promise<DesignRender> {
    const scale = opts.scale ?? 2;
    const { content } = await this.client.call("figma_render_node", {
      file: this.file,
      id,
      scale,
      layer: opts.layer,
      area: opts.area ?? "box",
    });
    const img = content.find((c) => c.type === "image");
    if (!img?.data) throw new Error("figma_render_node returned no image");
    const png = new Uint8Array(Buffer.from(img.data, "base64"));
    return { png, ...pngSize(png), scale };
  }
}

export function openRemote(c: RemoteConfig): RemoteDesign {
  const { url, token } = remoteConfig(c);
  return new RemoteDesign(c.fileId, new McpHttpClient(url, token));
}

const CHUNK_BYTES = 2 * 1024 * 1024; // the server rejects a decoded chunk/batch above this

/**
 * Uploads a .fig to the hosted server (the same protocol its import UI speaks): canvas.fig in
 * ≤2 MB base64 chunks, `figma_register`, then the image fills in ≤2 MB batches (renders need
 * them). The file id is the first 16 hex chars of the sha256 of canvas.fig, so re-publishing
 * the same file is idempotent. Images over the chunk limit are skipped and reported.
 */
export async function publishFig(
  client: McpHttpClient,
  blob: Blob,
  name: string,
): Promise<{ fileId: string; images: number; skippedImages: string[] }> {
  const { canvas } = await extractCanvas(blob);
  const fileId = createHash("sha256").update(canvas).digest("hex").slice(0, 16);
  const parts = Math.ceil(canvas.length / CHUNK_BYTES);
  for (let index = 0; index < parts; index++)
    await client.call("figma_upload_chunk", {
      id: fileId,
      index,
      data: Buffer.from(canvas.subarray(index * CHUNK_BYTES, (index + 1) * CHUNK_BYTES)).toString(
        "base64",
      ),
    });
  await client.call("figma_register", { id: fileId, name, parts });

  let batch: { sha1: string; data: string }[] = [];
  let bytes = 0;
  let images = 0;
  const skippedImages: string[] = [];
  const flush = async () => {
    if (!batch.length) return;
    await client.call("figma_upload_images", { id: fileId, images: batch });
    images += batch.length;
    batch = [];
    bytes = 0;
  };
  for (const entry of await listZipEntries(blob, "images/")) {
    const data = await readZipEntry(blob, entry);
    const sha1 = entry.slice("images/".length);
    if (!data || !/^[0-9a-f]{40}$/.test(sha1)) continue;
    if (data.length > CHUNK_BYTES) {
      skippedImages.push(sha1);
      continue;
    }
    if (bytes + data.length > CHUNK_BYTES || batch.length >= 200) await flush();
    batch.push({ sha1, data: Buffer.from(data).toString("base64") });
    bytes += data.length;
  }
  await flush();
  return { fileId, images, skippedImages };
}
