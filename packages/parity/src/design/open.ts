// How the hub and the MCP tools find "the design of this migration": the copy `parity design
// import` / the wizard put at `<.parity>/design/source.fig`, or (opt-in) the hosted file.
// Parsing a .fig builds a scene of hundreds of MB, so providers are cached per file+mtime.
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pngSize } from "./png.ts";
import { type DesignProvider, type DesignRender, openDesign } from "./provider.ts";

const designFile = (planDir: string) => join(planDir, "design", "source.fig");

/**
 * The hosted file id the migration was published as, if any: `migration.json` once discovery ran,
 * else the intake the launcher wrote (`intake.json`, `source.design.remote`), which is where it
 * lives before discovery copies it.
 */
export function remoteIdOf(planDir: string): string | undefined {
  for (const f of ["migration.json", "intake.json"]) {
    try {
      const id = JSON.parse(readFileSync(join(planDir, f), "utf8"))?.source?.design?.remote?.fileId;
      if (id) return id;
    } catch {
      /* absent or unreadable: try the next */
    }
  }
  return undefined;
}

const cache = new Map<string, { key: string; provider: Promise<DesignProvider> }>();

/**
 * `remote` (or PARITY_DESIGN_REMOTE=1) forces the hosted provider: file id from PARITY_FIGMA_FILE,
 * else the one recorded in migration.json. Otherwise the local copy; null when there is none.
 */
export async function designOf(planDir: string, remote = false): Promise<DesignProvider | null> {
  if (remote || process.env.PARITY_DESIGN_REMOTE === "1") {
    const fileId = process.env.PARITY_FIGMA_FILE ?? remoteIdOf(planDir);
    if (!fileId) throw new Error("remote design needs the hosted file id: PARITY_FIGMA_FILE or source.design.remote.fileId in migration.json or intake.json");
    return openDesign({ remote: { fileId } });
  }
  const file = designFile(planDir);
  return existsSync(file) ? openCached(file) : null;
}

/** A local .fig's provider, decoded once per file+mtime+size and shared by every caller in the process. */
export function openCached(file: string): Promise<DesignProvider> {
  const key = `${statSync(file).mtimeMs}:${statSync(file).size}`;
  const hit = cache.get(file);
  if (hit?.key === key) return hit.provider;
  const provider = openDesign({ local: file });
  provider.catch(() => cache.delete(file)); // never cache a failure
  cache.set(file, { key, provider });
  return provider;
}

/** Scale is user input: bounded so a query string cannot ask for a 40000px canvas. */
export const clampScale = (s: unknown): number => {
  const n = Number(s);
  return Number.isFinite(n) && n > 0 ? Math.min(4, Math.max(0.25, n)) : 1;
};

/** Node ids are `<n>:<n>` (instances: `I<n>:<n>;…`); anything else never reaches a file name. */
export const NODE_ID = /^[\w:;-]{1,64}$/;

/**
 * A node's PNG, cached under `<.parity>/design/renders/` and keyed by the source file's mtime, so a
 * re-import invalidates it. Remote designs are not cached on disk (the hosted server has its own).
 */
export async function renderCached(
  planDir: string,
  design: DesignProvider,
  node: string,
  opts: { scale?: number; layer?: string; maxSide?: number } = {},
): Promise<DesignRender> {
  if (!NODE_ID.test(node)) throw new Error("bad node id");
  // A full-page frame at 4x is a 5760x40000 canvas: bounded so the longest side stays under
  // `maxSide` (default 8000 px). The scale actually used is the one returned.
  // ponytail: bounds the node's box; a child overflowing an unclipped node can add a little.
  let scale = clampScale(opts.scale);
  const size = (await design.node(node, 0).catch(() => null))?.size as { x?: number; y?: number } | undefined;
  const side = Math.max(size?.x ?? 0, size?.y ?? 0);
  const maxSide = opts.maxSide ?? 8000;
  if (side * scale > maxSide) scale = Math.floor((maxSide / side) * 1000) / 1000;
  // Display renders show what Figma's export shows: overflowing children included.
  if (design.kind !== "local" || opts.layer) return design.render(node, { scale, layer: opts.layer, area: "drawn" });
  const stamp = Math.round(statSync(designFile(planDir)).mtimeMs);
  const name = `${node.replace(/[:;]/g, "_")}@${scale}-drawn-${stamp}.png`;
  const dir = join(planDir, "design", "renders");
  const path = join(dir, name);
  if (existsSync(path)) {
    const png = new Uint8Array(readFileSync(path));
    return { png, ...pngSize(png), scale };
  }
  const r = await design.render(node, { scale, area: "drawn" });
  mkdirSync(dir, { recursive: true });
  writeFileSync(path, r.png);
  return r;
}
