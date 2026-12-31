import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@ui/components/button.tsx";
import { type LibComponent, type Preview, addTask, loadPaneOrigin, takeShot } from "../lib/hub.ts";
import { type ElLike, resolveComponent } from "../lib/resolve.ts";
import { type AnchoredNote, ComparePanes } from "./compare-panes.tsx";
import { DesignPane, useDesignPages } from "./design-pane.tsx";
import { canCompare, panesApart } from "../lib/session.ts";
import { S } from "../lib/strings.ts";
import { Empty } from "./hub-parts.tsx";

const join = (origin: string, path: string) => {
  try {
    return new URL(path, origin).href;
  } catch {
    return origin;
  }
};

export function SideBySide({ prodUrl, candUrl, previews, candId, onCand, onRescan, pages, page, onPage, focus, library, onTaskCreated, onOpenTasks, runStatus }: {
  /** The run's state, to say WHY there is no preview (a stopped run starts none). */
  runStatus?: string;
  /** Scroll both panes to this selector (from a card's "Open in side by side"). */
  focus?: string | null;
  prodUrl: string | null;
  candUrl: string | null;
  previews: Preview[];
  candId: string | null;
  onCand: (id: string) => void;
  onRescan: () => void;
  pages: string[];
  page: string;
  onPage: (p: string) => void;
  library: LibComponent[];
  /** A task landed: refresh the data. It must not change screen — see onNote. */
  onTaskCreated: () => void;
  onOpenTasks: () => void;
}) {
  // Per-submit status, counted rather than overwritten: with two notes in flight, the second
  // one's success must not wipe the first one's failure.
  const [inflight, setInflight] = useState(0);
  const [created, setCreated] = useState(0);
  const [failed, setFailed] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);
  // undefined: asking. null: no answer.
  const [paneOrigin, setPaneOrigin] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    if (panesApart() && canCompare()) void loadPaneOrigin().then(setPaneOrigin, () => setPaneOrigin(null));
  }, [nonce]);
  const design = useDesignPages();
  const hasDesign = (design?.length ?? 0) > 0;
  const libRef = useRef(library);
  libRef.current = library;
  const pageRef = useRef(page);
  pageRef.current = page;
  const resolve = useCallback((el: Element) => resolveComponent(el as unknown as ElLike, libRef.current, pageRef.current), []);
  const prodAt = useMemo(() => (prodUrl ? join(prodUrl, page) : ""), [prodUrl, page]);
  const candAt = useMemo(() => (candUrl ? join(candUrl, page) : ""), [candUrl, page]);

  const onTaskCreatedRef = useRef(onTaskCreated);
  onTaskCreatedRef.current = onTaskCreated;

  // The note card closes on submit; the screenshot is taken after, so the click
  // never waits on it. A failed shot still files the task — the agent re-captures.
  // That invites annotating the next element meanwhile, so a landed task only refreshes
  // and says so in the toolbar: switching to Tasks here would unmount an open card and
  // throw its draft away.
  const onNote = useCallback(
    async (n: AnchoredNote) => {
      // The page the element was clicked on, read before the first await: the picker stays
      // live during the seconds-long screenshot, and the selector belongs to this page.
      const page = pageRef.current;
      setInflight((k) => k + 1);
      const shot = await takeShot({
        prod: { url: prodAt, selector: n.side === "prod" ? n.selector : (n.counterpart ?? undefined) },
        cand: { url: candAt, selector: n.side === "cand" ? n.selector : (n.counterpart ?? undefined) },
        viewport: n.device,
      });
      const r = await addTask({
        text: n.text,
        component: n.resolved?.component,
        page,
        selector: n.selector,
        side: n.side,
        viewport: n.device,
        screenshot: "error" in shot ? undefined : shot.screenshot,
      });
      setInflight((k) => k - 1);
      if ("error" in r) return setFailed(r.error);
      setCreated((k) => k + 1);
      onTaskCreatedRef.current();
    },
    [prodAt, candAt],
  );

  // Only when there is neither a production site nor a design is there nothing to compare against.
  if (!prodUrl && !hasDesign) return <Empty>{S.side.noSources}</Empty>;
  if (!pages.length)
    return (
      <div className="mx-auto max-w-md p-8 text-center">
        <p className="text-sm font-medium">{S.side.noPages}</p>
        <p className="mt-1 text-sm text-muted-foreground">{S.side.noPagesTodo}</p>
      </div>
    );
  if (!candUrl)
    return (
      <div className="mx-auto max-w-md p-8 text-center">
        <p className="text-sm font-medium">{S.side.noPreview}</p>
        <p className="mt-1 text-sm text-muted-foreground">{S.side.why}{runStatus === "stopped" || runStatus === "paused" ? ` ${S.side.whyStopped}` : ""}</p>
        <p className="mt-2 text-sm">{S.side.todo}</p>
        <Button variant="outline" data-tap className="mt-4" onClick={onRescan}>{S.side.rescan}</Button>
      </div>
    );
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center gap-2 border-b border-border px-3 py-2">
        <label className="flex items-center gap-2 text-xs text-muted-foreground">
          Página
          <select value={page} onChange={(e) => onPage(e.target.value)} className="max-w-[60vw] rounded-md border border-input bg-background px-2 py-1 font-mono text-xs text-foreground">
            {pages.map((p) => <option key={p} value={p}>{p}</option>)}
          </select>
        </label>
        <label className="flex items-center gap-2 text-xs text-muted-foreground">
          Candidato
          <select value={candId ?? ""} onChange={(e) => onCand(e.target.value)} className="max-w-[40vw] rounded-md border border-input bg-background px-2 py-1 text-xs text-foreground">
            {previews.map((p) => <option key={p.id} value={p.id} disabled={!p.up}>{p.label}{p.up ? "" : " · parado"}</option>)}
          </select>
        </label>
        <button type="button" onClick={() => { onRescan(); setNonce((n) => n + 1); }} className="rounded-md border border-border px-2 py-1 text-xs hover:bg-accent" title="Recarrega os dois painéis">↻ Recarregar</button>
        <span className="ml-auto flex items-center gap-3 text-xs">
          {inflight > 0 && <span className="text-muted-foreground">Criando {inflight > 1 ? `${inflight} tasks` : "task"}…</span>}
          {failed && <button type="button" onClick={() => setFailed(null)} className="text-tone-bad" title="Fechar">Task não criada: {failed} ✕</button>}
          {created > 0 && <button type="button" onClick={onOpenTasks} className="text-tone-ok underline-offset-2 hover:underline">{created > 1 ? `${created} tasks criadas` : "Task criada"} · ver em Tasks →</button>}
          {!inflight && !failed && !created && !panesApart() && <span className="hidden text-muted-foreground sm:block">Toque em Annotate e clique em um elemento</span>}
        </span>
      </div>
      <div className="flex min-h-0 flex-1 flex-col md:flex-row">
        <div className="flex min-h-[55%] min-w-0 flex-1 flex-col md:min-h-0">
          {/* Keyed by URL on purpose: a new page must drop the open note card and the annotate mode of
              the old one. What the person chose (viewport, width, mode) is in the URL, so it survives. */}
          {!canCompare() ? (
            <div className="mx-auto max-w-md p-8 text-center" data-testid="side-off">
              <p className="text-sm font-medium">{S.side.signedIn}</p>
              <p className="mt-1 text-sm text-muted-foreground">{S.side.signedInWhy}</p>
              <p className="mt-4 flex justify-center gap-2">
                {prodAt && <Button variant="outline" asChild><a href={prodAt} target="_blank" rel="noreferrer">Produção</a></Button>}
                {candAt && <Button variant="outline" asChild><a href={candAt} target="_blank" rel="noreferrer">Candidato</a></Button>}
              </p>
            </div>
          ) : panesApart() && !paneOrigin ? (
            <p className="p-8 text-center text-sm text-muted-foreground">{paneOrigin === null ? S.side.paneFailed : S.loading}</p>
          ) : <ComparePanes paneOrigin={paneOrigin} key={`${prodAt}|${candAt}|${nonce}`} prodUrl={prodAt} candUrl={candAt} focusSelector={focus ?? null} onNote={onNote} resolve={resolve} />}
        </div>
        {/* The design is a third pane beside prod and candidate, or stands in for prod when there is none. */}
        {hasDesign && design && (
          <div className={`flex min-h-[40%] min-w-0 flex-col p-2 md:min-h-0 ${prodUrl ? "md:w-[34%]" : "md:w-1/2"}`}>
            <DesignPane pages={design} />
          </div>
        )}
      </div>
    </div>
  );
}
