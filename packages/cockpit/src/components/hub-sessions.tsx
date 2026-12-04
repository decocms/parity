/**
 * Sessions: the agents of the run, grouped by role on the left, the chosen one's own events on the
 * right. The hub folds the list (`/api/sessions`, src/hub/sessions.ts); this only draws it.
 *
 * "Nothing running" (no subagent in flight, the list has history) and "nothing ever ran" (the list
 * is empty) are different screens on purpose: the first is a run between dispatches, the second a
 * run that has not started its agents, and neither may look like the other.
 */
import { useState } from "react";
import { Button } from "@ui/components/button.tsx";
import { type SessionsView, type StreamStatus, addTask } from "../lib/hub.ts";
import { S } from "../lib/strings.ts";
import { AgentAvatar, agentName } from "./agent-avatar.tsx";
import { activityRows } from "./hub-activity.tsx";
import { Empty, Section, Skeleton, StatusChip, StatusDot } from "./hub-parts.tsx";

const DOT: Record<string, string> = { running: "running", halted: "paused", lost: "stopped", finished: "idle" };
const age = (min: number) => (min < 60 ? `${min} min` : `${Math.floor(min / 60)}h ${min % 60}m`);
const hhmm = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

export function StreamPill({ status }: { status: StreamStatus | null }) {
  const tone = status === "live" ? "ok" : status === "reconnecting" ? "warn" : "neutral";
  return (
    <StatusChip tone={tone} dot={<StatusDot status={status === "live" ? "running" : status === "reconnecting" ? "waiting" : "idle"} size="size-1.5" />}>
      {S.stream[status ?? "reconnecting"]}
    </StatusChip>
  );
}

export function SessionsScreen({ data, stream, tokens, runStatus }: { data: SessionsView | null; stream: StreamStatus | null; tokens: number | null; runStatus: string }) {
  const entries = data?.groups.flatMap((g) => g.entries) ?? [];
  const [pick, setPick] = useState<string | null>(null);
  const sel = entries.find((e) => e.key === pick) ?? entries.find((e) => e.state === "running" && e.role !== "orchestrator") ?? entries[0];

  return (
    <div className="grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-[18rem_1fr]">
      <aside className="min-h-0 overflow-auto border-b border-border p-3 lg:border-r lg:border-b-0" aria-label={S.nav.sessions}>
        <div className="mb-3 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <StreamPill status={stream} />
          <span>{tokens == null ? S.sessions.tokensNone : S.sessions.tokens(tokens.toLocaleString())}</span>
        </div>
        {!data ? (
          <Skeleton className="h-40" />
        ) : !entries.length ? (
          <Empty>{S.sessions.neverRan}</Empty>
        ) : (
          <>
            {data.running === 0 && (
              <div className="mb-3 rounded-lg border border-dashed border-border p-2 text-sm">
                <div className="font-medium">{S.sessions.nothingRunning}</div>
                <div className="text-xs text-muted-foreground">{S.sessions.nothingRunningSub(S.status[runStatus] ?? runStatus)}</div>
              </div>
            )}
            {data.groups.map((g) => (
              <div key={g.role} className="mb-3">
                <h4 className="mb-1 px-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">{S.sessions.role[g.role] ?? g.role} · {g.entries.length}</h4>
                {g.entries.map((e) => (
                  <button
                    key={e.key}
                    type="button"
                    onClick={() => setPick(e.key)}
                    aria-current={sel?.key === e.key ? "true" : undefined}
                    className="flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-left hover:bg-accent aria-[current=true]:bg-accent"
                  >
                    <span className="mt-1.5"><StatusDot status={DOT[e.state] ?? "idle"} size="size-2" /></span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm">{agentName(e.agent)}</span>
                      <span className="block truncate text-xs text-muted-foreground">{e.task || "—"}</span>
                      <span className="block text-xs text-muted-foreground">{S.sessions.state[e.state]} · {age(e.ageMin)}</span>
                    </span>
                  </button>
                ))}
              </div>
            ))}
          </>
        )}
      </aside>
      <section className="min-h-0 overflow-auto p-4">{sel ? <Detail key={sel.key} e={sel} /> : <Empty>{data && entries.length ? S.sessions.pick : ""}</Empty>}</section>
    </div>
  );
}

function Detail({ e }: { e: SessionsView["groups"][number]["entries"][number] }) {
  const rows = activityRows(e.timeline, true);
  const hidden = Object.entries(e.hidden ?? {});
  return (
    <div className="mx-auto max-w-4xl space-y-4">
      <div className="flex items-center gap-3">
        <AgentAvatar agent={e.agent} />
        <div className="min-w-0">
          <div className="font-semibold">{agentName(e.agent)} <span className="text-xs font-normal text-muted-foreground">{S.sessions.state[e.state]}</span></div>
          <div className="truncate text-sm text-muted-foreground">{e.task || "—"}</div>
          <div className="text-xs text-muted-foreground">
            {hhmm(e.startedAt)}{e.stoppedAt ? ` → ${hhmm(e.stoppedAt)}` : ""} · {age(e.ageMin)}
            {e.component ? ` · ${e.component}` : ""}{e.page ? ` · ${e.page}` : ""}{e.round !== undefined ? ` · round ${e.round}` : ""}
          </div>
        </div>
      </div>
      <div className="text-xs">
        <span className="text-muted-foreground">{S.sessions.transcript}: </span>
        {e.transcript ? <code className="break-all font-mono">{e.transcript}</code> : <span className="text-muted-foreground">{S.sessions.noTranscript}</span>}
      </div>
      <Section title={S.sessions.timeline(e.timeline.length)}>
        {hidden.length > 0 && <p className="mb-2 text-xs text-muted-foreground">{hidden.map(([t, n]) => S.sessions.hidden(n, t)).join(" · ")}</p>}
        {rows.length ? (
          <ol className="space-y-1 text-sm">
            {rows.map((r) => (
              <li key={r.key} className="flex gap-3">
                <span className="w-12 shrink-0 font-mono text-xs text-muted-foreground">{hhmm(r.ts)}</span>
                <span className="w-28 shrink-0 truncate font-mono text-xs">{r.type}</span>
                <span className="min-w-0 flex-1 break-words">{r.what}{r.n > 1 ? ` ×${r.n}` : ""}</span>
                {r.result && <span className={`text-xs ${r.result.ok ? "text-tone-ok" : "text-tone-bad"}`}>{r.result.text}</span>}
              </li>
            ))}
          </ol>
        ) : (
          <Empty>{S.sessions.noTimeline}</Empty>
        )}
      </Section>
      {e.role !== "system" && <Send e={e} />}
    </div>
  );
}

/** Through TASK_ADD, the hub's one task write: an inbox line the orchestrator reads every turn. */
function Send({ e }: { e: SessionsView["groups"][number]["entries"][number] }) {
  const [text, setText] = useState("");
  const [out, setOut] = useState<string | null>(null);
  const prefix = e.role === "orchestrator" ? "" : `[${e.agent}${e.card ? ` ${e.card}` : ""}] `;
  const send = async () => {
    // With a component the line is a card comment, which reaches the agent working on that card.
    const r = await addTask({ text: prefix + text, ...(e.component ? { kind: "comment" as const, component: e.component } : {}), ...(e.page ? { page: e.page } : {}) });
    setOut("error" in r ? r.error : `${S.sessions.sent} (${r.id})`);
    if (!("error" in r)) setText("");
  };
  const cmd = `parity task add ${JSON.stringify(prefix + (text || "…"))}${e.component ? ` --comment --component ${JSON.stringify(e.component)}` : ""}`;
  return (
    <Section title={S.sessions.send}>
      <p className="mb-2 text-xs text-muted-foreground">{S.sessions.sendHint}</p>
      <textarea value={text} onChange={(x) => setText(x.target.value)} rows={3} placeholder={S.sessions.sendPlaceholder} className="w-full rounded-md border border-border bg-background p-2 text-sm" />
      <div className="mt-2 flex items-center gap-2">
        <Button size="sm" disabled={!text.trim()} onClick={() => void send()}>{S.sessions.send}</Button>
        {out && <span className="text-xs text-muted-foreground">{out}</span>}
      </div>
      <p className="mt-2 text-xs text-muted-foreground">
        {S.sessions.copyCmd} <code className="break-all font-mono">{cmd}</code>
      </p>
    </Section>
  );
}
