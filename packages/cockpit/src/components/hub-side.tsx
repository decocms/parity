import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Badge } from "@ui/components/badge.tsx";
import { Button } from "@ui/components/button.tsx";
import { foldActive, foldStatuses } from "../lib/fold.ts";
import { type HubEvent, type LibComponent, type OwnerTask, type Preview, addTask, shotUrl, takeShot } from "../lib/hub.ts";
import { type ElLike, resolveComponent } from "../lib/resolve.ts";
import { ComparePanes, type TaskPick } from "./compare-panes.tsx";
import { DesignPane, useDesignPages } from "./design-pane.tsx";
import { S } from "../lib/strings.ts";
import { Empty } from "./hub-parts.tsx";

const join = (origin: string, path: string) => {
  try {
    return new URL(path, origin).href;
  } catch {
    return origin;
  }
};

/** Everything the plan, the board and the inbox already say about one component: avoids filing it twice. */
function Existing({ name, library, events, tasks }: { name: string; library: LibComponent[]; events: HubEvent[]; tasks: OwnerTask[] }) {
  const status = foldStatuses(library.map((c) => ({ name: c.name, status: c.status ?? "pending" })), events).get(name)?.status;
  const agents = foldActive(events).get(name) ?? [];
  const mine = tasks.filter((t) => t.component === name);
  return (
    <div className="rounded-lg border border-border bg-muted/40 p-2 text-xs">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="font-mono">{name}</span>
        {status && <Badge variant="outline" className="text-xs">{status}</Badge>}
        {agents.map((a, i) => <Badge key={i} variant="warning" className="text-xs">{a} working</Badge>)}
      </div>
      {mine.length > 0 && (
        <ul className="mt-1.5 space-y-0.5">
          {mine.map((t) => (
            <li key={t.id} className="truncate"><span className="text-muted-foreground">{t.status}:</span> {t.text}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

interface Draft extends TaskPick {
  shot: { state: "taking" } | { state: "ok"; path: string } | { state: "failed"; error: string };
}

function TaskPanel({ draft, page, prodUrl, candUrl, library, events, tasks, onDone, onClose }: {
  draft: Draft;
  page: string;
  prodUrl: string | null;
  candUrl: string;
  library: LibComponent[];
  events: HubEvent[];
  tasks: OwnerTask[];
  onDone: () => void;
  onClose: () => void;
}) {
  const [text, setText] = useState("");
  const [component, setComponent] = useState(draft.resolved?.component ?? "");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  async function submit() {
    setBusy(true);
    setErr(null);
    const r = await addTask({
      text: text.trim(),
      component: component || undefined,
      page,
      selector: draft.selector,
      side: draft.side,
      viewport: draft.device,
      screenshot: draft.shot.state === "ok" ? draft.shot.path : undefined,
    });
    setBusy(false);
    if ("error" in r) return setErr(r.error);
    onDone();
  }
  return (
    <aside className="flex max-h-[48vh] w-full flex-col gap-2.5 overflow-auto border-border bg-card p-3 md:max-h-none md:w-96 md:border-l" aria-label="Create task">
      <div className="flex items-center gap-2">
        <h3 className="text-sm font-semibold">Create task</h3>
        <button type="button" onClick={onClose} className="ml-auto text-xs text-muted-foreground hover:text-foreground">close</button>
      </div>
      <div className="text-xs text-muted-foreground">
        clicked on <b>{draft.side}</b> · {draft.device} · <span className="font-mono">{page}</span>
        <div className="truncate font-mono" title={draft.selector}>{draft.selector}</div>
      </div>
      <label className="text-xs">
        Component{" "}
        {draft.resolved ? <span className="text-tone-ok">resolved by {draft.resolved.by}</span> : <span className="text-tone-warn">click was outside every component — pick one or leave none</span>}
        <select value={component} onChange={(e) => setComponent(e.target.value)} className="mt-1 w-full rounded-md border border-input bg-background px-2 py-1 font-mono text-xs">
          <option value="">(no component)</option>
          {library.filter((c) => !c.pages.length || c.pages.includes(page) || c.scope === "global").map((c) => <option key={c.name} value={c.name}>{c.name}</option>)}
        </select>
      </label>
      {component && <Existing name={component} library={library} events={events} tasks={tasks} />}
      <div className="text-xs">
        {draft.shot.state === "taking" && <span className="text-muted-foreground">Taking a screenshot of both sides…</span>}
        {draft.shot.state === "failed" && <span className="text-tone-warn">No screenshot ({draft.shot.error}) — the task still works without it.</span>}
        {draft.shot.state === "ok" && <img src={shotUrl(draft.shot.path)} alt="both sides" className="max-h-40 w-full rounded-md border border-border object-contain" />}
      </div>
      <textarea
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder="What should change here?"
        aria-label="Task text"
        className="h-24 w-full resize-none rounded-lg border border-input bg-background p-2 text-sm outline-none focus:ring-2 focus:ring-ring/20"
      />
      {err && <p className="text-xs text-tone-bad">{err}</p>}
      <Button variant="brand" size="sm" disabled={!text.trim() || busy || draft.shot.state === "taking"} onClick={submit}>
        {busy ? "Sending…" : "Create task"}
      </Button>
      <p className="text-xs text-muted-foreground">Goes to the run's inbox; the orchestrator decides when and reports back under Tasks. prod {prodUrl ? new URL(prodUrl).host : "none (design)"} · cand {new URL(candUrl).host}</p>
    </aside>
  );
}

export function SideBySide({ prodUrl, candUrl, previews, candId, onCand, onRescan, pages, page, onPage, focus, library, events, tasks, onTaskCreated, runStatus }: {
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
  events: HubEvent[];
  tasks: OwnerTask[];
  onTaskCreated: () => void;
}) {
  const [draft, setDraft] = useState<Draft | null>(null);
  const [nonce, setNonce] = useState(0);
  const design = useDesignPages();
  const hasDesign = (design?.length ?? 0) > 0;
  const seq = useRef(0);
  const libRef = useRef(library);
  libRef.current = library;
  const pageRef = useRef(page);
  pageRef.current = page;
  const resolve = useCallback((el: Element) => resolveComponent(el as unknown as ElLike, libRef.current, pageRef.current), []);
  const noop = useCallback(() => {}, []);
  const prodAt = useMemo(() => (prodUrl ? join(prodUrl, page) : ""), [prodUrl, page]);
  const candAt = useMemo(() => (candUrl ? join(candUrl, page) : ""), [candUrl, page]);

  // A page change invalidates a half-made task: it names a component of the other page.
  useEffect(() => setDraft(null), [page]);

  const onTaskPick = useCallback(
    (p: TaskPick) => {
      const mine = ++seq.current;
      setDraft({ ...p, shot: { state: "taking" } });
      void takeShot({
        prod: { url: prodAt, selector: p.side === "prod" ? p.selector : (p.counterpart ?? undefined) },
        cand: { url: candAt, selector: p.side === "cand" ? p.selector : (p.counterpart ?? undefined) },
        viewport: p.device,
      }).then((r) => {
        if (mine !== seq.current) return; // a later click replaced this draft
        setDraft((d) => (d ? { ...d, shot: "error" in r ? { state: "failed", error: r.error } : { state: "ok", path: r.screenshot } } : d));
      });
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
        <span className="ml-auto hidden text-xs text-muted-foreground sm:block">Toque em Anotar e clique em um elemento</span>
      </div>
      <div className="flex min-h-0 flex-1 flex-col md:flex-row">
        <div className="flex min-h-[55%] min-w-0 flex-1 flex-col md:min-h-0">
          <ComparePanes key={`${prodAt}|${candAt}|${nonce}`} prodUrl={prodAt} candUrl={candAt} focusSelector={focus ?? null} onNote={noop} resolve={resolve} onTaskPick={onTaskPick} />
        </div>
        {/* The design is a third pane beside prod and candidate, or stands in for prod when there is none. */}
        {hasDesign && design && (
          <div className={`flex min-h-[40%] min-w-0 flex-col p-2 md:min-h-0 ${prodUrl ? "md:w-[34%]" : "md:w-1/2"}`}>
            <DesignPane pages={design} />
          </div>
        )}
        {draft && (
          <TaskPanel
            key={seq.current}
            draft={draft}
            page={page}
            prodUrl={prodUrl}
            candUrl={candUrl}
            library={library}
            events={events}
            tasks={tasks}
            onClose={() => setDraft(null)}
            onDone={() => {
              setDraft(null);
              onTaskCreated();
            }}
          />
        )}
      </div>
    </div>
  );
}
