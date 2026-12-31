import { useState } from "react";
import { Button } from "@ui/components/button.tsx";
import { agoText } from "../lib/accounts.ts";
import { base } from "../lib/hub.ts";
import { hubFetch } from "../lib/session.ts";
import { DRIFT as D } from "../lib/strings.ts";
import { Section } from "./hub-parts.tsx";
import { usePoll } from "./hub-time.tsx";

interface Ask {
  id: string;
  by: string;
  ts: string;
  state: "running" | "waiting" | "pending" | "ended";
  outcome?: "clean" | "cards" | "question" | "inconclusive" | "live-only";
  reason?: string;
  cards?: number;
  pages?: string[];
  question?: string;
  roundOpened?: boolean;
}

const load = async (): Promise<{ asks: Ask[]; canAsk: boolean; liveOnly: boolean } | null> => {
  const r = await hubFetch(`${base()}/api/drift-now`).catch(() => null);
  return r?.ok ? r.json() : null;
};

/** Every outcome in words: "could not tell" says why, and is never "nothing changed". */
function said(a: Ask): string {
  if (a.state !== "ended") return D.state[a.state] ?? a.state;
  const parts = [
    a.outcome === "clean" ? D.clean : "",
    a.outcome === "inconclusive" ? D.inconclusive(a.reason ?? "") : "",
    a.outcome === "live-only" ? D.liveOnly : "",
    a.cards ? `${D.cards(a.cards, a.pages ?? [])}: ${a.roundOpened ? D.opened : D.next}` : "",
    a.question ? D.question(a.question) : "",
  ];
  return parts.filter(Boolean).join(" · ");
}

/**
 * "Trazer mudanças da origem" (#907): beside "Medir agora", with the same gate. Only in the web app: the action needs
 * the hub's admin, and the MCP host has no way to give it (`App.tsx` passes it to the first screen).
 */
export function DriftNow({ admin }: { admin: string }) {
  const [tick, setTick] = useState(0);
  const v = usePoll(load, tick, 5000);
  const [err, setErr] = useState("");
  if (!v) return null;
  const busy = v.asks.some((a) => a.state === "running");
  const ask = async () => {
    const r = await hubFetch(`${base()}/api/drift-now`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(admin !== "session" ? { "x-parity-admin": admin } : {}) },
      body: "{}",
    }).catch((e: Error) => e);
    setErr(r instanceof Error ? r.message : r.ok ? "" : ((await r.json().catch(() => null))?.error ?? `HTTP ${r.status}`));
    setTick((t) => t + 1);
  };
  return (
    <Section title={D.title} right={D.what}>
      {v.liveOnly ? (
        <p className="text-sm text-muted-foreground">{D.liveOnly}</p>
      ) : (
        v.canAsk &&
        admin && (
          <Button size="sm" disabled={busy} onClick={ask}>
            {D.go}
          </Button>
        )
      )}
      {err && <p className="mt-2 text-xs text-tone-warn">{err}</p>}
      <ul className="mt-2 space-y-1 text-xs" data-testid="drift-now">
        {v.asks.map((a) => (
          <li key={a.id} className={a.outcome === "inconclusive" ? "text-tone-warn" : undefined}>
            {agoText(a.ts)} · {a.by} · {said(a)}
          </li>
        ))}
      </ul>
    </Section>
  );
}
