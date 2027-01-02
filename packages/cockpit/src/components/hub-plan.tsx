import { useState } from "react";
import { Button } from "@ui/components/button.tsx";
import { base } from "../lib/hub.ts";
import { type Coverage, PLAN as W, plainWhy, thinWords } from "../lib/plan-words.ts";
import { hubFetch } from "../lib/session.ts";
import { Section } from "./hub-parts.tsx";
import { usePoll } from "./hub-time.tsx";

interface ThinPage {
  path: string;
  sections: { visual: number; inRows: number } | null;
  low: Record<string, number>;
  missing: string[];
}
interface Judgement {
  hasPlan: boolean;
  measured: number;
  thin: ThinPage[];
  min: { sections: number; height: number };
  atWork: string | null;
  canRedo: boolean;
  /** The inventory's declared sections, and how many of them a row of the plan names. */
  declared?: { sections: number; planned: number };
}
interface Redo {
  from: "recording" | "capture";
  added: string[];
  kept: string[];
  removed: Array<{ name: string; reason: string }>;
  folded: Array<{ name: string; into: string }>;
  reopened: string[];
  pages: { read: number; unread: Array<{ path: string; why: string }> };
  counts: { rows: { before: number; after: number } };
  coverage: Array<{ path: string; before: Coverage | null; after: Coverage | null }>;
  blocked?: string;
  written: boolean;
}

const load = async (): Promise<Judgement | null> => {
  const r = await hubFetch(`${base()}/api/plan?judgement`).catch(() => null);
  return r?.ok ? r.json() : null;
};

/** The same lines as `plan-judge.ts`, for the before and after of a redo the screen has in hand. */
const thin = (c: Coverage | null, min: Judgement["min"]) =>
  !c ||
  (c.sections.visual > 0 && c.sections.inRows / c.sections.visual < min.sections) ||
  Object.values(c.height ?? {}).some((h) => h < min.height);

/**
 * The plan judged before anyone ports, and "Refazer o plano": what a redo would change is shown first, then applied.
 * Only in the web app, beside "Medir agora": applying needs the hub's admin, which the MCP host cannot give.
 */
export function PlanNow({ admin }: { admin: string }) {
  const [tick, setTick] = useState(0);
  const v = usePoll(load, tick, 10_000);
  const [busy, setBusy] = useState<"" | "preview" | "apply">("");
  const [redo, setRedo] = useState<Redo | null>(null);
  const [msg, setMsg] = useState("");
  if (!v?.hasPlan) return null;

  const call = async (apply: boolean) => {
    setBusy(apply ? "apply" : "preview");
    setMsg("");
    const r = await hubFetch(`${base()}/api/plan/redo${apply ? "" : "/preview"}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(admin !== "session" ? { "x-parity-admin": admin } : {}) },
      body: "{}",
    }).catch((e: Error) => e);
    setBusy("");
    if (r instanceof Error) return setMsg(r.message);
    const body = await r.json().catch(() => null);
    if (!r.ok) return setMsg(body?.error ?? `HTTP ${r.status}`);
    if (body?.unavailable) return setMsg(W.unavailable(body.unavailable));
    if (apply) {
      setRedo(null);
      setMsg(body.written ? W.applied : W.blocked(body.blocked ?? ""));
      setTick((t) => t + 1);
      return;
    }
    setRedo(body as Redo);
  };

  const redoBlock = redo && (
    <div className="mt-3 space-y-1 rounded-md border border-border p-2 text-sm" data-testid="plan-redo">
      <p>{W.preview(redo.added.length, redo.kept.length, redo.removed.length, redo.folded.length)}</p>
      <p className="text-xs text-muted-foreground">
        {W.rows(redo.counts.rows.before, redo.counts.rows.after)}{" "}
        {W.thinBeforeAfter(
          redo.coverage.filter((c) => thin(c.before, v.min)).length,
          redo.coverage.filter((c) => thin(c.after, v.min)).length,
        )}
        {redo.pages.unread.length ? ` ${W.unread(redo.pages.unread.length)}` : ""}
      </p>
      {[
        [W.added, redo.added],
        [W.removed, redo.removed.map((x) => x.name)],
        [W.folded, redo.folded.map((f) => `${f.name} → ${f.into}`)],
        [W.reopened, redo.reopened],
      ].map(([label, names]) =>
        (names as string[]).length ? (
          <details key={label as string} className="text-xs">
            <summary className="cursor-pointer">
              {label as string} ({(names as string[]).length})
            </summary>
            <p className="mt-1 break-words text-muted-foreground">{(names as string[]).join(", ")}</p>
          </details>
        ) : null,
      )}
      {redo.blocked ? (
        <p className="text-xs text-tone-warn">{W.atWork(redo.blocked)}</p>
      ) : (
        <div className="flex gap-2 pt-1">
          <Button size="sm" disabled={busy !== ""} onClick={() => void call(true)}>
            {W.apply}
          </Button>
          <Button size="sm" variant="outline" disabled={busy !== ""} onClick={() => setRedo(null)}>
            {W.cancel}
          </Button>
        </div>
      )}
    </div>
  );

  return (
    <Section title={W.title} right={W.what}>
      {v.declared && (
        <p
          className={`text-sm ${v.declared.planned / v.declared.sections < v.min.sections ? "text-tone-warn" : ""}`}
          data-testid="plan-declared"
        >
          {W.declared(v.declared.planned, v.declared.sections)}
        </p>
      )}
      {v.measured > 0 && (
        <p className={`text-sm ${v.thin.length ? "text-tone-warn" : ""}`} data-testid="plan-judgement">
          {v.thin.length ? W.thin(v.thin.length, v.measured) : W.fine(v.measured)}
        </p>
      )}
      {v.thin.length > 0 && (
        <>
          <ul className="mt-2 space-y-1 text-xs" data-testid="plan-thin">
            {v.thin.slice(0, 8).map((p) => (
              <li key={p.path}>
                <span className="font-medium">{p.path}</span>: {thinWords(p).join(" · ")}
              </li>
            ))}
          </ul>
          <p className="mt-1 text-xs text-muted-foreground">{W.min(v.min.sections, v.min.height)}</p>
        </>
      )}
      {v.atWork && <p className="mt-2 text-xs text-muted-foreground">{W.atWork(v.atWork)}</p>}
      {v.canRedo && admin && !redo && (
        <div className="mt-3">
          <p className="mb-1 text-xs text-muted-foreground">{W.redoWhat}</p>
          <Button size="sm" disabled={busy !== "" || !!v.atWork} onClick={() => void call(false)}>
            {W.redo}
          </Button>
        </div>
      )}
      {busy === "preview" && <p className="mt-2 text-xs text-muted-foreground">{W.reading}</p>}
      {redoBlock}
      {msg && <p className="mt-2 text-xs text-tone-warn">{plainWhy(msg)}</p>}
    </Section>
  );
}
