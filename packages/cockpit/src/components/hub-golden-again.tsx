import { useState } from "react";
import { Button } from "@ui/components/button.tsx";
import { agoText } from "../lib/accounts.ts";
import { base } from "../lib/hub.ts";
import { hubFetch } from "../lib/session.ts";
import { GOLDEN_AGAIN as G } from "../lib/strings.ts";
import { fmtDur } from "../lib/time.ts";
import { Section } from "./hub-parts.tsx";
import { usePoll } from "./hub-time.tsx";

interface Ask {
  id: string;
  by: string;
  ts: string;
  state: "running" | "waiting" | "pending" | "ended";
  outcome?: "recorded" | "kept";
  reason?: string;
  recordedAt?: string;
  pages?: number;
  roundOpened?: boolean;
}
interface View {
  asks: Ask[];
  canAsk: boolean;
  held: boolean;
  last: { endedAt: string; ms: number } | null;
  /** The pictures the recording being made has, one per page and device; null = none is being made. */
  shots?: { done: number; total: number } | null;
}

const load = async (): Promise<View | null> => {
  const r = await hubFetch(`${base()}/api/golden-again`).catch(() => null);
  return r?.ok ? r.json() : null;
};

/** A failed recording says why the old one stayed, and is never read as a new one in use. */
function said(a: Ask, shots: View["shots"]): string {
  if (a.state === "running" && shots) return G.progress(shots.done, shots.total);
  if (a.state !== "ended") return G.state[a.state] ?? a.state;
  if (a.outcome !== "recorded") return G.kept(a.reason ?? "");
  return `${G.recorded(a.recordedAt ?? "?", a.pages ?? 0)}: ${a.roundOpened ? G.opened : G.next}`;
}

/**
 * "Gravar a loja atual de novo" (#1236, `parity/src/hub/golden-again.ts`): beside "Trazer mudanças da origem", with
 * the same gate, in the web app only.
 */
export function GoldenAgain({ admin }: { admin: string }) {
  const [tick, setTick] = useState(0);
  const v = usePoll(load, tick, 5000);
  const [err, setErr] = useState("");
  if (!v) return null;
  const busy = v.asks.some((a) => a.state === "running");
  const ask = async () => {
    const r = await hubFetch(`${base()}/api/golden-again`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(admin !== "session" ? { "x-parity-admin": admin } : {}) },
      body: "{}",
    }).catch((e: Error) => e);
    setErr(r instanceof Error ? r.message : r.ok ? "" : ((await r.json().catch(() => null))?.error ?? `HTTP ${r.status}`));
    setTick((t) => t + 1);
  };
  return (
    <Section title={G.title} right={G.what}>
      {!v.held ? (
        <p className="text-sm text-muted-foreground">{G.none}</p>
      ) : (
        <>
          <p className="text-sm">{G.does}</p>
          <p className="mt-1 text-sm">{G.doesNot}</p>
          <p className="mt-1 text-xs text-muted-foreground">{v.last ? G.took(fmtDur(v.last.ms), agoText(v.last.endedAt)) : G.tookUnknown}</p>
          {v.canAsk && admin && (
            <Button className="mt-2" size="sm" disabled={busy} onClick={ask}>
              {G.go}
            </Button>
          )}
        </>
      )}
      {err && <p className="mt-2 text-xs text-tone-warn">{err}</p>}
      <ul className="mt-2 space-y-1 text-xs" data-testid="golden-again">
        {v.asks.map((a) => (
          <li key={a.id} className={a.state === "ended" && a.outcome !== "recorded" ? "text-tone-warn" : undefined}>
            {agoText(a.ts)} · {a.by} · {said(a, v.shots)}
          </li>
        ))}
      </ul>
    </Section>
  );
}
