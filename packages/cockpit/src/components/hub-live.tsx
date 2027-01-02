/**
 * "Ver e testar": a finished component alive on the new site, beside the current store's, at the width a person picks.
 * A picture answers "does it look right"; only the running site answers "does the menu open, does the field take
 * text". Served by the hub's live preview (src/hub/component-live.ts) through the panes' own origin, never the hub's:
 * the preview runs code an agent wrote, so it must not share a window with the hub's session (docs/hub.md).
 *
 * Web app only, handed to the card and to Componentes through `cardParts` (studio-card-detail.tsx): the MCP App has no
 * room for it and cannot frame another origin anyway.
 */
import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Button } from "@ui/components/button.tsx";
import { CardAdmin, HEAT_FILTER, HEAT_TINT } from "./hub-card-shots.tsx";
import { shotUrl, siteLink } from "../lib/hub.ts";
import { type Bench, L, type LiveRead, WIDTHS, hasBuilt, liveDoor, readLive } from "../lib/live-words.ts";
import { panesApart, readOnly } from "../lib/session.ts";

const POLL_MS = 3_000;
type Mode = "cand" | "side" | "over" | "heat";

/** The one action on a built component. Nothing for one with no code yet: there is nothing to try. */
export function LiveButton({ name, status, verdict, primary = false }: { name: string; status: string; verdict?: string | null; primary?: boolean }) {
  const [open, setOpen] = useState(false);
  if (!hasBuilt(status, verdict)) return null;
  return (
    <>
      <Button size="xs" variant={primary ? "brand" : "outline"} className="ml-2 font-sans first:ml-0" title={L.openHint} onClick={() => setOpen(true)} data-testid="live-open">
        {L.open}
      </Button>
      {open && <LiveView name={name} onClose={() => setOpen(false)} />}
    </>
  );
}

/** The site's page through the panes' origin, walked to the component when it is on a page. */
const paneSrc = (url: string, w: number, scrollTo: string | null) =>
  `${siteLink(url, w < 768)}${scrollTo ? `&scrollTo=${encodeURIComponent(scrollTo)}` : ""}`;

/** A frame of exactly `w` CSS pixels, scaled down to fit its box: the breakpoint is the width, not the box. */
function Frame({ src, w, label, sub, testid, style, quiet }: { src: string; w: number; label: string; sub: string; testid: string; style?: React.CSSProperties; quiet?: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  const [fit, setFit] = useState({ scale: 1, h: 800 });
  // A store takes seconds to draw: a white box with no word read as broken.
  const [loaded, setLoaded] = useState<string | null>(null);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      const s = Math.min(1, Math.max(0.1, (el.clientWidth - 2) / w));
      setFit({ scale: Math.round(s * 1000) / 1000, h: Math.floor((el.clientHeight - 2) / s) });
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [w]);
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col" style={style}>
      {/* Kept when quiet (the top one of "Sobrepor"), so both frames start at the same height. */}
      <p className={`truncate px-1 pb-1 text-xs ${quiet ? "invisible" : ""}`}><b>{label}</b> <span className="text-muted-foreground">· {sub}{loaded !== src && ` · ${L.loading}`}</span></p>
      <div ref={box} className="min-h-0 flex-1 overflow-hidden rounded-md border border-border bg-muted/40">
        <div className="mx-auto h-full overflow-hidden bg-white" style={{ width: w * fit.scale }}>
        <iframe
          src={src}
          onLoad={() => setLoaded(src)}
          title={label}
          data-testid={testid}
          // Its own origin (the panes'), so `allow-same-origin` is that origin's, never the hub's; no top navigation.
          sandbox="allow-scripts allow-same-origin allow-forms allow-popups"
          referrerPolicy="no-referrer"
          style={{ width: w, height: fit.h, transform: `scale(${fit.scale})`, transformOrigin: "top left", border: 0 }}
        />
        </div>
      </div>
    </div>
  );
}

function Seg<T extends string>({ value, set, options, aria }: { value: T; set: (v: T) => void; options: { id: T; label: string; title?: string; off?: boolean }[]; aria: string }) {
  return (
    <div role="group" aria-label={aria} className="inline-flex rounded-lg border border-border p-0.5 text-xs">
      {options.map((o) => (
        <button key={o.id} type="button" aria-pressed={value === o.id} disabled={o.off} title={o.title} onClick={() => set(o.id)} className={`rounded-md px-2 py-1 disabled:opacity-40 ${value === o.id ? "bg-foreground text-background" : "text-muted-foreground"}`}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function LiveView({ name, onClose }: { name: string; onClose: () => void }) {
  const admin = useContext(CardAdmin);
  const mayStart = !!admin && !readOnly();
  const narrow = typeof window !== "undefined" && window.innerWidth < 800;
  const [read, setRead] = useState<LiveRead | null>(null);
  const [refused, setRefused] = useState<{ error: string; code?: string } | null>(null);
  const [now, setNow] = useState(Date.now());
  const [w, setW] = useState<number>(narrow ? 390 : 1440);
  const [free, setFree] = useState(false);
  const [mode, setMode] = useState<Mode>(narrow ? "cand" : "side");
  const [opacity, setOpacity] = useState(50);
  const [prodFrom, setProdFrom] = useState<"live" | "rec">("live");
  const [alone, setAlone] = useState(true);
  const [nonce, setNonce] = useState(0);

  const poll = useCallback(async () => setRead(await readLive(name, true)), [name]);
  const start = useCallback(
    async (wait = false) => {
      setRefused(null);
      const r = await liveDoor("start", admin, { component: name, wait });
      if ("error" in r) setRefused(r);
      await poll();
    },
    [admin, name, poll],
  );
  // Opening it is the ask: an admin starts (or joins) it at once; anyone else sees one that someone started.
  useEffect(() => {
    if (mayStart) void start();
    else void poll();
  }, [mayStart, start, poll]);
  // Polling with `looking` is what keeps it up: closing the view lets it stop by itself some minutes later.
  useEffect(() => {
    const t = setInterval(() => void poll(), POLL_MS);
    return () => clearInterval(t);
  }, [poll]);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(t);
  }, []);
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    addEventListener("keydown", k);
    return () => removeEventListener("keydown", k);
  }, [onClose]);

  const live = read?.live;
  const c = read?.component;
  const page = c?.pages[0] ?? "/";
  const selector = c?.selector ?? null;
  // Someone else's preview of another commit is theirs: not shown as if it were this component's.
  const mine = live && refused?.code !== "busy";
  const bench: Bench | undefined = live?.bench;
  const useBench = bench?.mode === "bench" && alone;
  const candUrl = live?.state === "up" && live.url ? new URL(useBench && bench?.mode === "bench" ? bench.path : page, live.url).href : null;
  const prodAt = read?.prodUrl ? new URL(page, read.prodUrl).href : null;
  const shot = c?.prodShot.find((s) => s.viewport === (w < 768 ? "mobile" : "desktop")) ?? c?.prodShot.at(-1);
  const prod = prodFrom === "live" && prodAt ? "live" : shot ? "rec" : prodAt ? "live" : null;
  const apart = panesApart();

  const candSrc = candUrl ? `${paneSrc(candUrl, w, useBench ? null : selector)}&n=${nonce}` : null;
  const prodSrc = prod === "live" && prodAt ? `${paneSrc(prodAt, w, selector)}&n=${nonce}` : null;

  return createPortal(
    <div role="dialog" aria-modal="true" aria-label={L.title(name)} className="fixed inset-0 z-[70] flex flex-col bg-background" data-testid="live-view">
      <header className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2">
        <h2 className="min-w-0 truncate font-mono text-sm font-semibold">{L.title(name)}</h2>
        <Button size="sm" variant="outline" className="ml-auto" onClick={onClose}>{L.close}</Button>
      </header>

      <section className="space-y-1 border-b border-border px-3 py-2 text-sm" role="status" data-testid="live-state">
        {refused?.code === "busy" ? (
          <p>{L.busy(refused.error)}</p>
        ) : refused?.code === "no-branch" ? (
          <p>{L.noBranch}</p>
        ) : !live ? (
          <p>{mayStart ? L.state({ state: "starting", component: name, branch: "", sha: null, by: "", startedAt: new Date(now).toISOString(), phase: "checkout" }, now, read?.lastMs ?? null) : L.readOnly}</p>
        ) : (
          <p className={live.state === "failed" ? "text-tone-bad" : live.state === "up" ? "" : live.state === "stopped" ? "text-muted-foreground" : "text-tone-info"}>{L.state(live, now, read?.lastMs ?? null)}</p>
        )}
        {refused && refused.code !== "busy" && refused.code !== "no-branch" && <p className="text-tone-bad">{refused.error}</p>}
        {live?.borrowed && live.state === "up" && <p className="text-xs text-muted-foreground">{L.borrowed}</p>}
        {mayStart && mine && (
          <div className="flex flex-wrap gap-2 pt-1">
            {live?.state === "no-room" && <Button size="xs" variant="brand" onClick={() => void start(true)}>{L.waitRoom}</Button>}
            {live?.state === "waiting" && <Button size="xs" variant="outline" onClick={() => void liveDoor("stop", admin, {}).then(poll)}>{L.cancelWait}</Button>}
            {(live?.state === "stopped" || live?.state === "failed") && <Button size="xs" variant="brand" onClick={() => void start()}>{L.retry}</Button>}
          </div>
        )}
        {mine && (live?.detail || live?.branch) && (
          <details className="text-xs text-muted-foreground">
            <summary className="cursor-pointer">{L.technical}</summary>
            <p className="font-mono">{live.branch} · {live.sha ?? "—"}{live.why ? ` · ${live.why}` : ""}</p>
            {live.detail && <pre className="max-h-40 overflow-auto whitespace-pre-wrap font-mono">{live.detail}</pre>}
          </details>
        )}
      </section>

      {mine && live?.state === "starting" && <Steps phase={live.phase ?? "checkout"} />}
      {mine && live?.state === "up" && (
        <>
          <div className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2">
            <Seg
              aria={L.widths}
              value={free ? "free" : String(w)}
              set={(v) => {
                if (v === "free") return setFree(true);
                setFree(false);
                setW(Number(v));
              }}
              options={[...WIDTHS.map((x) => ({ id: String(x.w), label: x.label, title: x.hint })), { id: "free", label: L.free }]}
            />
            {free && (
              <input type="number" min={320} max={2560} value={w} aria-label={L.freeHint} onChange={(e) => setW(Math.min(2560, Math.max(320, Number(e.target.value) || 320)))} className="h-7 w-20 rounded-md border border-input bg-background px-2 text-xs" />
            )}
            <Seg
              aria={L.modesAria}
              value={mode}
              set={setMode}
              options={[
                { id: "cand", label: L.modes.cand },
                { id: "side", label: L.modes.side, off: !prod },
                { id: "over", label: L.modes.over, off: prod !== "live" },
                { id: "heat", label: L.modes.heat, off: prod !== "live" },
              ]}
            />
            {mode === "over" && (
              <label className="flex items-center gap-1 text-xs text-muted-foreground">
                {L.opacity}
                <input type="range" min={0} max={100} value={opacity} onChange={(e) => setOpacity(Number(e.target.value))} />
              </label>
            )}
            {bench?.mode === "bench" && <Seg aria={L.benchAlone} value={alone ? "a" : "p"} set={(v) => setAlone(v === "a")} options={[{ id: "a", label: L.benchAlone }, { id: "p", label: L.benchPage }]} />}
            {mode !== "cand" && prodAt && shot && (
              <Seg aria={L.prod} value={prodFrom} set={setProdFrom} options={[{ id: "live", label: L.prodLiveBtn }, { id: "rec", label: L.prodRecBtn }]} />
            )}
            <span className="ml-auto flex flex-wrap gap-2">
              <Button size="xs" variant="outline" onClick={() => setNonce((n) => n + 1)}>{L.reload}</Button>
              {candSrc && apart && (
                <Button size="xs" variant="outline" asChild>
                  <a href={candSrc} target="_blank" rel="noopener noreferrer">{L.newTab}</a>
                </Button>
              )}
              {mayStart && !live.borrowed && <Button size="xs" variant="outline" onClick={() => void liveDoor("stop", admin, {}).then(poll)}>{L.stop}</Button>}
            </span>
          </div>
          <p className="px-3 pt-2 text-xs text-muted-foreground">
            {L.mounted(useBench ? bench : bench?.mode === "bench" ? { mode: "page", why: "no-route" } : bench, page)}
            {!useBench && ` ${L.notOnPage}`}
          </p>
          {!apart ? (
            <p className="m-3 rounded-md border border-dashed border-border p-4 text-sm" data-testid="live-apart">{L.apart}</p>
          ) : (
            <div className={`flex min-h-0 flex-1 gap-3 p-3 ${mode === "side" ? (narrow ? "flex-col" : "flex-row") : ""}`}>
              {mode === "heat" && candSrc && prodSrc ? (
                // The browser subtracts one site from the other, so it works on two origins no script may read.
                <div className="relative flex min-h-0 min-w-0 flex-1" data-testid="live-heat">
                  <p className="absolute inset-x-0 top-0 z-10 truncate px-1 text-xs"><b>{L.heatLabel}</b> <span className="text-muted-foreground">· {L.heatSub}</span></p>
                  <div className="relative isolate flex min-h-0 min-w-0 flex-1">
                    <div className="relative isolate flex min-h-0 min-w-0 flex-1" style={{ filter: HEAT_FILTER }}>
                      <Frame src={prodSrc} w={w} label={L.prod} sub="" quiet testid="live-prod" />
                      <Frame src={candSrc} w={w} label={L.cand} sub="" quiet testid="live-cand" style={{ position: "absolute", inset: 0, mixBlendMode: "difference" }} />
                    </div>
                    <div className="pointer-events-none absolute inset-x-0 bottom-0 top-5" style={HEAT_TINT} />
                  </div>
                </div>
              ) : mode === "over" && candSrc && prodSrc ? (
                <div className="relative flex min-h-0 min-w-0 flex-1">
                  <Frame src={prodSrc} w={w} label={L.overLabel} sub={L.overSub(opacity)} testid="live-prod" />
                  <Frame src={candSrc} w={w} label={L.cand} sub="" quiet testid="live-cand" style={{ position: "absolute", inset: 0, opacity: opacity / 100 }} />
                </div>
              ) : (
                <>
                  {candSrc && <Frame src={candSrc} w={w} label={L.cand} sub={`${w} px · commit ${live.sha?.slice(0, 7) ?? "?"}`} testid="live-cand" />}
                  {mode === "side" && prod === "live" && prodSrc && <Frame src={prodSrc} w={w} label={L.prod} sub={L.prodLive} testid="live-prod" />}
                  {mode === "side" && prod === "rec" && shot && (
                    <figure className="flex min-h-0 min-w-0 flex-1 flex-col">
                      <figcaption className="truncate px-1 pb-1 text-xs"><b>{L.prod}</b> <span className="text-muted-foreground">· {L.prodRec}</span></figcaption>
                      <div className="min-h-0 flex-1 overflow-auto rounded-md border border-border bg-white">
                        <img src={shotUrl(shot.file)} alt={`${L.prod}: ${name}`} className="mx-auto max-w-full" />
                      </div>
                    </figure>
                  )}
                  {mode === "side" && !prod && <p className="flex-1 text-sm text-muted-foreground">{L.noProd}</p>}
                </>
              )}
            </div>
          )}
          {mayStart && <Say name={name} admin={admin} w={w} sha={live.sha} page={page} />}
        </>
      )}
    </div>,
    document.body,
  );
}

/** "Está certo" / "Tem um problema": a comment on the card, or a note that approves nothing. */
function Say({ name, admin, w, sha, page }: { name: string; admin: string; w: number; sha: string | null; page: string }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  async function send(verdict: "ok" | "problem") {
    setBusy(true);
    setError(null);
    const r = await liveDoor("say", admin, { component: name, verdict, text: verdict === "problem" ? text.trim() : undefined, width: w, sha, page });
    setBusy(false);
    if ("error" in r) return setError(L.failed(r.error));
    setSaid(verdict === "ok" ? L.sentOk : L.sentProblem(w, sha));
    setText("");
    setOpen(false);
  }
  return (
    <footer className="space-y-2 border-t border-border px-3 py-2" data-testid="live-say">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-medium">{L.ask}</span>
        <Button size="xs" variant="outline" disabled={busy} onClick={() => void send("ok")}>{L.ok}</Button>
        <Button size="xs" variant={open ? "secondary" : "outline"} disabled={busy} onClick={() => setOpen(!open)}>{L.problem}</Button>
        {said && <span className="text-xs text-tone-ok" role="status">{said}</span>}
        {error && <span className="text-xs text-tone-bad" role="alert">{error}</span>}
      </div>
      {open && (
        <div className="flex flex-col gap-2 sm:flex-row">
          <textarea autoFocus value={text} onChange={(e) => setText(e.target.value)} placeholder={L.problemPh} aria-label={L.problem} className="h-16 min-w-0 flex-1 resize-none rounded-lg border border-input bg-background p-2 text-sm" />
          <Button size="sm" variant="brand" disabled={busy || !text.trim()} onClick={() => void send("problem")}>{busy ? L.sending : L.send}</Button>
        </div>
      )}
    </footer>
  );
}

/** While it builds: the four steps, where it is, so a minute of waiting reads as progress and not as a hang. */
function Steps({ phase }: { phase: string }) {
  const at = L.steps.findIndex((x) => x.id === phase);
  return (
    <ol className="mx-auto mt-8 w-full max-w-md space-y-2 px-3 text-sm" data-testid="live-steps">
      {L.steps.map((x, i) => (
        <li key={x.id} className={`flex items-center gap-2 ${i > at ? "text-muted-foreground" : ""}`}>
          <span className={`flex size-5 shrink-0 items-center justify-center rounded-full text-xs ${i < at ? "bg-tone-ok/20 text-tone-ok" : i === at ? "bg-tone-info/20 text-tone-info" : "bg-muted"}`}>{i < at ? "✓" : i + 1}</span>
          <span className={i === at ? "font-medium" : ""}>{x.label}</span>
          {i === at && <span className="text-xs text-tone-info">{L.now}</span>}
        </li>
      ))}
      <li className="pt-2 text-xs text-muted-foreground">{L.stepsAfter}</li>
    </ol>
  );
}
