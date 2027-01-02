import { Button } from "@ui/components/button.tsx";
/**
 * Who answers a message written in Sessões, and what became of it (parity's src/hub/session-ask.ts). Web only: the
 * MCP bundle has no hub chat to hand a question to, and no room for these words.
 *
 * A running agent gets the message after its next tool call and answers in its own conversation. Anything else — an
 * agent that ended, the migration itself, whose loop is the hub's code — is answered by the hub's chat, told which
 * session it is about, and the answer is shown under the question. When the chat cannot answer here, the box says so
 * before anything is sent.
 */
import { useEffect, useState } from "react";
import { type ChatItem, type SessionsView, addTask, base } from "../lib/hub.ts";
import { Md } from "../lib/md.tsx";
import { ASK, refusedText, taskLine, whenLine } from "../lib/session-words.ts";
import { adminSeed, asksAdminToken, hubFetch, readOnly } from "../lib/session.ts";
import { agentName } from "./agent-avatar.tsx";
import { ReadOnlyNote } from "./hub-parts.tsx";
import { SessionShots } from "./hub-card-shots.tsx";
import { SessionLead } from "./hub-session-lead.tsx";
import { eventLabel, eventWords } from "../lib/event-words.ts";
import type { Kit } from "./hub-sessions.tsx";

type Entry = SessionsView["groups"][number]["entries"][number];

/** Whether the hub's chat can take a question from this page: null while reading, else the refusal or "". */
function useChatOpen(admin: string): string | null {
  const [why, setWhy] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void (async () => {
      const r = await hubFetch("/api/chat").catch(() => null);
      const b = ((await r?.json().catch(() => null)) ?? {}) as {
        canSend?: boolean;
        error?: string;
      };
      if (!live) return;
      // The hub says why it is off (several organizations, a person who does not operate it); without a reason, the token.
      setWhy(
        !r
          ? ASK.chatUnreachable
          : !r.ok
            ? (b.error ?? ASK.chatOff)
            : !b.canSend || !admin
              ? ASK.needsAdmin
              : "",
      );
    })();
    return () => {
      live = false;
    };
  }, [admin]);
  return why;
}

async function askHub(
  admin: string,
  body: { key: string; text: string } | { retry: string },
): Promise<string | null> {
  try {
    const r = await hubFetch(`${base()}/api/sessions/ask`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(admin && admin !== "session" ? { "x-parity-admin": admin } : {}),
      },
      body: JSON.stringify(body),
    });
    if (r.ok) return null;
    const b = (await r.json().catch(() => ({}))) as { error?: string; code?: string };
    return (b.code && ASK.refused[b.code]) ?? b.error ?? `HTTP ${r.status}`;
  } catch (e) {
    return (e as Error).message;
  }
}

/** Does this session read what is sent to it now? Only a running agent does; the migration's loop is code. */
const reads = (e: Entry) =>
  e.state === "running" && e.role !== "orchestrator" && e.role !== "system";

// The tab's admin token, where the hub chat's own page keeps it (hub-general-chat.tsx).
const KEY = "parity-admin";
/** The token the page was given, or the one typed here or in the hub chat during this tab. */
const tokenOf = (admin: string) => admin || adminSeed(sessionStorage.getItem(KEY) ?? "");

function Composer({
  e,
  onSent,
  admin: given,
}: { e: Entry; model?: string; onSent: () => void; admin: string }) {
  const [admin, setAdmin] = useState(() => tokenOf(given));
  const [typed, setTyped] = useState("");
  const [text, setText] = useState("");
  const [out, setOut] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const direct = reads(e);
  const closed = useChatOpen(admin);
  if (readOnly())
    return (
      <div className="mx-auto w-full max-w-3xl pt-3">
        <ReadOnlyNote />
      </div>
    );
  const who = e.role === "orchestrator" ? ASK.theMigration : agentName(e.agent);
  // Refused before anything is written: a box that takes the text and lets it sit is the bug this replaces.
  if (!direct && closed)
    return (
      <div
        className="mx-auto w-full max-w-3xl pt-3 text-sm text-muted-foreground"
        data-testid="ask-closed"
      >
        <p>{ASK.cannotAsk(who, closed)}</p>
        {/* Without sign-in the token is typed, as in the hub chat: the only thing missing may be that. */}
        {closed === ASK.needsAdmin && asksAdminToken() && (
          <form
            className="mt-2 flex gap-2"
            onSubmit={(x) => {
              x.preventDefault();
              sessionStorage.setItem(KEY, typed.trim());
              setAdmin(typed.trim());
            }}
          >
            <input
              type="password"
              value={typed}
              onChange={(x) => setTyped(x.target.value)}
              placeholder={ASK.token}
              aria-label={ASK.token}
              className="min-w-0 flex-1 rounded-md border border-border bg-transparent px-2 py-1 text-xs"
            />
            <Button size="sm" variant="outline" type="submit" disabled={!typed.trim()}>
              {ASK.useToken}
            </Button>
          </form>
        )}
      </div>
    );
  const send = async () => {
    const t = text.trim();
    if (!t || busy) return;
    setBusy(true);
    const err = direct
      ? await addTask({
          text: t,
          kind: "message",
          to: e.key,
          ...(e.page ? { page: e.page } : {}),
        }).then((r) => ("error" in r ? r.error : null))
      : await askHub(admin, { key: e.key, text: t });
    setBusy(false);
    setOut(err);
    if (err) return;
    setText("");
    onSent();
  };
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
          aria-label={ASK.send}
          placeholder={direct ? ASK.toAgent(who) : ASK.toHub(who)}
          className="w-full resize-none bg-transparent text-sm outline-none placeholder:text-muted-foreground"
        />
        <div className="mt-2 flex items-center gap-2 text-xs text-muted-foreground">
          <span data-testid="ask-who">{direct ? ASK.directNote(who) : ASK.hubNote(who)}</span>
          <Button
            size="icon"
            className="ml-auto size-8 shrink-0 rounded-lg"
            disabled={!text.trim() || busy || closed === null}
            onClick={() => void send()}
            aria-label={ASK.send}
            title={ASK.send}
          >
            ↑
          </Button>
        </div>
      </div>
      {out && (
        <p role="alert" className="mt-1 text-xs text-tone-bad">
          {out}
        </p>
      )}
    </div>
  );
}

/** Under an owner's message: whether anyone got it, and the hub chat's answer when it was asked. */
function OwnerFoot({
  m,
  onAsked,
  admin: given,
}: { m: ChatItem; onAsked: () => void; admin: string }) {
  const admin = tokenOf(given);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const o = m.owner;
  if (!o) return null;
  const again = async () => {
    setBusy(true);
    const e = await askHub(admin, { retry: m.id.replace(/^owner:/, "") });
    setBusy(false);
    setErr(e);
    if (!e) onAsked();
  };
  const button = (label: string) =>
    admin && !readOnly() ? (
      <Button
        size="sm"
        variant="outline"
        className="mt-2 h-7 text-xs"
        disabled={busy}
        onClick={() => void again()}
      >
        {label}
      </Button>
    ) : null;
  const a = o.answer;
  return (
    <div
      className="mt-1 text-right text-[11px]"
      data-testid="owner-foot"
      data-state={o.state ?? (o.delivered ? "delivered" : "waiting")}
    >
      {o.state === "unanswered" ? (
        <div className="text-left">
          <span className="text-tone-warn">{ASK.unanswered}</span>
          <div>{button(ASK.askHub)}</div>
        </div>
      ) : o.state === "hub" && a ? (
        <div className="mt-2 rounded-lg border border-border bg-background px-3 py-2 text-left text-sm">
          <div className="mb-1 text-[11px] text-muted-foreground">
            {a.state === "answering" ? ASK.answering : a.state === "failed" ? "" : ASK.answeredBy}
          </div>
          {a.items.map((i) => (
            <Md key={i.id} text={i.text} />
          ))}
          {a.state === "failed" && (
            <>
              <span className="text-tone-bad">{ASK.failed}</span>
              <div>{button(ASK.askAgain)}</div>
            </>
          )}
        </div>
      ) : (
        <span className="text-muted-foreground">
          {o.state === "delivered" || o.delivered ? ASK.delivered : ASK.waiting}
        </span>
      )}
      {err && (
        <p role="alert" className="text-left text-tone-bad">
          {err}
        </p>
      )}
    </div>
  );
}

/** The web's half of the Sessões screen; make it once per admin token (`useMemo`), or every render remounts it. */
export function askKit(admin: string): Kit {
  return {
    Composer: (p) => <Composer {...p} admin={admin} />,
    // What the agent said it did, then the picture the hub took of its component when it ended.
    Lead: (p) => (
      <>
        <SessionLead {...p} />
        <SessionShots {...p} />
      </>
    ),
    Task: taskLine,
    Words: eventWords,
    Label: eventLabel,
    When: (e) => whenLine(e),
    OwnerFoot: (p) => <OwnerFoot {...p} admin={admin} />,
    // What the agent tried and was told no to, or did not find, in a sentence; the raw text is one click away.
    Refused: ({ call, result, went }) =>
      result.refusal ? (
        <div className="whitespace-normal font-sans" data-testid="refused">
          {refusedText(result.refusal, call?.text, went)}
        </div>
      ) : null,
  };
}
