import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@ui/components/button.tsx";
import { type HubEvent, type LibComponent, type Preview, addTask, loadPaneOrigin, takeShot } from "../lib/hub.ts";
import { NoPreview } from "./hub-empty.tsx";
import { type ElLike, resolveComponent } from "../lib/resolve.ts";
import { type AnchoredNote, ComparePanes } from "./compare-panes.tsx";
import { DesignPane, useDesignPages } from "./design-pane.tsx";
import { L, type LiveRead, liveDoor, readLive } from "../lib/live-words.ts";
import { notPorted } from "../lib/progress.ts";
import { canCompare, panesApart, readOnly } from "../lib/session.ts";
import { CardAdmin } from "./hub-card-shots.tsx";
import { S } from "../lib/strings.ts";
import { Empty } from "./hub-parts.tsx";

const join = (origin: string, path: string) => {
  try {
    return new URL(path, origin).href;
  } catch {
    return origin;
  }
};

const LIVE_POLL_MS = 3_000;
/**
 * The new site started for whoever looks, at the migration's branch: the same disposable server as "Ver e testar".
 * `url` is set while it is up and was asked for here. Polling is what keeps it up, so leaving the screen lets it stop.
 */
function useSiteLive(watch: boolean) {
  const admin = useContext(CardAdmin);
  const [asked, setAsked] = useState(false);
  const [read, setRead] = useState<LiveRead | null>(null);
  const [refused, setRefused] = useState<{ error: string; code?: string } | null>(null);
  const on = asked || watch;
  useEffect(() => {
    if (!on) return;
    const t = setInterval(() => void readLive("", true).then((r) => r && setRead(r)), LIVE_POLL_MS);
    return () => clearInterval(t);
  }, [on]);
  const start = async (wait = false) => {
    setAsked(true);
    setRefused(null);
    const r = await liveDoor("start", admin, { site: true, wait });
    if ("error" in r) setRefused(r);
    else setRead(await readLive("", true));
  };
  const live = asked ? read?.live : undefined;
  return { may: !!admin && !readOnly(), start, drop: () => setAsked(false), asked, live, refused, lastMs: read?.lastMs ?? null, url: live?.state === "up" && !refused ? (live.url ?? null) : null };
}

/** Why there is no whole site to look at, and the one door to get it. */
function SiteBar({ s, why }: { s: ReturnType<typeof useSiteLive>; why: string }) {
  const { live, refused } = s;
  const moving = live?.state === "starting" || live?.state === "waiting";
  const said = refused ? (refused.code === "busy" ? L.busy(refused.error) : refused.code === "no-branch" ? L.state({ state: "failed", why: "no-branch", component: "", branch: "", sha: null, by: "", startedAt: "" }, 0, null) : refused.error) : live ? L.state(live, Date.now(), s.lastMs) : why;
  return (
    <div className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2 text-sm" role="status" data-testid="site-live">
      <span className="min-w-0 flex-1">{said}</span>
      {s.may ? (
        !moving && <Button size="xs" variant="brand" title={L.site.hint} onClick={() => void s.start(live?.state === "no-room")}>{live?.state === "no-room" ? L.waitRoom : L.site.start}</Button>
      ) : <span className="text-xs text-muted-foreground">{L.readOnly}</span>}
    </div>
  );
}

export function SideBySide({ prodUrl, candUrl: pickedUrl, previews, candId, onCand, onRescan, pages, page, onPage, focus, library, onTaskCreated, onOpenTasks, runStatus, events }: {
  /** The run's state, to say WHY there is no preview (a stopped run starts none). */
  runStatus?: string;
  /** The log, for the step the run is on when there is no preview yet. */
  events?: HubEvent[] | null;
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
  const picked = previews.find((p) => p.id === candId);
  const site = useSiteLive(picked?.worktree === "preview-live");
  const candUrl = site.url ?? pickedUrl;
  const pick = (id: string) => {
    site.drop();
    onCand(id);
  };
  // `main` is the whole site too, and so is a deployed candidate somebody configured.
  const whole = !!site.url || !!picked?.site || picked?.id === "main" || picked?.id === "cand";
  const bar = whole ? null : <SiteBar s={site} why={pickedUrl ? L.site.other : L.site.down} />;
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
      // In V1 the hub makes the previews: the advice is when one comes, never a command to run by hand.
      <div>
        {bar}
        <NoPreview events={events ?? null} runStatus={runStatus ?? null} onRescan={onRescan} rescan={S.side.rescan} />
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
          <select value={site.url ? (previews.find((p) => p.url === site.url)?.id ?? "") : (candId ?? "")} onChange={(e) => pick(e.target.value)} className="max-w-[40vw] rounded-md border border-input bg-background px-2 py-1 text-xs text-foreground">
            {site.url && !previews.some((p) => p.url === site.url) && <option value="">{L.cand}</option>}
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
      {bar}
      {notPorted(page, library, events ?? []) && <p className="border-b border-border px-3 py-2 text-sm text-tone-warn" role="status" data-testid="not-ported">{S.pages.notStarted}</p>}
      <div className="flex min-h-0 flex-1 flex-col md:flex-row">
        <div className="flex min-h-[55%] min-w-0 flex-1 flex-col md:min-h-0">
          {/* Keyed by URL on purpose: a new page must drop the open note card and the annotate mode of
              the old one. What the person chose (viewport, width, mode) is in the URL, so it survives. */}
          {!canCompare() ? (
            <div className="mx-auto max-w-md p-8 text-center" data-testid="side-off">
              <p className="text-sm font-medium">{S.side.signedIn}</p>
              <p className="mt-1 text-sm text-muted-foreground">{S.side.signedInWhy}</p>
              <p className="mt-4 flex justify-center gap-2">
                {prodAt && <Button variant="outline" asChild><a href={prodAt} target="_blank" rel="noreferrer">Site atual</a></Button>}
                {candAt && <Button variant="outline" asChild><a href={candAt} target="_blank" rel="noreferrer">Site novo</a></Button>}
              </p>
            </div>
          ) : panesApart() && !paneOrigin ? (
            <p className="p-8 text-center text-sm text-muted-foreground">{paneOrigin === null ? S.side.paneFailed : S.loading}</p>
          ) : <ComparePanes paneOrigin={paneOrigin} key={`${prodAt}|${candAt}|${nonce}`} prodUrl={prodAt} candUrl={candAt} page={page} component={Boolean(focus)} focusSelector={focus ?? null} onNote={onNote} resolve={resolve} />}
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
