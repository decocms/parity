/**
 * Sessions: the agents of the run, grouped by role on the left; the chosen one's conversation (read
 * from its transcript, src/hub/chat.ts) with a composer under it, and its own events beside it. The hub folds the list (`/api/sessions`, src/hub/sessions.ts); this only draws it.
 *
 * "Nothing running" (no subagent in flight, the list has history) and "nothing ever ran" (the list
 * is empty) are different screens on purpose: the first is a run between dispatches, the second a
 * run that has not started its agents, and neither may look like the other.
 */
import { useEffect, useRef, useState } from "react";
import { Button } from "@ui/components/button.tsx";
import { readOnly } from "../lib/session.ts";
import { type ChatItem, type SessionChat, type SessionsView, type StreamStatus, addTask, loadChat } from "../lib/hub.ts";
import { source } from "../lib/api.ts";
import { text } from "../lib/url-state.ts";
import { useUrlState } from "../lib/use-url-state.ts";
import { Md } from "../lib/md.tsx";
import { S } from "../lib/strings.ts";
import { AgentAvatar, agentName } from "./agent-avatar.tsx";
import { activityRows } from "./hub-activity.tsx";
import { Empty, ReadOnlyNote, Skeleton, StatusChip, StatusDot } from "./hub-parts.tsx";
import { lostText, unpublishedText } from "../lib/time.ts";

const DOT: Record<string, string> = { running: "running", halted: "paused", lost: "stopped", finished: "idle" };
const age = (min: number) => (min < 60 ? `${min} min` : `${Math.floor(min / 60)}h ${min % 60}m`);
/** `claude-opus-5-5` → `Opus 5.5`; anything else as it came. */
const modelName = (id: string) => {
  const m = /^claude-([a-z]+)-(\d+)(?:-(\d+))?(?:-\d{8})?$/.exec(id);
  return m ? `${(m[1] as string)[0]?.toUpperCase()}${(m[1] as string).slice(1)} ${m[2]}${m[3] ? `.${m[3]}` : ""}` : id;
};
const hhmm = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

export function StreamPill({ status }: { status: StreamStatus | null }) {
  const tone = status === "live" ? "ok" : status === "reconnecting" ? "warn" : "neutral";
  return (
    <StatusChip tone={tone} dot={<StatusDot status={status === "live" ? "running" : status === "reconnecting" ? "waiting" : "idle"} size="size-1.5" />}>
      {S.stream[status ?? "reconnecting"]}
    </StatusChip>
  );
}

export function SessionsScreen({ data, stream, runStatus }: { data: SessionsView | null; stream: StreamStatus | null; runStatus: string }) {
  const entries = data?.groups.flatMap((g) => g.entries) ?? [];
  // The picked session is `?session=<key>`: a link can point at one agent's conversation. A key the
  // list no longer has falls through to the default below.
  const [pick, setPick] = useUrlState("session", text);
  const sel = entries.find((e) => e.key === pick) ?? entries.find((e) => e.state === "running" && e.role !== "orchestrator") ?? entries[0];
  const running = entries.filter((e) => e.state === "running");
  const [open, setOpen] = useState<Set<string>>(new Set());

  return (
    <div className="grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-[18rem_1fr]">
      <aside className="min-h-0 overflow-auto border-b border-border p-3 lg:border-r lg:border-b-0" aria-label={S.nav.sessions}>
        <div className="mb-3 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <StreamPill status={stream} />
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
            {/* Who is working right now, every role together, before the history: with dozens of
                finished runners per role the live ones were a scroll away. */}
            {data.running > 0 && (
              <div className="mb-3">
                <h4 className="mb-1 px-1 text-xs font-semibold uppercase tracking-wide text-tone-ok">{S.sessions.runningNow} · {running.length}</h4>
                {running.map((e) => <Row key={e.key} e={e} sel={sel} onPick={setPick} role />)}
              </div>
            )}
            {data.groups.map((g) => {
              const done = g.entries.filter((e) => e.state !== "running");
              if (!done.length) return null;
              const all = open.has(g.role);
              const shown = all ? done : done.slice(0, FOLD);
              return (
                <div key={g.role} className="mb-3">
                  <h4 className="mb-1 px-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">{S.sessions.role[g.role] ?? g.role} · {done.length}</h4>
                  {shown.map((e) => <Row key={e.key} e={e} sel={sel} onPick={setPick} />)}
                  {done.length > FOLD && (
                    <button type="button" onClick={() => setOpen((o) => { const n = new Set(o); if (all) n.delete(g.role); else n.add(g.role); return n; })} className="px-2 py-1 text-xs text-muted-foreground hover:text-foreground">
                      {all ? S.sessions.showLess : S.sessions.showMore(done.length - FOLD)}
                    </button>
                  )}
                </div>
              );
            })}
          </>
        )}
      </aside>
      <section className="min-h-0 overflow-hidden p-4">{sel ? <Detail key={sel.key} e={sel} /> : <Empty>{data && entries.length ? S.sessions.pick : ""}</Empty>}</section>
    </div>
  );
}

type Entry = SessionsView["groups"][number]["entries"][number];

/** Finished sessions shown per role before "show more": the latest few say what the role did. */
const FOLD = 3;

function Row({ e, sel, onPick, role }: { e: Entry; sel: Entry | undefined; onPick: (k: string) => void; role?: boolean }) {
  return (
    <button
      type="button"
      onClick={() => onPick(e.key)}
      aria-current={sel?.key === e.key ? "true" : undefined}
      className="flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-left hover:bg-accent aria-[current=true]:bg-accent"
    >
      <span className="mt-1.5"><StatusDot status={DOT[e.state] ?? "idle"} size="size-2" /></span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm">{agentName(e.agent)}{role ? <span className="text-xs text-muted-foreground"> · {S.sessions.role[e.role] ?? e.role}</span> : null}</span>
        <span className="block truncate text-xs text-muted-foreground">{e.task || "—"}</span>
        <span className="block text-xs text-muted-foreground">{e.state === "lost" ? lostText(e.halt) : S.sessions.state[e.state]} · {age(e.ageMin)}</span>
        {e.unpublished?.map((w) => <span key={w.worktree} className="block text-xs text-tone-warn">{unpublishedText(w)}</span>)}
      </span>
    </button>
  );
}

/** The chosen session: its conversation with the composer under it, its events beside it. */
function Detail({ e }: { e: Entry }) {
  const { chat, failed, reload } = useChat(e);
  const models = chat?.models ?? [];
  const model = models.at(-1);
  const rows = activityRows(e.timeline, true);
  const hidden = Object.entries(e.hidden ?? {});
  return (
    <div className="grid h-full min-h-0 grid-cols-1 gap-4 xl:grid-cols-[1fr_22rem]">
      <div className="flex min-h-[60vh] min-w-0 flex-col xl:min-h-0">
        <div className="flex items-center gap-3 border-b border-border pb-3">
          <AgentAvatar agent={e.agent} />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-x-2 font-semibold">
              {agentName(e.agent)}
              <span className="text-xs font-normal text-muted-foreground">{e.state === "lost" ? lostText(e.halt) : S.sessions.state[e.state]}</span>
              {model && (
                <span className="rounded-full border border-border px-2 py-0.5 font-mono text-xs font-normal text-muted-foreground" title={`${S.sessions.model}: ${models.join(" → ")}`}>
                  {modelName(model)}{models.length > 1 ? ` · ${S.sessions.modelsUsed(models.length)}` : ""}
                </span>
              )}
            </div>
            <div className="truncate text-sm text-muted-foreground">{e.task || "—"}</div>
            <div className="text-xs text-muted-foreground">
              {hhmm(e.startedAt)}{e.stoppedAt ? ` → ${hhmm(e.stoppedAt)}` : ""} · {age(e.ageMin)}
              {e.component ? ` · ${e.component}` : ""}{e.page ? ` · ${e.page}` : ""}{e.round !== undefined ? ` · round ${e.round}` : ""}
            </div>
          </div>
        </div>
        {e.unpublished?.map((w) => (
          <p key={w.worktree} className="mt-2 rounded-md border border-tone-warn/40 px-3 py-2 text-xs text-tone-warn" role="status" data-testid="unpublished">
            Trabalho só nesta máquina em <span className="font-mono">{w.worktree}</span>: {unpublishedText(w)}
          </p>
        ))}
        <Chat e={e} chat={chat} failed={failed} />
        {e.role !== "system" && <Send e={e} model={model} onSent={reload} />}
      </div>
      <aside className="min-h-0 overflow-auto rounded-lg border border-border p-3" aria-label={S.sessions.timeline(e.timeline.length)}>
        <h4 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">{S.sessions.timeline(e.timeline.length)}</h4>
        {hidden.length > 0 && <p className="mb-2 text-xs text-muted-foreground">{hidden.map(([t, n]) => S.sessions.hidden(n, t)).join(" · ")}</p>}
        {rows.length ? (
          <ol className="space-y-1.5 text-xs">
            {[...rows].reverse().map((r) => (
              <li key={r.key}>
                <div className="flex gap-2 text-muted-foreground">
                  <span className="font-mono">{hhmm(r.ts)}</span>
                  <span className="truncate font-mono">{r.type}</span>
                  {r.result && <span className={`ml-auto ${r.result.ok ? "text-tone-ok" : "text-tone-bad"}`}>{r.result.text}</span>}
                </div>
                <div className="break-words">{r.what}{r.n > 1 ? ` ×${r.n}` : ""}</div>
              </li>
            ))}
          </ol>
        ) : (
          <Empty>{S.sessions.noTimeline}</Empty>
        )}
      </aside>
    </div>
  );
}

/** The session's conversation from its transcript; polled while the session runs. */
/** One session's conversation with its composer, without the events column: the chat drawer. */
export function ChatPane({ e }: { e: Entry }) {
  const { chat, failed, reload } = useChat(e);
  return (
    <div className="flex min-h-0 flex-1 flex-col px-4 pb-4">
      <Chat e={e} chat={chat} failed={failed} />
      <Send e={e} model={chat?.models.at(-1)} onSent={reload} />
    </div>
  );
}

function useChat(e: Entry): { chat: SessionChat | null | undefined; failed: boolean; reload: () => void } {
  const [chat, setChat] = useState<SessionChat | null | undefined>(undefined);
  const [failed, setFailed] = useState(false);
  const [tick, setTick] = useState(0);
  // A message waiting for the session keeps the poll on even when the session looks idle: the
  // reply (and the "delivered" mark) is what the owner is watching for.
  const waiting = !!chat?.items.some((i) => i.owner && !i.owner.delivered);
  useEffect(() => {
    // No reset here: Detail is keyed on the session, so switching sessions remounts with fresh
    // state, and a reset on e.state (running → finished) would drop a loaded conversation.
    let live = true;
    const load = async () => {
      const c = await loadChat(e.key);
      if (!live) return;
      // null is any failed request (HTTP, network, timeout). One bad poll must not wipe the
      // conversation already on screen: keep it and say the refresh failed.
      setFailed(c === null);
      setChat((prev) => c ?? prev ?? null);
    };
    void load();
    if (e.state !== "running" && !waiting && !tick) return () => { live = false; };
    const t = setInterval(load, 4000);
    return () => { live = false; clearInterval(t); };
  }, [e.key, e.state, waiting, tick]);
  return { chat, failed, reload: () => setTick((n) => n + 1) };
}

function Chat({ e, chat, failed }: { e: Entry; chat: SessionChat | null | undefined; failed: boolean }) {
  const end = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const n = chat?.items.length ?? 0;
  // Keyed on the last item, not the count: the server caps the window at 400, so on a long
  // transcript the count stops changing while new messages keep arriving.
  const last = chat?.items.at(-1)?.id;
  // Follow new messages only while the reader is at the bottom; scrolling up to read stays put.
  useEffect(() => {
    if (stick.current) end.current?.scrollIntoView({ block: "end" });
  }, [last]);

  const body =
    chat === undefined ? <p className="text-sm text-muted-foreground">{S.sessions.chatLoading}</p>
    : chat === null ? <Empty>{source().kind === "http" ? S.sessions.chatFailed : S.sessions.chatReason.unavailable}</Empty>
    : !chat.path && !n ? <Empty>{S.sessions.chatReason[chat.reason ?? "no-transcript"] ?? S.sessions.noTranscript}</Empty>
    : !n ? <Empty>{S.sessions.chatEmpty}</Empty>
    : (
      <ol className="mx-auto max-w-3xl space-y-4">
        {failed && <li className="text-center text-xs text-tone-bad">{S.sessions.chatStale}</li>}
        {chat.truncated && <li className="text-center text-xs text-muted-foreground">{S.sessions.chatTruncated}</li>}
        {turns(chat.items).map((t, i, all) =>
          t.kind === "tools" ? (
            <Tools key={t.items[0]?.id} items={t.items} live={e.state === "running" && i === all.length - 1} />
          ) : (
            <Said key={t.item.id} m={t.item} switched={t.switched} />
          ),
        )}
      </ol>
    );
  return (
    <div
      className="min-h-0 flex-1 overflow-auto py-3"
      onScroll={(x) => {
        const el = x.currentTarget;
        stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
      }}
    >
      {body}
      <div ref={end} />
    </div>
  );
}

/**
 * The transcript as turns, the way Conductor shows a session: what was said is prose, and every run
 * of tool calls between two messages folds into one "N tools" line. A session is mostly tool calls,
 * and one row each buried the few lines of text that say what is going on.
 */
type Turn = { kind: "tools"; items: ChatItem[] } | { kind: "said"; item: ChatItem; switched: boolean };
export function turns(items: ChatItem[]): Turn[] {
  const out: Turn[] = [];
  let model: string | undefined;
  for (const m of items) {
    if (m.kind === "tool" || m.kind === "error" || m.kind === "meta") {
      const last = out.at(-1);
      if (last?.kind === "tools") last.items.push(m);
      else out.push({ kind: "tools", items: [m] });
      continue;
    }
    // The model is named on a reply only where it changed: the header says the current one.
    out.push({ kind: "said", item: m, switched: !!m.model && !!model && m.model !== model });
    if (m.model) model = m.model;
  }
  return out;
}

export function Tools({ items, live }: { items: ChatItem[]; live: boolean }) {
  const errors = items.filter((m) => m.kind === "error").length;
  const calls = items.filter((m) => m.kind === "tool").length;
  // The last group of a running session stays open: it is what the agent is doing right now.
  return (
    <li>
      <details open={live || undefined} className="group">
        <summary className="flex cursor-pointer list-none items-center gap-2 text-sm text-muted-foreground hover:text-foreground">
          <span aria-hidden className="shrink-0 transition-transform group-open:rotate-90">›</span>
          <span className="shrink-0 whitespace-nowrap">{S.sessions.tools(calls)}</span>
          {errors > 0 && <span className="shrink-0 whitespace-nowrap text-tone-bad">· {S.sessions.toolErrors(errors)}</span>}
          {!live && <span className="truncate font-mono text-xs">{items.findLast((m) => m.kind === "tool")?.text}</span>}
        </summary>
        <ul className="mt-2 space-y-1 border-l border-border pl-4">
          {items.map((m) =>
            m.kind === "meta" ? (
              <li key={m.id} className="text-xs text-muted-foreground">
                <details>
                  <summary className="cursor-pointer">{S.sessions.meta} · {m.ts ? hhmm(m.ts) : ""}</summary>
                  <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap rounded-md bg-muted p-2">{m.text}</pre>
                </details>
              </li>
            ) : (
              <li key={m.id} className={`truncate font-mono text-xs ${m.kind === "error" ? "text-tone-bad" : "text-muted-foreground"}`} title={m.text}>{m.text}</li>
            ),
          )}
        </ul>
      </details>
    </li>
  );
}

export function Said({ m, switched }: { m: ChatItem; switched: boolean }) {
  const at = m.ts ? hhmm(m.ts) : "";
  // What was asked sits in a block; what the agent says is plain prose, full width.
  if (m.owner)
    return (
      <li className="ml-auto w-fit max-w-[85%] rounded-xl bg-muted px-4 py-3 text-sm">
        <div className="whitespace-pre-wrap break-words">{m.text}</div>
        <div className="mt-1 text-right text-[10px] text-muted-foreground">
          {S.sessions.you} · {at} · {m.owner.delivered ? S.sessions.delivered : S.sessions.waiting}
        </div>
      </li>
    );
  if (m.kind !== "assistant")
    return (
      <li className="rounded-xl bg-muted px-4 py-3 text-sm">
        <div className="whitespace-pre-wrap break-words">{m.text}</div>
      </li>
    );
  return (
    <li className="text-sm leading-relaxed">
      <Md text={m.text} />
      <div className="mt-1 text-[10px] text-muted-foreground" title={m.model}>
        {switched && m.model ? <span className="mr-1 font-mono text-brand">→ {modelName(m.model)}</span> : null}
        {at}
      </div>
    </li>
  );
}

/** Through TASK_ADD, the hub's one task write: an inbox line the orchestrator reads every turn. */
function Send({ e, model, onSent }: { e: Entry; model?: string; onSent: () => void }) {
  const [text, setText] = useState("");
  const [out, setOut] = useState<string | null>(null);
  const toOrch = e.role === "orchestrator";
  const send = async () => {
    // A chat line to THIS session: the orchestrator relays it verbatim (SendMessage), never makes
    // a card of it. It used to be an inbox task, so every message became work on the board.
    const r = await addTask({ text, kind: "message", to: toOrch ? "orchestrator" : e.key, ...(e.page ? { page: e.page } : {}) });
    if ("error" in r) return setOut(r.error);
    // The message itself shows in the conversation (with its delivered mark); only a session that
    // could not be woken needs saying here.
    setOut(r.wake === "not-idle:dialog" || r.wake === "send-failed" ? S.sessions.notWoken : null);
    setText("");
    onSent();
  };
  if (readOnly()) return <div className="mx-auto w-full max-w-3xl pt-3"><ReadOnlyNote /></div>;
  const cmd = `parity task add ${JSON.stringify(text || "…")} --to ${toOrch ? "orchestrator" : e.key}`;
  return (
    <div className="mx-auto w-full max-w-3xl pt-3">
      <div className="rounded-2xl border border-border bg-card p-3 focus-within:border-foreground/30">
        <textarea
          value={text}
          onChange={(x) => setText(x.target.value)}
          onKeyDown={(x) => {
            if (x.key === "Enter" && !x.shiftKey && text.trim()) {
              x.preventDefault();
              void send();
            }
          }}
          rows={2}
          aria-label={S.sessions.send}
          placeholder={`${S.sessions.to(toOrch ? agentName("orchestrator") : agentName(e.agent))} — ${toOrch ? S.sessions.toOrchHint : S.sessions.toAgentHint}`}
          className="w-full resize-none bg-transparent text-sm outline-none placeholder:text-muted-foreground"
        />
        <div className="mt-2 flex items-center gap-2 text-xs text-muted-foreground">
          {model && <span className="font-mono">{modelName(model)}</span>}
          {out && <span className="truncate">{out}</span>}
          <Button size="icon" className="ml-auto size-8 rounded-lg" disabled={!text.trim()} onClick={() => void send()} aria-label={S.sessions.send} title={S.sessions.send}>↑</Button>
        </div>
      </div>
      <div className="mt-1 text-xs text-muted-foreground" title={S.sessions.sendHint}>{S.sessions.copyCmd} <code className="break-all font-mono">{cmd}</code></div>
    </div>
  );
}
