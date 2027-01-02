/**
 * Sessions: the agents of the run, grouped by role on the left; the chosen one's conversation (read
 * from its transcript, src/hub/chat.ts) with a composer under it, and its own events beside it. The hub folds the list (`/api/sessions`, src/hub/sessions.ts); this only draws it.
 *
 * "Nothing running" (no subagent in flight, the list has history) and "nothing ever ran" (the list
 * is empty) are different screens on purpose: the first is a run between dispatches, the second a
 * run that has not started its agents, and neither may look like the other. A list or a conversation
 * that could not be read is a third one, and says so.
 */
import { type ReactNode, createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { Button } from "@ui/components/button.tsx";
import { readOnly } from "../lib/session.ts";
import { type ChatItem, type HubEvent, type SessionCall, type SessionsView, type StreamStatus, addTask, loadCall, loadChat, loadOlderChat } from "../lib/hub.ts";
import { type Conversation, type Row as ToolRow, turns, withNewest, withOlder } from "../lib/chat.ts";
import type { Row as EventRow } from "../lib/activity.ts";
import { text } from "../lib/url-state.ts";
import { useUrlState } from "../lib/use-url-state.ts";
import { Md } from "../lib/md.tsx";
import { S } from "../lib/strings.ts";
import { AgentAvatar, agentName } from "./agent-avatar.tsx";
import { activityRows } from "./hub-activity.tsx";
import { Empty, ReadOnlyNote, Skeleton, StatusChip, StatusDot } from "./hub-parts.tsx";
import { lostText, unpublishedText } from "../lib/time.ts";

const DOT: Record<string, string> = { running: "running", halted: "paused", lost: "stopped", finished: "idle", failed: "stopped", aborted: "paused" };
/** The entry of a run the hub's code drives is the migration itself, not the persona of an agent (sessions.ts's `loop`). */
const nameOf = (e: Entry) => (e.loop ? S.sessions.theRun : agentName(e.agent));
/** A session that ended and said it failed is not one that ended: it never reads "terminou". */
const stateOf = (e: { state: string; ok?: boolean; aborted?: boolean }) => (e.state === "finished" && e.aborted ? "aborted" : e.state === "finished" && e.ok === false ? "failed" : e.state);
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

/** @param failed the last read of the list failed; `data` is what an earlier one brought, if any
 *  @param beat the caller's own polling, counted: with it the conversation is read on each beat and sets no timer
 *  @param start the session and the call a link asked for; in the browser they are in the address */
export function SessionsScreen({ data, failed, stream, runStatus, beat, start }: { data: SessionsView | null; failed: boolean; stream: StreamStatus | null; runStatus: string; beat?: number; start?: { session: string; call: string } }) {
  const entries = data?.groups.flatMap((g) => g.entries) ?? [];
  // The picked session is `?session=<key>`: a link can point at one agent's conversation. A key the
  // list no longer has falls through to the default below.
  const [pick, setKey] = useUrlState("session", text, start?.session);
  const [call, setCall] = useUrlState("call", text, start?.call);
  const setPick = (key: string) => {
    setKey(key);
    setCall("");
  };
  // Open on who is working now, else on the last agent that did: the migration's own entry is first in the list, but it
  // is rarely what someone opening this screen came to read.
  const agents = entries.filter((e) => e.role !== "orchestrator" && e.role !== "system");
  const sel = entries.find((e) => e.key === pick) ?? agents.find((e) => e.state === "running") ?? agents.sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0] ?? entries[0];
  // The migration's own entry runs for as long as the run does: it is listed in its group, not as work in flight.
  const running = entries.filter((e) => e.state === "running" && e.role !== "orchestrator");
  const [open, setOpen] = useState<Set<string>>(new Set());

  return (
    <div className="grid min-h-0 flex-1 grid-cols-1 grid-rows-[auto_minmax(0,1fr)] lg:grid-cols-[18rem_1fr] lg:grid-rows-1">
      <aside className="max-h-44 min-h-0 overflow-auto border-b border-border p-3 lg:max-h-none lg:border-r lg:border-b-0" aria-label={S.nav.sessions}>
        <div className="mb-3 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <StreamPill status={stream} />
        </div>
        {data && failed && <p role="status" className="mb-3 text-xs text-tone-bad">{S.sessions.listStale}</p>}
        {!data ? (
          failed ? <Empty>{S.sessions.listFailed}</Empty> : <Skeleton className="h-40" />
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
              const done = g.entries.filter((e) => e.state !== "running" || e.role === "orchestrator");
              if (!done.length) return null;
              const all = open.has(g.role);
              const shown = all ? done : done.slice(0, FOLD);
              return (
                <div key={g.role} className="mb-3">
                  <h4 className="mb-1 px-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">{S.sessions.role[g.entries[0]?.loop ? "loop" : g.role] ?? g.role} · {done.length}</h4>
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
      <section className="min-h-0 overflow-auto p-4 xl:overflow-hidden">{/* The call is of the picked session: with that one off the list, no other may stand in for it. */}
        {call && data && sel?.key !== pick ? (
          <>
            <p className="text-sm text-muted-foreground">{S.approvals.gone}</p>
            <AskedStep key={call} session={pick} call={call} running={false} onClose={() => setCall("")} />
          </>
        ) : sel ? <Detail key={sel.key} e={sel} beat={beat} step={call && sel.key === pick ? <AskedStep key={call} session={pick} call={call} running={sel.state === "running"} onClose={() => setCall("")} /> : null} /> : <Empty>{data && entries.length ? S.sessions.pick : ""}</Empty>}</section>
    </div>
  );
}

type Entry = SessionsView["groups"][number]["entries"][number];

/**
 * What only the browser hub adds to this screen (App.tsx provides it): the composer that knows who will read a
 * message, and what became of one. The MCP bundle is at its size budget, so the words live in the web-only module.
 */
export interface Kit {
  Composer?: (p: { e: Entry; model?: string; onSent: () => void }) => ReactNode;
  OwnerFoot?: (p: { m: ChatItem; onAsked: () => void }) => ReactNode;
  /** A refused or not-found call in a sentence; `went`: the session did something after it. */
  Refused?: (p: { call?: ChatItem; result: ChatItem; went: boolean }) => ReactNode;
  /** Under the session's header: what it is doing or did, in words. */
  Lead?: (p: { e: Entry }) => ReactNode;
  /** The task in a line a person reads, instead of the start of the agent's prompt. */
  Task?: (e: Entry) => string;
  /** How long it took and when it ended, said apart. */
  When?: (e: Entry) => string;
  /** The events beside the session in the Atividade screen's plain words (event-words.ts). */
  Words?: (all: HubEvent[]) => (e: HubEvent) => Partial<EventRow> | null;
  Label?: (type: string) => string;
}
export const SessionKit = createContext<Kit>({});

/** Finished sessions shown per role before "show more": the latest few say what the role did. */
const FOLD = 3;

function Row({ e, sel, onPick, role }: { e: Entry; sel: Entry | undefined; onPick: (k: string) => void; role?: boolean }) {
  const { Task, When } = useContext(SessionKit);
  return (
    <button
      type="button"
      onClick={() => onPick(e.key)}
      aria-current={sel?.key === e.key ? "true" : undefined}
      className="flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-left hover:bg-accent aria-[current=true]:bg-accent"
    >
      <span className="mt-1.5"><StatusDot status={DOT[stateOf(e)] ?? "idle"} size="size-2" /></span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm">{nameOf(e)}{role ? <span className="text-xs text-muted-foreground"> · {S.sessions.role[e.role] ?? e.role}</span> : null}</span>
        <span className="block truncate text-xs text-muted-foreground">{Task ? Task(e) : e.task || "—"}</span>
        <span className="block text-xs text-muted-foreground">{e.state === "lost" ? lostText(e.halt) : When ? When(e) : `${S.sessions.state[stateOf(e)]} · ${age(e.ageMin)}`}{e.machine ? ` · no computador ${e.machine}` : ""}</span>
        {e.unpublished?.map((w) => <span key={w.worktree} className="block text-xs text-tone-warn">{unpublishedText(w)}</span>)}
      </span>
    </button>
  );
}

/** The chosen session: its conversation with the composer under it, its events beside it. */
function Detail({ e, beat, step }: { e: Entry; beat?: number; step?: ReactNode }) {
  const { Lead, Task, When, Words, Label } = useContext(SessionKit);
  const { reload, ...conversation } = useChat(e, beat);
  const { chat } = conversation;
  const models = chat?.models ?? [];
  const model = models.at(-1);
  // With the plain words, the state writes are noise here as in Atividade; without them, everything shows as before.
  const rows = activityRows(e.timeline, !Words, Words?.(e.timeline));
  const hidden = Object.entries(e.hidden ?? {});
  return (
    <div className="grid h-full min-h-0 grid-cols-1 gap-4 xl:grid-cols-[1fr_22rem]">
      <div className="flex min-h-[60vh] min-w-0 flex-col xl:min-h-0">
        <div className="flex items-center gap-3 border-b border-border pb-3">
          <AgentAvatar agent={e.loop ? "hub" : e.agent} />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-x-2 font-semibold">
              {nameOf(e)}
              <span className="text-xs font-normal text-muted-foreground">{e.state === "lost" ? lostText(e.halt) : S.sessions.state[stateOf(e)]}</span>
              {model && (
                <span className="rounded-full border border-border px-2 py-0.5 font-mono text-xs font-normal text-muted-foreground" title={`${S.sessions.model}: ${models.join(" → ")}`}>
                  {modelName(model)}{models.length > 1 ? ` · ${S.sessions.modelsUsed(models.length)}` : ""}
                </span>
              )}
            </div>
            <div className="truncate text-sm text-muted-foreground">{Task ? Task(e) : e.task || "—"}</div>
            <div className="text-xs text-muted-foreground">
              {hhmm(e.startedAt)}{e.stoppedAt ? ` → ${hhmm(e.stoppedAt)}` : ""} · {When ? When(e) : age(e.ageMin)}
              {e.machine ? ` · no computador ${e.machine}` : ""}{e.component ? ` · ${e.component}` : ""}{e.page ? ` · ${e.page}` : ""}{e.round !== undefined ? ` · rodada ${e.round}` : ""}
            </div>
          </div>
        </div>
        {Lead && <Lead e={e} />}
        {stateOf(e) === "failed" && e.reason && <p className="mt-2 text-sm text-tone-bad" role="status">{S.sessions.stopped} {e.reason}</p>}
        {e.unpublished?.map((w) => (
          <p key={w.worktree} className="mt-2 rounded-md border border-tone-warn/40 px-3 py-2 text-xs text-tone-warn" role="status" data-testid="unpublished">
            Trabalho só nesta máquina em <span className="font-mono">{w.worktree}</span>: {unpublishedText(w)}
          </p>
        ))}
        {step}
        <Chat e={e} {...conversation} onAsked={reload} />
        {e.role !== "system" && <Composer e={e} model={model} onSent={reload} />}
      </div>
      <aside className="min-h-40 overflow-auto rounded-lg xl:min-h-0 border border-border p-3" aria-label={S.sessions.timeline(e.timeline.length)}>
        <h4 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">{S.sessions.timeline(e.timeline.length)}</h4>
        {hidden.length > 0 && <p className="mb-2 text-xs text-muted-foreground">{hidden.map(([t, n]) => S.sessions.hidden(n, t)).join(" · ")}</p>}
        {rows.length ? (
          <ol className="space-y-1.5 text-xs">
            {[...rows].reverse().map((r) => (
              <li key={r.key}>
                <div className="flex gap-2 text-muted-foreground">
                  <span className="font-mono">{hhmm(r.ts)}</span>
                  <span className="truncate font-mono">{Label ? Label(r.type) : r.type}</span>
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

function Composer(p: { e: Entry; model?: string; onSent: () => void }) {
  const { Composer: C } = useContext(SessionKit);
  return C ? <C {...p} /> : <Send {...p} />;
}

/** One session's conversation with its composer, without the events column: the chat drawer. */
export function ChatPane({ e }: { e: Entry }) {
  const { reload, ...conversation } = useChat(e);
  return (
    <div className="flex min-h-0 flex-1 flex-col px-4 pb-4">
      <Chat e={e} {...conversation} onAsked={reload} />
      <Composer e={e} model={conversation.chat?.models.at(-1)} onSent={reload} />
    </div>
  );
}

interface Reading {
  /** undefined = not read yet; null = could not be read. */
  chat: Conversation | null | undefined;
  /** The last refresh failed. */
  failed: boolean;
  retry: () => void;
  /** Reads the page before the first item. `place` runs the change, so the caller can keep the reader where they are. */
  loadOlder: (place: (change: () => void) => void) => Promise<void>;
  /** `moved`: the cursor no longer belongs to this conversation; `newest` starts again from its last page. */
  olderState: "idle" | "loading" | "failed" | "moved";
  newest: () => void;
}

/** The session's conversation from its transcript; read again while the session runs. */
function useChat(e: Entry, beat?: number): Reading & { reload: () => void } {
  const [chat, setChat] = useState<Conversation | null | undefined>(undefined);
  const [failed, setFailed] = useState(false);
  const [olderState, setOlderState] = useState<Reading["olderState"]>("idle");
  const [tick, setTick] = useState(0);
  // A message waiting for the session keeps the poll on even when the session looks idle: the
  // reply (and the "delivered" mark) is what the owner is watching for.
  const waiting = !!chat?.items.some((i) => i.owner && (i.owner.state ? i.owner.state === "waiting" || i.owner.answer?.state === "answering" : !i.owner.delivered));
  const active = e.state === "running" || waiting || tick > 0;
  const asked = useRef(0);
  const shown = useRef(0);
  const load = useCallback(async (fresh = false) => {
    const mine = ++asked.current;
    const c = await loadChat(e.key);
    // Late, and a newer answer is already on screen. An answer slower than the beat still counts:
    // dropping it because another read has started would leave a slow host with nothing, ever.
    if (mine < shown.current) return;
    shown.current = mine;
    // null is any failed request (HTTP, network, timeout). One bad poll must not wipe the
    // conversation already on screen: keep it and say the refresh failed.
    setFailed(c === null);
    setChat((prev) => (c ? withNewest(fresh ? null : prev, c) : (prev ?? null)));
  }, [e.key]);
  // No reset here: Detail is keyed on the session, so switching sessions remounts with fresh
  // state, and a reset on e.state (running → finished) would drop a loaded conversation.
  useEffect(() => void load(), [load, e.state, waiting, tick, active ? beat : undefined]);
  useEffect(() => {
    if (!active || beat !== undefined) return;
    const t = setInterval(() => void load(), 4000);
    return () => clearInterval(t);
  }, [load, active, beat !== undefined]);

  const cursor = chat?.older;
  const busy = useRef(false);
  // Another cursor is another page to ask for: what went wrong with the last one is over.
  useEffect(() => setOlderState("idle"), [cursor]);
  const loadOlder: Reading["loadOlder"] = async (place) => {
    if (!cursor || busy.current) return;
    busy.current = true;
    setOlderState("loading");
    const page = await loadOlderChat(e.key, cursor);
    busy.current = false;
    if (page === "moved") return setOlderState("moved");
    place(() => {
      // `path: null` is an answer without a transcript: not the beginning of this one.
      setOlderState(page?.path ? "idle" : "failed");
      if (page?.path) setChat((prev) => (prev ? withOlder(prev, page, cursor) : prev));
    });
  };
  return { chat, failed, retry: () => void load(), newest: () => void load(true), loadOlder, olderState, reload: () => setTick((n) => n + 1) };
}

function Chat({ e, chat, failed, retry, newest, loadOlder, olderState, onAsked }: Reading & { e: Entry; onAsked: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const atEnd = (el: HTMLElement) => el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  const n = chat?.items.length ?? 0;
  // Keyed on the last item, not the count: loading older ones changes the count and is not news.
  // An answer the hub's chat writes under the last message is news too.
  const last = `${chat?.items.at(-1)?.id}${chat?.items.at(-1)?.owner?.answer?.items.length}`;
  // Follow new messages only while the reader is at the bottom; scrolling up to read stays put.
  useEffect(() => {
    if (stick.current && box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [last]);

  // What is being read stays where it is: the first line in view is put back at the
  // same height after the change. The browser's own anchoring is off (`overflow-anchor`): Safari has none, and
  // the others do nothing at the very top, which is where this happens.
  const older = () =>
    void loadOlder((change) => {
      const el = box.current;
      if (!el) return change();
      const top = el.getBoundingClientRect().top;
      const seen = [...el.querySelectorAll("[data-line]")]
        .map((line) => ({ line, y: line.getBoundingClientRect() }))
        .filter(({ y }) => y.height > 0 && y.bottom > top)
        .map(({ line, y }) => ({ line, y: y.top }));
      flushSync(change);
      // A result whose call has just arrived leaves its line and goes into the call: something must close
      // that gap, and it is the little above it, not the text below.
      const held = seen[seen.findLastIndex(({ line }) => !line.isConnected) + 1];
      if (held) el.scrollTop += held.line.getBoundingClientRect().top - held.y;
    });

  const running = e.state === "running";
  const load = useCallback((id: string) => loadCall(e.key, id), [e.key]);
  const body =
    chat === undefined ? <p className="text-sm text-muted-foreground">{S.sessions.chatLoading}</p>
    : chat === null ? (
      <Empty>
        <p role="alert">{S.sessions.chatFailed}</p>
        <Button size="sm" variant="outline" className="mt-2" onClick={retry}>{S.sessions.retry}</Button>
      </Empty>
    )
    : !chat.path && !n ? <Empty>{S.sessions.chatReason[chat.reason ?? "no-transcript"] ?? S.sessions.noTranscript}</Empty>
    : !n && !chat.older ? <Empty>{S.sessions.chatEmpty}</Empty>
    : (
      <ol className="mx-auto max-w-3xl space-y-4">
        {chat.older && (
          <li className="text-center">
            <button type="button" onClick={olderState === "moved" ? newest : older} className={`text-xs hover:text-foreground ${olderState === "failed" || olderState === "moved" ? "text-tone-bad" : "text-muted-foreground"}`}>
              {olderState === "loading" ? S.sessions.olderLoading : olderState === "moved" ? S.sessions.olderMoved : olderState === "failed" ? S.sessions.olderFailed : S.sessions.older}
            </button>
          </li>
        )}
        {turns(chat.items, chat.breaks).map((t, i, all) =>
          t.kind === "tools" ? (
            <Tools key={t.key} rows={t.rows} live={running && i === all.length - 1} last={i === all.length - 1} running={running} load={load} />
          ) : (
            <Said key={t.item.id} m={t.item} switched={t.switched} onAsked={onAsked} />
          ),
        )}
      </ol>
    );
  return (
    <>
      <div
        ref={box}
        data-testid="chat"
        className="min-h-0 flex-1 overflow-auto py-3 [overflow-anchor:none]"
        onScroll={(x) => {
          stick.current = atEnd(x.currentTarget);
          // A failed page waits for the button: scrolling is not a reason to ask again and again.
          if (x.currentTarget.scrollTop < 200 && olderState === "idle") older();
        }}
        onClick={(x) => {
          // Opening something to read it stops the following, or the next message would push it away.
          const d = (x.target as Element).closest("summary")?.parentElement as HTMLDetailsElement | undefined;
          const el = x.currentTarget;
          if (d) requestAnimationFrame(() => { stick.current = !d.open && atEnd(el); });
        }}
      >
        {body}
      </div>
      {/* Under the scroller: a line that comes and goes above the text would move it. */}
      {failed && !!chat && <p role="status" className="py-1 text-center text-xs text-tone-bad">{S.sessions.chatStale}</p>}
    </>
  );
}

/** @param load reads one call in full; without it a call is only its line */
export function Tools({ rows, live, last, running, load }: { rows: ToolRow[]; live: boolean; last?: boolean; running: boolean; load?: (id: string) => Promise<SessionCall | null> }) {
  // Until the reader says otherwise, the last group of a running session is open (it is what the agent is
  // doing right now) and the others are not. A call opened inside keeps the group open when it stops being the last.
  const [chosen, setChosen] = useState<boolean | null>(null);
  const open = chosen ?? live;
  const keep = useCallback(() => setChosen(true), []);
  const lines = rows.filter((r) => !r.meta);
  const calls = lines.filter((r) => r.call).length;
  // A "no" from the policy or a file that is not there is not what went wrong: apart, and not in red.
  const errors = lines.filter((r) => r.result?.kind === "error" && !r.result.refusal).length;
  const refused = lines.filter((r) => r.result?.refusal).length;
  return (
    <li>
      <details open={open} className="group">
        <summary
          data-line
          onClick={(x) => {
            x.preventDefault();
            setChosen(!open);
          }}
          className="flex cursor-pointer list-none items-center gap-2 text-sm text-muted-foreground hover:text-foreground"
        >
          <span aria-hidden className="shrink-0 transition-transform group-open:rotate-90">›</span>
          <span className="shrink-0 whitespace-nowrap">{!calls && lines.length ? S.sessions.orphans(lines.length) : S.sessions.tools(calls)}</span>
          {errors > 0 && <span className="shrink-0 whitespace-nowrap text-tone-bad">· {S.sessions.toolErrors(errors)}</span>}
          {refused > 0 && <span className="shrink-0 whitespace-nowrap">· {S.sessions.refused(refused)}</span>}
          {!open && <span className="truncate font-mono text-xs">{lines.findLast((r) => r.call)?.call?.text}</span>}
        </summary>
        <ul className="mt-2 space-y-1 border-l border-border pl-4">
          {rows.map((r, k) =>
            r.meta ? (
              <li key={r.key} data-line className="text-xs text-muted-foreground">
                <details>
                  <summary className="cursor-pointer">{S.sessions.meta} · {r.meta.ts ? hhmm(r.meta.ts) : ""}</summary>
                  <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap rounded-md bg-muted p-2">{r.meta.text}</pre>
                </details>
              </li>
            ) : (
              <Call key={r.key} call={r.call} result={r.result} running={running} load={load} onOpen={keep} went={k < rows.length - 1 || !last} />
            ),
          )}
        </ul>
      </details>
    </li>
  );
}

/** The call an approval's link opens, wherever it is in the conversation. */
function AskedStep({ session, call, running, onClose }: { session: string; call: string; running: boolean; onClose: () => void }) {
  const load = useCallback((id: string) => loadCall(session, id), [session]);
  return (
    <section data-testid="asked-step" className="mt-3 max-h-80 shrink-0 overflow-auto rounded-lg border border-border p-3 text-xs">
      <div className="flex items-center gap-2">
        <h4 className="font-semibold">{S.approvals.asked}</h4>
        <button type="button" onClick={onClose} className="ml-auto text-muted-foreground hover:text-foreground">{S.approvals.close}</button>
      </div>
      <CallBody id={call} load={load} pending={running ? S.sessions.callPending : S.sessions.callNoResult} answered={false} />
    </section>
  );
}

/** One call's whole input and output. `answered`: its result arrived, which is worth another read. */
function CallBody({ id, load, pending, answered }: { id: string; load: (id: string) => Promise<SessionCall | null>; pending: string; answered: boolean }) {
  const [full, setFull] = useState<SessionCall | null | undefined>(undefined);
  const read = useCallback(async () => {
    const c = await load(id);
    setFull((prev) => c ?? prev ?? null);
  }, [id, load]);
  useEffect(() => void read(), [read, answered]);
  return (
    <div className="my-1 space-y-1 rounded-md bg-muted p-2 font-mono text-foreground">
      {full === undefined ? S.sessions.callLoading : full === null ? (
        <>
          <span role="alert" className="text-tone-bad">{S.sessions.callFailed}</span>{" "}
          <button type="button" className="underline" onClick={() => void read()}>{S.sessions.retry}</button>
        </>
      ) : (
        <>
          <Part title={S.sessions.callInput} text={full.input} none={S.sessions.orphanText} />
          <Part title={S.sessions.callOutput} text={full.output} none={pending} />
        </>
      )}
    </div>
  );
}

/** One tool call and its result, together. Opening it reads both in full. */
function Call({ call, result, running, load, onOpen, went }: { call?: ChatItem; result?: ChatItem; running: boolean; load?: (id: string) => Promise<SessionCall | null>; onOpen: () => void; went: boolean }) {
  const [open, setOpen] = useState(false);
  const { Refused } = useContext(SessionKit);
  const id = call?.callId ?? result?.callId;
  const pending = running ? S.sessions.callPending : S.sessions.callNoResult;
  const no = result?.refusal;
  const error = result?.kind === "error" && !no;
  const line = (
    <>
      <span className={`min-w-0 truncate ${error ? "text-tone-bad" : ""}`} title={call?.text}>{call ? call.text : S.sessions.orphan}</span>
      {/* A call the transcript gave no id cannot be told answered from not. */}
      {id && <span className={`ml-auto shrink-0 font-sans ${error ? "text-tone-bad" : no ? "" : result ? "text-tone-ok" : "text-tone-warn"}`}>{error ? S.sessions.callError : no ? S.sessions.callRefused : result ? S.sessions.callOk : pending}</span>}
    </>
  );
  return (
    <li data-line className="font-mono text-xs text-muted-foreground">
      {id && load ? (
        <details onToggle={(x) => { setOpen(x.currentTarget.open); if (x.currentTarget.open) onOpen(); }}>
          <summary className="flex cursor-pointer list-none gap-2 hover:text-foreground">{line}</summary>
          {open && <CallBody id={id} load={load} pending={pending} answered={!!result} />}
        </details>
      ) : (
        <div className="flex gap-2">{line}</div>
      )}
      {error && !open && <div className="truncate text-tone-bad" title={result.text}>{result.text}</div>}
      {no && !open && (Refused ? <Refused call={call} result={result} went={went} /> : <div className="truncate" title={result.text}>{result.text}</div>)}
    </li>
  );
}

function Part({ title, text, none }: { title: string; text: string | null; none: string }) {
  return (
    <section>
      <h5 className="font-sans text-muted-foreground">{title}</h5>
      {text ? <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-words">{text}</pre> : <p className="font-sans text-muted-foreground">{text === null ? none : S.sessions.callEmpty}</p>}
    </section>
  );
}

export function Said({ m, switched, onAsked }: { m: ChatItem; switched: boolean; onAsked?: () => void }) {
  const at = m.ts ? hhmm(m.ts) : "";
  const { OwnerFoot } = useContext(SessionKit);
  // What was asked sits in a block; what the agent says is plain prose, full width.
  if (m.owner)
    return (
      <li data-line className="ml-auto w-fit max-w-[85%] rounded-xl bg-muted px-4 py-3 text-sm">
        <div className="whitespace-pre-wrap break-words">{m.text}</div>
        <div className="mt-1 text-right text-[10px] text-muted-foreground">
          {S.sessions.you} · {at}{OwnerFoot ? "" : ` · ${m.owner.state === "unanswered" ? S.sessions.unanswered : m.owner.delivered ? S.sessions.delivered : S.sessions.waiting}`}
        </div>
        {OwnerFoot && <OwnerFoot m={m} onAsked={onAsked ?? (() => {})} />}
      </li>
    );
  if (m.kind !== "assistant")
    return (
      <li data-line className="rounded-xl bg-muted px-4 py-3 text-sm">
        <div className="whitespace-pre-wrap break-words">{m.text}</div>
      </li>
    );
  return (
    <li data-line className="text-sm leading-relaxed">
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
  // Nobody reads a message to a session that ended, nor to an orchestrator the hub's code stands in for (session-ask.ts).
  if (e.state !== "running" || toOrch) return <p className="mx-auto w-full max-w-3xl pt-3 text-sm text-muted-foreground">{S.sessions.noReader}</p>;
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
          placeholder={`${S.sessions.to(agentName(e.agent))} — ${S.sessions.toAgentHint}`}
          className="w-full resize-none bg-transparent text-sm outline-none placeholder:text-muted-foreground"
        />
        <div className="mt-2 flex items-center gap-2 text-xs text-muted-foreground">
          {model && <span className="font-mono">{modelName(model)}</span>}
          {out && <span className="truncate">{out}</span>}
          <Button size="icon" className="ml-auto size-8 rounded-lg" disabled={!text.trim()} onClick={() => void send()} aria-label={S.sessions.send} title={S.sessions.send}>↑</Button>
        </div>
      </div>
    </div>
  );
}
