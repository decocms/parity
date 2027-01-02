import { type ReactNode, useEffect, useState } from "react";
import { base } from "../lib/hub.ts";
import { hubFetch } from "../lib/session.ts";
import { S } from "../lib/strings.ts";
import { Measured } from "./measured.tsx";

const H = S.side.heat;

export type Heat =
  | { state: "loading" }
  | { state: "none" }
  | { state: "failed"; why: string }
  | { state: "ok"; src: string; run: string; at: string; pct: number | null; verdict?: string; commit?: string; now?: string };

/**
 * The newest heatmap of a page at a device (`GET /api/heatmap`), with the measurement it came from. The image and
 * what names it come in one answer, so a run that lands meanwhile cannot pair one run's picture with another's date.
 */
export function useHeatmap(on: boolean, page: string | undefined, device: string, cand: string): Heat | null {
  const [heat, setHeat] = useState<Heat | null>(null);
  useEffect(() => {
    if (!on || !page) return setHeat(null);
    let gone = false;
    let src = "";
    setHeat({ state: "loading" });
    void (async () => {
      try {
        const r = await hubFetch(`${base()}/api/heatmap?${new URLSearchParams({ page, viewport: device, cand })}`);
        if (!r.ok) {
          const why = ((await r.json().catch(() => null)) as { error?: string } | null)?.error ?? `HTTP ${r.status}`;
          // Only the route's own 404 is "nothing measured"; any other refusal is said as a failure, never as empty.
          if (!gone) setHeat(r.status === 404 && why.startsWith("nothing was measured") ? { state: "none" } : { state: "failed", why });
          return;
        }
        const h = (k: string) => {
          const v = r.headers.get(`x-parity-${k}`);
          return v === null ? undefined : decodeURIComponent(v);
        };
        const blob = await r.blob();
        if (gone) return;
        src = URL.createObjectURL(blob);
        const pct = h("pct-diff");
        setHeat({ state: "ok", src, run: h("run") ?? "", at: h("run-at") ?? "", pct: pct === undefined ? null : Number(pct), verdict: h("verdict"), commit: h("commit"), now: h("commit-now") });
      } catch (e) {
        if (!gone) setHeat({ state: "failed", why: (e as Error).message });
      }
    })();
    return () => {
      gone = true;
      if (src) URL.revokeObjectURL(src);
    };
  }, [on, page, device, cand]);
  return heat;
}

/** Two commits are the same when one is a prefix of the other (a short and a full sha). */
const sameCommit = (a: string, b: string) => a.startsWith(b) || b.startsWith(a);

/** What the heatmap on screen is: which measurement, or why there is none. Never silent while the toggle is on. */
export function HeatNote({ heat, device, width, deviceWidth, prodShown, component }: { heat: Heat; device: string; width: number | null; deviceWidth: number; prodShown: boolean; component: boolean }) {
  const say = (t: string, tone = "text-muted-foreground") => <p className={`text-xs ${tone}`}>{t}</p>;
  let body: ReactNode;
  if (heat.state === "loading") body = say(H.loading);
  else if (heat.state === "none") body = say(H.none(device), "text-tone-warn");
  else if (heat.state === "failed") body = say(H.failed(heat.why), "text-tone-bad");
  else {
    const pct = heat.verdict === "failed" || heat.pct === null ? H.notCompared : H.pct((heat.pct * 100).toLocaleString("pt-BR", { maximumFractionDigits: 2 }));
    body = (
      <>
        <Measured at={heat.at} commit={heat.commit} testid="heatmap-measured">
          {" "}
          · run <code>{heat.run}</code> · {pct}
        </Measured>
        {say(H.legend)}
        {heat.commit && heat.now && !sameCommit(heat.commit, heat.now) && say(H.otherCommit(heat.now.slice(0, 8)), "text-tone-warn")}
        {width !== null && say(H.width(deviceWidth), "text-tone-warn")}
        {prodShown && say(H.prodShown, "text-tone-warn")}
      </>
    );
  }
  return (
    <div className="space-y-0.5 border-b border-border px-3 py-1.5" data-testid="heatmap-note" role="status">
      {body}
      {component && heat.state === "ok" && say(H.component)}
    </div>
  );
}
