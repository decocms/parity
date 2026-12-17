import { useEffect, useState } from "react";
import { type DesignPageInfo, designFrameUrl, loadDesignPages } from "../lib/hub.ts";
import { text } from "../lib/url-state.ts";
import { useUrlState } from "../lib/use-url-state.ts";

/** One design node as the hub renders it. A failed load says so: a blank box reads as "empty design". */
export function DesignImage({ node, scale = 1, alt, className }: { node: string; scale?: number; alt: string; className?: string }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [node, scale]);
  const src = designFrameUrl(node, scale);
  if (!src) return <p className="p-3 text-xs text-muted-foreground">Design renders are drawn by the browser hub, not inside a host.</p>;
  if (failed) return <p className="p-3 text-xs text-tone-warn">Could not render this node from the design file.</p>;
  return <img src={src} alt={alt} onError={() => setFailed(true)} className={className} />;
}

/** The design's pages, once. Null while loading, [] when this migration has no design. */
export function useDesignPages(): DesignPageInfo[] | null {
  const [pages, setPages] = useState<DesignPageInfo[] | null>(null);
  useEffect(() => {
    let live = true;
    void loadDesignPages().then((r) => live && setPages(r?.pages ?? []));
    return () => {
      live = false;
    };
  }, []);
  return pages;
}

/** A frame picker over the design's top-level frames, and the picked frame drawn at 1x. */
export function DesignPane({ pages, initial }: { pages: DesignPageInfo[]; initial?: string | null }) {
  const frames = pages.flatMap((p) => p.frames);
  // The picked frame is in the URL with the rest of the side by side; one the design lost falls back.
  const [picked, setNode] = useUrlState("frame", text);
  const node = frames.some((f) => f.id === picked) ? picked : (initial ?? frames[0]?.id ?? "");
  const frame = frames.find((f) => f.id === node);
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-xl border border-border bg-card" aria-label="Design">
      <div className="flex items-center gap-2 border-b border-border px-3 py-2">
        <span className="text-xs font-medium">Design</span>
        <select value={node} onChange={(e) => setNode(e.target.value)} aria-label="Design frame" className="min-w-0 max-w-[60%] rounded-md border border-input bg-background px-2 py-1 text-xs">
          {pages.map((p) => (
            <optgroup key={p.id} label={p.name ?? p.id}>
              {p.frames.map((f) => <option key={f.id} value={f.id}>{f.name ?? f.id}{f.width ? ` · ${f.width}×${f.height}` : ""}</option>)}
            </optgroup>
          ))}
        </select>
        {frame?.width ? <span className="ml-auto font-mono text-xs text-muted-foreground">{frame.width}×{frame.height}</span> : null}
      </div>
      <div className="min-h-0 flex-1 overflow-auto bg-muted/30">
        {node ? <DesignImage node={node} alt={`Design frame ${frame?.name ?? node}`} className="mx-auto block max-w-none" /> : <p className="p-3 text-xs text-muted-foreground">The design has no frames.</p>}
      </div>
    </div>
  );
}
