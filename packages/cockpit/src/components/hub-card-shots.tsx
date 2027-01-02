/**
 * A card's pictures and its history in words: what the hub photographed at the end of each agent's task, the current
 * site beside the new one, and every earlier attempt one click away. Web app only: the MCP App cannot load an image
 * (`canShots`) and has no room, so App.tsx hands these to the card through `cardParts` (studio-card-detail.tsx).
 */
import { type ReactNode, createContext, useContext, useMemo, useState } from "react";
import { Button } from "@ui/components/button.tsx";
import { agentName } from "./agent-avatar.tsx";
import { type Attempt, W, attemptsOf, historyLine, untestedOf, whyWords } from "../lib/card-words.ts";
import { type CardDetail, type SessionsView, ago, base, canShots, componentShotUrl, shotUrl } from "../lib/hub.ts";
import { hubFetch, readOnly } from "../lib/session.ts";
import { cardParts, verdictOf } from "./studio-card-detail.tsx";

type Shot = NonNullable<CardDetail["shots"]>[number];
type Vp = "mobile" | "desktop";

/** The admin token the web app holds ("" = none, "session" = signed in as an admin): "Fotografar agora" needs it. */
export const CardAdmin = createContext("");

const who = (a: string) => (a === "hub" ? W.byHand : agentName(a));

function Big({ src, alt, onClose }: { src: string; alt: string; onClose: () => void }) {
  return (
    <div role="dialog" aria-modal="true" aria-label={alt} className="fixed inset-0 z-[60] flex flex-col bg-black/85 p-3" onClick={onClose}>
      <div className="flex items-center gap-2 pb-2 text-sm text-white">
        <span className="min-w-0 truncate">{alt}</span>
        <button type="button" className="ml-auto rounded-md border border-white/40 px-3 py-1.5" onClick={onClose}>{W.close}</button>
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        <img src={src} alt={alt} className="mx-auto max-w-full" />
      </div>
    </div>
  );
}

/** One side: its picture (click to enlarge) under its name and where it came from, or one sentence of why not. */
function Side({ label, shot, capture, name, onBig }: { label: string; shot?: Shot; capture?: string; name: string; onBig: (src: string, alt: string) => void }) {
  const src = shot?.file ? shotUrl(shot.file) : shot?.from === "capture" ? capture : undefined;
  const from = shot?.target === "page" ? W.wholePage : shot?.from === "capture" ? W.fromCapture : shot?.from === "recording" ? W.fromRecording : null;
  const note = [shot?.open && W.open, from].filter(Boolean).join(", ") || null;
  const alt = `${label}: ${name}${note ? ` (${note})` : ""}`;
  return (
    <figure className="min-w-0">
      <figcaption className="mb-1 text-xs">
        <b>{label}</b>
        {note && <span className={shot?.target === "page" ? " text-tone-warn" : " text-muted-foreground"}> · {note}</span>}
      </figcaption>
      {src ? (
        <button type="button" className="block w-full rounded-md border border-border bg-muted/40" onClick={() => onBig(src, alt)} aria-label={W.enlarge(label)}>
          <img src={src} alt={alt} loading="lazy" className="max-h-64 w-full object-contain object-top" />
        </button>
      ) : (
        <p className="rounded-md border border-dashed border-border p-3 text-xs text-muted-foreground">{whyWords(shot?.why)}</p>
      )}
    </figure>
  );
}

/** Two pictures subtracted by the browser: black is equal. Grey first, so a colour change weighs like any other. */
export const HEAT_FILTER = "grayscale(1) brightness(3)";
export const HEAT_TINT = { background: "#ff3b30", mixBlendMode: "multiply" } as const;

function PairHeat({ prod, cand, name }: { prod: string; cand: string; name: string }) {
  const [n, setN] = useState<{ prod?: [number, number]; cand?: [number, number] }>({});
  // Each at its own size on one scale: stretched to the same width, two sizes would differ everywhere.
  const w = Math.max(n.prod?.[0] ?? 0, n.cand?.[0] ?? 0);
  const h = Math.max(n.prod?.[1] ?? 0, n.cand?.[1] ?? 0);
  const img = (side: "prod" | "cand", src: string) => (
    <img
      src={src}
      alt={side === "prod" ? `${W.heat}: ${name}` : ""}
      onLoad={(e) => {
        const { naturalWidth, naturalHeight } = e.currentTarget;
        setN((o) => ({ ...o, [side]: [naturalWidth, naturalHeight] }));
      }}
      className="absolute left-0 top-0 max-w-none"
      style={{ width: w ? `${(100 * (n[side]?.[0] ?? w)) / w}%` : "100%", ...(side === "cand" ? { mixBlendMode: "difference" } : {}) }}
    />
  );
  const size = (s?: [number, number]) => (s ? `${s[0]}×${s[1]}` : "?");
  return (
    <figure data-testid="pair-heat">
      <figcaption className="mb-1 text-xs text-muted-foreground">
        {W.heatNote}{n.prod && n.cand && size(n.prod) !== size(n.cand) && <span className="text-tone-warn"> {W.heatSizes(size(n.prod), size(n.cand))}</span>}
      </figcaption>
      <div className="relative isolate overflow-hidden rounded-md border border-border bg-black" style={{ aspectRatio: w && h ? `${w} / ${h}` : "4 / 1" }}>
        <div className="absolute inset-0 isolate" style={{ filter: HEAT_FILTER }}>{img("prod", prod)}{img("cand", cand)}</div>
        <div className="pointer-events-none absolute inset-0" style={HEAT_TINT} />
      </div>
    </figure>
  );
}

/** The pair of one attempt at one viewport, with when, who and which attempt. Shared by the card and the session. */
export function ShotPair({ a, vp, name, capture }: { a: Attempt; vp: Vp; name: string; capture?: string }) {
  const [big, setBig] = useState<{ src: string; alt: string } | null>(null);
  const at = (side: "prod" | "cand") => a.shots.find((s) => s.side === side && s.viewport === vp);
  const cand = at("cand");
  // A task with nothing to photograph (no commit, no preview) says it once, not once per side.
  const prod = at("prod");
  const prodSrc = prod?.file ? shotUrl(prod.file) : prod?.from === "capture" ? capture : undefined;
  // A whole page over one component would be red everywhere and say nothing.
  const heatOk = !!prodSrc && !!cand?.file && (prod?.target === "page") === (cand.target === "page") && !!prod?.open === !!cand.open;
  const [heat, setHeat] = useState(false);
  const none = !a.shots.some((s) => s.file) && cand?.why && cand.why !== "not-found";
  return (
    <div className="space-y-2" data-testid="shot-pair">
      <p className="text-xs text-muted-foreground">{W.taken(ago(a.ts), who(a.agent), a.attempt, a.sha)}</p>
      {none ? (
        <p className="rounded-md border border-dashed border-border p-3 text-xs">{whyWords(cand?.why)}</p>
      ) : (
        // A phone's pictures are narrow: side by side. A computer's are as wide as the page: one above the other.
        <div className={`grid gap-2 ${vp === "mobile" ? "grid-cols-2" : "grid-cols-1"}`}>
          <Side label={W.prod} shot={at("prod")} capture={capture} name={name} onBig={(src, alt) => setBig({ src, alt })} />
          <Side label={W.cand} shot={cand} name={name} onBig={(src, alt) => setBig({ src, alt })} />
        </div>
      )}
      {heatOk && <Button size="xs" variant={heat ? "secondary" : "outline"} aria-pressed={heat} onClick={() => setHeat(!heat)}>{W.heat}</Button>}
      {heatOk && heat && <PairHeat key={`${prodSrc}|${cand?.file}`} prod={prodSrc as string} cand={shotUrl(cand?.file as string)} name={name} />}
      {big && <Big {...big} onClose={() => setBig(null)} />}
    </div>
  );
}

function Viewports({ vp, set }: { vp: Vp; set: (v: Vp) => void }) {
  return (
    <div role="group" aria-label={W.viewport} className="inline-flex rounded-lg border border-border p-0.5 text-xs">
      {(["mobile", "desktop"] as const).map((v) => (
        <button key={v} type="button" aria-pressed={vp === v} onClick={() => set(v)} className={`rounded-md px-2.5 py-1 ${vp === v ? "bg-foreground text-background" : "text-muted-foreground"}`}>
          {v === "mobile" ? W.mobile : W.desktop}
        </button>
      ))}
    </div>
  );
}

async function askShot(component: string, admin: string): Promise<string | null> {
  try {
    const r = await hubFetch(`${base()}/api/component-shot`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(admin !== "session" ? { "x-parity-admin": admin } : {}) },
      body: JSON.stringify({ component }),
    });
    if (r.ok) return null;
    return ((await r.json().catch(() => ({}))) as { error?: string }).error ?? `HTTP ${r.status}`;
  } catch (e) {
    return (e as Error).message;
  }
}

/** The card's "O componente" section: the newest attempt's pair, the switch, the earlier ones, and the one door. */
export function CardShots({ c, onSide, onChanged }: { c: CardDetail; onSide: () => void; onChanged: () => void }) {
  const admin = useContext(CardAdmin);
  const attempts = useMemo(() => attemptsOf(c.shots ?? []), [c.shots]);
  const [vp, setVp] = useState<Vp>("desktop");
  const [pick, setPick] = useState<string | null>(null);
  const [asking, setAsking] = useState<{ busy: boolean; error?: string }>({ busy: false });
  const a = attempts.find((x) => x.id === pick) ?? attempts.at(-1);
  const capture = c.hasShot && canShots() ? componentShotUrl(c.name) : undefined;
  const working = c.activeAgents[0];
  const canAsk = !c.queue && !!admin && !readOnly() && !c.shooting && !working;
  async function shoot() {
    setAsking({ busy: true });
    const error = await askShot(c.name, admin);
    setAsking({ busy: false, error: error ?? undefined });
    if (!error) onChanged();
  }
  const empty = c.shooting ? W.shooting : working ? W.working(agentName(working.agent)) : c.queue ? W.noneYet : W.none;
  const v = verdictOf(c);
  const untested = untestedOf(c.timeline);
  return (
    <div className="space-y-3">
      {untested && <p role="status" title={untested} className="rounded-md border border-tone-warn/50 p-2 text-xs text-tone-warn">{W.untested}</p>}
      {v && <p className="text-xs">{W.verdictLine(W.verdict[v.label] ?? v.label, v.at ? ago(v.at) : null)}</p>}
      {a && (
        <div className="flex flex-wrap items-center gap-2">
          <Viewports vp={vp} set={setVp} />
          {attempts.length > 1 && <span className="text-xs text-muted-foreground">{W.attempts(attempts.length)}</span>}
        </div>
      )}
      {a ? (
        <>
          {c.shooting && <p className="text-xs text-tone-info" role="status">{W.shooting}</p>}
          <ShotPair a={a} vp={vp} name={c.name} capture={capture} />
        </>
      ) : (
        <div className="space-y-2">
          <p className="text-sm" role="status">{empty}</p>
          {capture && (
            <figure>
              <figcaption className="mb-1 text-xs text-muted-foreground">{W.captureAlone}</figcaption>
              <img src={capture} alt={`${W.prod}: ${c.name}`} className="max-h-48 w-full rounded-md border border-border object-contain object-top" />
            </figure>
          )}
        </div>
      )}
      {attempts.length > 1 && (
        <div className="flex flex-wrap gap-1.5" role="group" aria-label={W.attempts(attempts.length)}>
          {[...attempts].reverse().map((x) => (
            <button key={x.id} type="button" aria-pressed={x.id === a?.id} onClick={() => setPick(x.id)} className={`rounded-md border px-2 py-1 text-xs ${x.id === a?.id ? "border-foreground" : "border-border text-muted-foreground"}`}>
              {W.attempt(x.attempt, who(x.agent), ago(x.ts))}
            </button>
          ))}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {!c.queue && cardParts.Live && <cardParts.Live name={c.name} status={c.status} verdict={v?.label} primary />}
        {!c.queue && admin && !readOnly() && (
          <Button size="xs" variant="outline" disabled={!canAsk || asking.busy} title={W.shootNowHint} onClick={shoot}>{W.shootNow}</Button>
        )}
        <Button size="xs" variant="outline" onClick={onSide}>{W.sideBySide}</Button>
      </div>
      {asking.error && <p className="text-xs text-tone-bad" role="alert">{W.shootFailed(asking.error)}</p>}
    </div>
  );
}

/** The card's history in words, newest context kept with each comment; the raw lines under "Detalhes técnicos". */
export function historyRows(c: CardDetail): Array<{ ts: string; node: ReactNode }> {
  // Nothing happened yet is not "sem medição ainda": there is nothing to measure in a history.
  if (!c.timeline.length && !c.thread.length) return [{ ts: "", node: <p className="text-sm text-muted-foreground">{W.noHistory}</p> }];
  return c.timeline.flatMap((t) => {
    const line = historyLine(t, agentName);
    if (!line) return [];
    return [{
      ts: t.ts,
      node: (
        <div className="flex items-start gap-2 px-1 text-xs text-muted-foreground">
          <span className={`mt-1.5 size-1.5 shrink-0 rounded-full ${t.ok === false || (t.outcome && !/^(ok|pass|identical)$/.test(t.outcome)) ? "bg-tone-bad" : "bg-border"}`} />
          <span className="min-w-0"><span className="text-foreground">{line}</span> · há {ago(t.ts)}</span>
        </div>
      ),
    }];
  });
}

export function RawHistory({ c }: { c: CardDetail }) {
  if (!c.timeline.length) return null;
  return (
    <details className="text-xs text-muted-foreground">
      <summary className="cursor-pointer">{W.technical}</summary>
      <ul className="mt-1 space-y-0.5 font-mono">
        {c.timeline.map((t, i) => (
          <li key={i} className="break-all">{t.ts} {t.kind} {t.text}{t.reason ? ` — ${t.reason}` : ""}</li>
        ))}
      </ul>
    </details>
  );
}

type Entry = SessionsView["groups"][number]["entries"][number];

/** At the end of an agent's session: the pair it left, when the hub photographed its task. */
export function SessionShots({ e }: { e: Entry }) {
  const [vp, setVp] = useState<Vp>("desktop");
  const shots = e.timeline.filter((x) => x.type === "component-shot") as unknown as Shot[];
  const a = attemptsOf(shots).at(-1);
  if (!a || !canShots()) return null;
  const name = String((shots[0] as unknown as { component?: string }).component ?? e.component ?? "");
  return (
    <section className="mt-3 space-y-2 rounded-lg border border-border p-3" data-testid="session-shots">
      <div className="flex flex-wrap items-center gap-2">
        <h4 className="text-sm font-semibold">{W.section}</h4>
        <span className="ml-auto"><Viewports vp={vp} set={setVp} /></span>
      </div>
      <ShotPair a={a} vp={vp} name={name} />
    </section>
  );
}
