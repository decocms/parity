import { existsSync } from "node:fs";
import { join } from "node:path";
import { designChanges } from "../design/changes.ts";
import { openLocal } from "../design/local.ts";
import { designOf, renderCached } from "../design/open.ts";
import type { DesignProvider } from "../design/provider.ts";
import { type ToolDef, fail, image, json } from "./rpc.ts";
import type { ToolContext } from "./tools.ts";

const STR = { type: "string" } as const;
const str = (a: Record<string, unknown>, k: string) =>
  typeof a[k] === "string" && a[k] ? (a[k] as string) : undefined;

/**
 * The design tools: the migration's Figma file (`<dir>/design/source.fig`, or the hosted copy when
 * the server runs with `--design-remote`) through the same `DesignProvider` the CLI uses. Read only.
 * No design = a failure naming how to add one, never an empty list that reads as "nothing in it".
 */
export function designTools(ctx: ToolContext): ToolDef[] {
  const run = async (fn: (d: DesignProvider) => Promise<ReturnType<typeof json>>) => {
    try {
      const d = await designOf(ctx.planDir, ctx.designRemote);
      if (!d) return fail(`no design in ${ctx.planDir}/design — run \`parity design import <file.fig>\` or upload one in the hub wizard`);
      return await fn(d);
    } catch (e) {
      return fail((e as Error).message);
    }
  };
  const need = (a: Record<string, unknown>, k: string) => {
    const v = str(a, k);
    if (!v) throw new Error(`${k} is required`);
    return v;
  };
  return [
    {
      name: "DESIGN_PAGES",
      description: "The design file's pages and their top-level frames (id, name, size). Start here to find a frame id.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      handler: () => run(async (d) => json(await d.pages())),
    },
    {
      name: "DESIGN_NODE",
      description: "One design node's properties and children, as the file stores them. `depth` (default 1) limits how far children are expanded.",
      inputSchema: { type: "object", properties: { id: STR, depth: { type: "number" } }, required: ["id"], additionalProperties: false },
      handler: (a) =>
        run(async (d) => {
          const n = await d.node(need(a, "id"), typeof a.depth === "number" ? a.depth : 1);
          return n ? json(n) : fail(`no node ${a.id}`);
        }),
    },
    {
      name: "DESIGN_SEARCH",
      description: "Find design nodes by name or text (case-insensitive), optionally by `type` (FRAME, TEXT, SYMBOL, …) and under a node.",
      inputSchema: { type: "object", properties: { query: STR, type: STR, under: STR }, additionalProperties: false },
      handler: (a) => run(async (d) => json(await d.search({ query: str(a, "query"), type: str(a, "type"), under: str(a, "under") }))),
    },
    {
      name: "DESIGN_TEXTS",
      description: "Every text string under a node, in order: the initial content for the page built from that frame.",
      inputSchema: { type: "object", properties: { id: STR }, required: ["id"], additionalProperties: false },
      handler: (a) => run(async (d) => json(await d.texts(need(a, "id")))),
    },
    {
      name: "DESIGN_TOKENS",
      description: "The file's styles and variables with their resolved values (colours, type, effects).",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      handler: () => run(async (d) => json(await d.tokens())),
    },
    {
      name: "DESIGN_CHANGES",
      description:
        "What changed in the design since the version it replaced (a designer handed over a new file and it was re-imported): per frame, the nodes added, removed or changed, with which value moved (position, size, text, image, style). `compared: 0` means there is no earlier version to compare with, NOT that nothing changed. Call it when resuming work on a design, before trusting anything read from it earlier.",
      inputSchema: { type: "object", properties: { frames: { type: "array", items: STR } }, additionalProperties: false },
      handler: async (a) => {
        try {
          const dir = join(ctx.planDir, "design");
          const [cur, prev] = [join(dir, "source.fig"), join(dir, "source.prev.fig")];
          if (!existsSync(cur)) return fail(`no design in ${dir} — run \`parity design import <file.fig>\``);
          if (!existsSync(prev))
            return json({ compared: 0, changed: 0, frames: [], note: "no earlier version (design/source.prev.fig): nothing was compared" });
          const only = Array.isArray(a.frames) && a.frames.length ? new Set(a.frames.map(String)) : undefined;
          return json(designChanges(await openLocal(prev), await openLocal(cur), only));
        } catch (e) {
          return fail((e as Error).message);
        }
      },
    },
    {
      name: "DESIGN_RENDER",
      description: "A node rendered to PNG (image content), exactly as the design draws it. `scale` 0.25-4 (default 1); `layer` renders one named layer inside the node.",
      inputSchema: { type: "object", properties: { id: STR, scale: { type: "number" }, layer: STR }, required: ["id"], additionalProperties: false },
      handler: async (a) => {
        try {
          const d = await designOf(ctx.planDir, ctx.designRemote);
          if (!d) return fail(`no design in ${ctx.planDir}/design — run \`parity design import <file.fig>\``);
          const r = await renderCached(ctx.planDir, d, need(a, "id"), { scale: typeof a.scale === "number" ? a.scale : undefined, layer: str(a, "layer") });
          return image(r.png, `${a.id} · ${r.width}x${r.height}px at ${r.scale}x`);
        } catch (e) {
          return fail((e as Error).message);
        }
      },
    },
  ];
}
