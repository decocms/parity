import { Button } from "@ui/components/button.tsx";
import { type FormEvent, useState } from "react";
import {
  type CeilingView,
  CEILING as W,
  ceilingWords,
  changeWords,
  savedWords,
} from "../lib/ceiling-words.ts";
import { base } from "../lib/hub.ts";
import { hubFetch } from "../lib/session.ts";
import { Section } from "./hub-parts.tsx";
import { usePoll } from "./hub-time.tsx";

type Read = CeilingView & { canSet: boolean };

const load = async (): Promise<Read | null> => {
  const r = await hubFetch(`${base()}/api/ceiling`).catch(() => null);
  return r?.ok ? r.json() : null;
};

/**
 * What the run spent against its dollar ceiling, and "Mudar o teto". Only in the web app, as "O plano" is: changing it
 * needs the hub's admin, which the MCP host cannot give. The read parses the event log: 30 s apart, no faster.
 */
export function CeilingNow({ admin }: { admin: string }) {
  const [tick, setTick] = useState(0);
  const v = usePoll(load, tick, 30_000);
  // null = the form is closed.
  const [typed, setTyped] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  if (v === undefined) return null;
  const words = v && ceilingWords(v);
  const change = v && typed !== null ? changeWords(v, typed) : null;
  const close = () => {
    setTyped(null);
    setMsg(null);
  };

  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (!change || busy) return;
    if ("error" in change) return setMsg({ ok: false, text: change.error });
    setBusy(true);
    setMsg(null);
    const r = await hubFetch(`${base()}/api/ceiling`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(admin !== "session" ? { "x-parity-admin": admin } : {}),
      },
      body: JSON.stringify({ maxUsd: typed }),
    }).catch((err: Error) => err);
    setBusy(false);
    if (r instanceof Error) return setMsg({ ok: false, text: r.message });
    const body = await r.json().catch(() => null);
    if (!r.ok)
      return setMsg({
        ok: false,
        text:
          r.status === 403
            ? W.notAdmin
            : r.status === 400
              ? W.invalid
              : (body?.error ?? `HTTP ${r.status}`),
      });
    setTyped(null);
    setMsg({ ok: true, text: savedWords(body?.from, body?.limitUsd ?? null) });
    setTick((t) => t + 1);
  };

  return (
    <Section title={W.title} right={W.what}>
      <p
        className={`text-sm ${!words || (v && "unreadable" in v) ? "text-tone-warn" : ""}`}
        data-testid="run-ceiling"
      >
        {words?.line ?? W.unreadable}
      </p>
      {words?.notes.map((t) => (
        <p key={t} className="mt-1 text-xs text-muted-foreground">
          {t}
        </p>
      ))}
      {v?.canSet && admin && typed === null && (
        <Button
          size="sm"
          variant="outline"
          className="mt-3"
          onClick={() => {
            setTyped("");
            setMsg(null);
          }}
        >
          {"limitUsd" in v && v.limitUsd === null ? W.set : W.change}
        </Button>
      )}
      {typed !== null && (
        <form onSubmit={save} className="mt-3 space-y-2 text-sm">
          <label htmlFor="new-ceiling" className="block text-xs text-muted-foreground">
            {W.label}
          </label>
          <div className="flex flex-wrap items-center gap-2">
            <input
              id="new-ceiling"
              inputMode="decimal"
              autoComplete="off"
              value={typed}
              onChange={(e) => {
                setTyped(e.target.value);
                setMsg(null);
              }}
              className="w-32 rounded-md border border-border bg-background px-2 py-1"
            />
            <Button size="sm" type="submit" disabled={busy}>
              {W.save}
            </Button>
            <Button size="sm" type="button" variant="outline" disabled={busy} onClick={close}>
              {W.cancel}
            </Button>
          </div>
          {change && "text" in change && (
            <p className={`text-xs ${change.warn ? "text-tone-warn" : ""}`}>{change.text}</p>
          )}
        </form>
      )}
      {msg && (
        <p
          role={msg.ok ? "status" : "alert"}
          className={`mt-2 text-xs ${msg.ok ? "" : "text-tone-warn"}`}
        >
          {msg.text}
        </p>
      )}
    </Section>
  );
}
