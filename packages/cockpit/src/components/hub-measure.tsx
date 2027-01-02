import { useState } from "react";
import { Button } from "@ui/components/button.tsx";
import { agoText } from "../lib/accounts.ts";
import { base } from "../lib/hub.ts";
import { hubFetch } from "../lib/session.ts";
import { S } from "../lib/strings.ts";
import { Section } from "./hub-parts.tsx";
import { usePoll } from "./hub-time.tsx";

const M = S.measure;

interface Ask {
  id: string;
  kind: "parity" | "cache" | "scenarios";
  pages: string[];
  by: string;
  ts: string;
  running?: boolean;
  outcome?: string;
  score?: number;
  findings?: number;
  runId?: string;
  reason?: string;
}

const load = async (): Promise<{ asks: Ask[]; canAsk: boolean } | null> => {
  const r = await hubFetch(`${base()}/api/measure-now`).catch(() => null);
  return r?.ok ? r.json() : null;
};

/**
 * "Medir agora" (#907): one page or the current milestone, a parity run or the cache probe. Only in the web app: the
 * action needs the hub's admin, and the MCP host has no way to give it (`App.tsx` passes it to the first screen).
 */
export function MeasureNow({ pages, admin }: { pages: string[]; admin: string }) {
  const [tick, setTick] = useState(0);
  const v = usePoll(load, tick, 5000);
  const [page, setPage] = useState("");
  const [kind, setKind] = useState("parity");
  const [err, setErr] = useState("");
  // Nothing to ask here and nothing asked before: the panel would be a title over an empty box.
  if (!v || (!(v.canAsk && admin) && !v.asks.length)) return null;
  const live = v.asks.some((a) => a.running);
  const act = async (path: string, body: object) => {
    const r = await hubFetch(`${base()}/api/measure-now${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(admin !== "session" ? { "x-parity-admin": admin } : {}) },
      body: JSON.stringify(body),
    }).catch((e: Error) => e);
    setErr(r instanceof Error ? r.message : r.ok ? "" : ((await r.json().catch(() => null))?.error ?? `HTTP ${r.status}`));
    setTick((t) => t + 1);
  };
  return (
    <Section title={M.title} right={M.what}>
      {v.canAsk && admin && (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <select value={page} onChange={(e) => setPage(e.target.value)} className="rounded-md border border-border bg-background px-2 py-1" aria-label={S.mig.cols.kind}>
            <option value="">{M.milestone}</option>
            {pages.map((p) => (
              <option key={p}>{p}</option>
            ))}
          </select>
          <select value={kind} onChange={(e) => setKind(e.target.value)} className="rounded-md border border-border bg-background px-2 py-1" aria-label={M.title}>
            <option value="parity">{S.tile.score}</option>
            <option value="cache">{M.cache}</option>
          </select>
          {live ? (
            <Button size="sm" variant="outline" onClick={() => act("/stop", {})}>{M.stop}</Button>
          ) : (
            <Button size="sm" onClick={() => act("", { kind, scope: page ? "page" : "milestone", page })}>{M.go}</Button>
          )}
        </div>
      )}
      {err && <p className="mt-2 text-xs text-tone-warn">{err}</p>}
      <ul className="mt-2 space-y-1 text-xs" data-testid="measure-now">
        {v.asks.map((a) => (
          <li key={a.id} title={a.reason}>
            {agoText(a.ts)} · {a.kind === "cache" ? M.cache : a.kind === "scenarios" ? "cenários" : S.tile.score} · {a.pages.length > 1 ? M.milestone : a.pages[0]} · {a.by} ·{" "}
            {a.running ? (
              <span className="text-tone-info">{M.running}</span>
            ) : a.outcome === "measured" ? (
              <>
                {a.score !== undefined && <b className="tabular-nums">{`${S.event.score} ${a.score} · `}</b>}
                {M.found(a.findings ?? 0)}
              </>
            ) : (
              <span className="text-tone-warn">{M.out[a.outcome ?? ""] ?? a.outcome}</span>
            )}
            {a.runId && (
              <>
                {" · "}
                <a className="underline" href={`${base()}/api/measure-now/report/${a.id}/report.html`} target="_blank" rel="noreferrer">{M.report}</a>
              </>
            )}
          </li>
        ))}
      </ul>
    </Section>
  );
}
