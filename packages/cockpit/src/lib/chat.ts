/** What a session's conversation is made of, from the pages the hub sends. Pure; hub-sessions.tsx draws it. */
import type { ChatItem, SessionChat } from "../../../parity/src/hub/chat.ts";

export interface Conversation extends SessionChat {
  /** The item each older page was put in front of. A run of tools does not fold across it: the group that
   *  was already on screen would become another one, and close under the reader. */
  breaks: ReadonlySet<string>;
}

/** The newest page over what is already read, older pages included. */
export function withNewest(prev: Conversation | null | undefined, page: SessionChat): Conversation {
  const ids = new Set(page.items.map((i) => i.id));
  // Another transcript, or more new messages than a page holds: joining the two would hide a gap.
  // An owner's message proves nothing: it is in another file.
  const joins = prev?.path === page.path && prev?.items.some((i) => !i.owner && ids.has(i.id));
  if (!prev || !joins) return { ...page, breaks: new Set() };
  // ponytail: keeps all it has read until the session is closed; trim the top if a day-long one gets heavy.
  return { ...page, items: [...prev.items.filter((i) => !ids.has(i.id)), ...page.items], older: prev.older, truncated: prev.truncated, breaks: prev.breaks };
}

/** The page before `cursor` in front of what is read; dropped when the conversation has moved on meanwhile. */
export function withOlder(prev: Conversation, page: SessionChat, cursor: string): Conversation {
  if (prev.older !== cursor || page.path !== prev.path) return prev;
  const ids = new Set(prev.items.map((i) => i.id));
  const first = prev.items[0]?.id;
  return {
    ...prev,
    items: [...page.items.filter((i) => !ids.has(i.id)), ...prev.items],
    older: page.older,
    truncated: page.truncated,
    breaks: first ? new Set([...prev.breaks, first]) : prev.breaks,
  };
}

/** A line inside a run of tools. `call` without `result`: not answered yet. `result` without `call`: its
 *  call is not in what was read. Paired by `callId`, never by position. */
export type Row = { key: string; meta: ChatItem } | { key: string; meta?: undefined; call?: ChatItem; result?: ChatItem };
export type Turn = { kind: "tools"; key: string; rows: Row[] } | { kind: "said"; item: ChatItem; switched: boolean };

/**
 * The transcript as turns, the way Conductor shows a session: what was said is prose, and every run
 * of tool calls between two messages folds into one "N tools" line. A session is mostly tool calls,
 * and one row each buried the few lines of text that say what is going on.
 */
export function turns(items: ChatItem[], breaks: ReadonlySet<string> = new Set()): Turn[] {
  const results = new Map<string, ChatItem>();
  const calls = new Set<string>();
  for (const m of items) {
    if (!m.callId) continue;
    if (m.kind === "tool") calls.add(m.callId);
    else results.set(m.callId, m);
  }
  const out: Turn[] = [];
  let model: string | undefined;
  let group: Extract<Turn, { kind: "tools" }> | null = null;
  for (const m of items) {
    if (m.kind === "user" || m.kind === "assistant") {
      group = null;
      // The model is named on a reply only where it changed: the header says the current one.
      out.push({ kind: "said", item: m, switched: !!m.model && !!model && m.model !== model });
      if (m.model) model = m.model;
      continue;
    }
    if (!group || breaks.has(m.id)) {
      // Keyed on its first item even when that one is drawn elsewhere: a result whose call arrives with
      // an older page leaves this group, and the group must stay the one it was.
      group = { kind: "tools", key: m.id, rows: [] };
      out.push(group);
    }
    if (m.kind === "meta") group.rows.push({ key: m.id, meta: m });
    else if (m.kind === "tool") group.rows.push({ key: m.id, call: m, result: m.callId ? results.get(m.callId) : undefined });
    else if (!m.callId || !calls.has(m.callId)) group.rows.push({ key: m.id, result: m });
  }
  return out.filter((t) => t.kind === "said" || t.rows.length);
}
