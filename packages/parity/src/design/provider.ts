// The ONE interface everything else (CLI, migration pipeline, hub, MCP) uses to read a
// design. `local` reads a .fig on disk through the fig/ core; `remote` talks to a hosted
// figma-file MCP. Callers never branch on which one they have.

type DesignFrame = {
  id: string;
  name?: string;
  type: string;
  /** Local only: the hosted `figma_get_pages` summary carries no sizes. */
  width?: number;
  height?: number;
};
export type DesignPage = { id: string; name?: string; frames: DesignFrame[] };

/** Node properties as the file stores them (render caches dropped), children nested. */
export type DesignNode = {
  id: string;
  type?: string;
  name?: string;
  children: DesignNode[];
  [prop: string]: unknown;
};

export type DesignHit = { id: string; type?: string; name?: string; text?: string };
export type DesignText = { id: string; name?: string; text: string };

export type DesignStyle = {
  id: string;
  name?: string;
  /** FILL | TEXT | EFFECT | GRID */
  styleType: string;
  /** Local: resolved summary (hex colours, font props). Remote: the raw node view. */
  value: unknown;
};
export type DesignVariable = {
  id: string;
  name?: string;
  /** COLOR | FLOAT | STRING | BOOLEAN */
  type?: string;
  set?: string;
  /** Local: one entry per mode, aliases resolved. Remote: the raw node view. */
  value: unknown;
};
export type DesignTokens = { styles: DesignStyle[]; variables: DesignVariable[] };

export type DesignRender = {
  png: Uint8Array;
  width: number;
  height: number;
  scale: number;
  /** What the picture lacks because the file does not carry it (images, glyphs). Local only. */
  missing?: string[];
};

export interface DesignProvider {
  kind: "local" | "remote";
  /** Local path or remote file id. */
  file: string;
  pages(): Promise<DesignPage[]>;
  node(id: string, depth?: number): Promise<DesignNode | null>;
  search(q: { query?: string; type?: string; under?: string }): Promise<DesignHit[]>;
  texts(id: string): Promise<DesignText[]>;
  tokens(): Promise<DesignTokens>;
  /** `layer` renders one named layer inside the node (icons inside instances have no id). */
  /** `area: "drawn"` includes children that overflow an unclipped node (Figma's export); default `box`. */
  render(id: string, opts?: { scale?: number; layer?: string; area?: "box" | "drawn" }): Promise<DesignRender>;
  /** Local only — the hosted server has no resolved-tree tool. */
  inspect?(id: string): Promise<string>;
}

/** Where the design lives: a `.fig` path, or a hosted file id (`remote`). */
export type DesignSource =
  | { local: string }
  | { remote: { fileId: string; url?: string; token?: string } };

export async function openDesign(source: DesignSource): Promise<DesignProvider> {
  if ("local" in source) {
    const { openLocal } = await import("./local.ts");
    return openLocal(source.local);
  }
  const { openRemote } = await import("./remote.ts");
  return openRemote(source.remote);
}
