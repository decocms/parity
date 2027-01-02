import { useState } from "react";
import { Button } from "@ui/components/button.tsx";
import { base, canShots, componentShotUrl } from "../lib/hub.ts";
import {
  OPEN as W,
  type Opening,
  type OpeningsView,
  candWords,
  kindWords,
  prodWords,
  rowWords,
  viewportGroups,
} from "../lib/openings-words.ts";
import { hubFetch } from "../lib/session.ts";
import { Section } from "./hub-parts.tsx";
import { usePoll } from "./hub-time.tsx";

const load = async (): Promise<OpeningsView | null> => {
  const r = await hubFetch(`${base()}/api/plan?openings`).catch(() => null);
  return r?.ok ? r.json() : null;
};

const shot = (id: string, vp: string, side: "prod" | "cand") =>
  canShots() ? `${base()}/api/plan/component/shot?open=${encodeURIComponent(id)}&vp=${vp}&side=${side}` : "";

const TONE = { ok: "text-tone-ok", warn: "text-tone-warn", bad: "text-tone-bad", muted: "text-muted-foreground" } as const;

function Picture({ src, label, empty }: { src: string; label: string; empty?: string }) {
  const [failed, setFailed] = useState(false);
  const show = src && !failed && !empty;
  return (
    <figure className="w-24 shrink-0 sm:w-28">
      {show ? (
        <a href={src} target="_blank" rel="noreferrer" title={label}>
          <img src={src} alt={label} loading="lazy" onError={() => setFailed(true)} className="h-36 w-full rounded border border-border bg-muted object-contain object-top" />
        </a>
      ) : (
        <div className="flex h-36 w-full items-center justify-center rounded border border-dashed border-border px-1 text-center text-[11px] text-muted-foreground">
          {empty ?? W.noPicture}
        </div>
      )}
      <figcaption className="mt-0.5 text-center text-[11px] leading-tight text-muted-foreground">{label}</figcaption>
    </figure>
  );
}

function OpeningItem({ o }: { o: Opening }) {
  const open = o.viewports.filter((v) => v.status === "open");
  return (
    <li className="rounded-md border border-border p-2" data-testid="opening">
      <p className="text-sm font-medium">{kindWords(o)}</p>
      <p className="text-xs text-muted-foreground">{rowWords(o)}</p>
      {viewportGroups(o).map(({ vps, v }) => {
        const c = candWords(o, v);
        return (
          <div key={v.viewport} className="mt-1.5">
            <p className="text-xs">{prodWords(v, vps)}</p>
            {v.status === "open" && (
              <>
                <p className={`text-xs ${TONE[c.tone]}`}>{c.head}</p>
                {c.lines.length > 0 && (
                  <ul className="ml-4 list-disc text-xs text-muted-foreground">
                    {c.lines.map((l) => (
                      <li key={l}>{l}</li>
                    ))}
                  </ul>
                )}
              </>
            )}
          </div>
        );
      })}
      {open.length > 0 && (
        <div className="mt-2 flex gap-2 overflow-x-auto pb-1">
          {/* Closed, only a part has a picture (the header that holds the trigger): a drawer or a minicart is hidden until it opens. */}
          {o.row && <Picture src={o.row.as === "part" ? componentShotUrl(o.row.name) : ""} label={W.closed} empty={o.row.as === "part" ? undefined : o.row.closedEmpty ? W.closedEmpty : W.hidden} />}
          {open.flatMap((v) => [
            <Picture key={`${v.viewport}-p`} src={v.shot ? shot(o.id, v.viewport, "prod") : ""} label={W.openProd(v.viewport)} />,
            <Picture key={`${v.viewport}-c`} src={v.candShot ? shot(o.id, v.viewport, "cand") : ""} label={W.openCand(v.viewport)} empty={v.candShot ? undefined : W.notYet} />,
          ])}
        </div>
      )}
    </li>
  );
}

/**
 * What opens with a click (a side menu, the minicart, a mega menu): recorded open in production, placed on a row of
 * the plan, compared open on the port. Only in the web app: its pictures and its words are not the MCP host's.
 */
export function OpeningsNow({ admin }: { admin: string }) {
  const [tick, setTick] = useState(0);
  const v = usePoll(load, tick, 15_000);
  const [msg, setMsg] = useState("");
  if (!v) return null;

  const record = async () => {
    setMsg("");
    const r = await hubFetch(`${base()}/api/plan/openings`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(admin !== "session" ? { "x-parity-admin": admin } : {}) },
      body: "{}",
    }).catch((e: Error) => e);
    if (r instanceof Error) return setMsg(r.message);
    const body = await r.json().catch(() => null);
    if (!r.ok) return setMsg(body?.error ?? `HTTP ${r.status}`);
    setMsg(W.started);
    setTick((t) => t + 1);
  };

  return (
    <Section title={W.title} right={W.what}>
      {!v.hasRecording ? (
        <p className="text-sm text-muted-foreground">{W.noRecording}</p>
      ) : !v.recorded ? (
        <>
          <p className="text-sm text-tone-warn" data-testid="openings-not-recorded">
            {W.notRecorded}
          </p>
          {v.recording ? (
            <p className="mt-2 text-xs text-muted-foreground">{W.recording}</p>
          ) : (
            v.canRecord &&
            admin && (
              <div className="mt-2">
                <p className="mb-1 text-xs">{W.needsYou}</p>
                <Button size="sm" onClick={() => void record()}>
                  {W.record}
                </Button>
              </div>
            )
          )}
        </>
      ) : (
        <>
          <p className="text-sm" data-testid="openings-counts">
            {W.counts(v.counts)}
          </p>
          {W.verdicts(v.counts) && <p className="text-xs text-muted-foreground">{W.verdicts(v.counts)}</p>}
          {v.truncated && <p className="text-xs text-tone-warn">{W.truncated}</p>}
          {v.recording && <p className="mt-1 text-xs text-muted-foreground">{W.recording}</p>}
          <ul className="mt-2 space-y-2">
            {v.openings.map((o) => (
              <OpeningItem key={o.id} o={o} />
            ))}
          </ul>
        </>
      )}
      {v.emptyRows.length > 0 && <p className="mt-2 text-xs text-tone-warn">{W.emptyRows(v.emptyRows)}</p>}
      {msg && <p className="mt-2 text-xs text-muted-foreground">{msg}</p>}
    </Section>
  );
}
