/**
 * A session's conversation, for the Sessions screen: what the agent said, the tools it called, the
 * messages it got — read from the Claude Code transcript JSONL the hooks pointed at.
 *
 * Which file is whose:
 *  - the orchestrator is the session that dispatches, so its file is the `transcript` on the latest
 *    `agent-start` (PreToolUse runs in the parent);
 *  - a subagent's is `agentTranscript` on its `agent-stop` (SubagentStop), else
 *    `<session>/subagents/agent-<agentId>.jsonl` once an `agentId` is known, else — a foreground
 *    agent still running has none yet — the one unclaimed file that subagents dir gained after the
 *    dispatch. Never the dispatcher's own file: that reads as the subagent saying the orchestrator's
 *    words.
 *
 * The path comes from events.jsonl, never from the request, and is only read inside the Claude
 * projects dir: a hub reachable off-machine must not become a reader of any `.jsonl` a line names.
 */
import {
  closeSync,
  existsSync,
  openSync,
  readSync,
  readdirSync,
  realpathSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import type { MigrationEvent } from "../events.ts";
import type { InboxItem } from "../task/inbox.ts";
import { pairRuns } from "../timeline/compute.ts";

export interface ChatItem {
  /** Stable across polls (the transcript line's `uuid` + the block's place in it): the server sends a
   *  sliding window of the last items, so an index shifts on every poll and cannot be a key. A line
   *  with no `uuid` (Claude Code writes one on every turn) falls back to its timestamp + line number. */
  id: string;
  ts: string;
  /** `meta` is harness text in a user turn (hook context, reminders, slash-command echoes). */
  kind: "user" | "assistant" | "tool" | "error" | "meta";
  text: string;
  /** Assistant items: the model that wrote it, as the transcript records it (`message.model`). */
  model?: string;
  /** A message the owner sent from the hub chat (inbox.jsonl), not a transcript line: a mid-turn
   *  hand-over only reaches the transcript as harness context, which reads as `meta`. */
  owner?: { delivered: boolean };
}

export interface SessionChat {
  path: string | null;
  /** Why there is no conversation, when there is none. */
  reason?: string;
  items: ChatItem[];
  /** Only the tail of a long transcript was read. */
  truncated: boolean;
  /** Every model that answered in what was read, in order of first use; the last is the current one. */
  models: string[];
}

const TAIL_BYTES = 4 * 1024 * 1024;
const MAX_ITEMS = 400;
const CLIP = 4000;

const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
const expand = (p: string) => (p.startsWith("~") ? homedir() + p.slice(1) : p);
const clip = (s: string) => (s.length > CLIP ? `${s.slice(0, CLIP)}…` : s);
const projectsRoot = () =>
  join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), "projects");

/** The real file, only when it is a `.jsonl` under the Claude projects dir. */
function safe(p: string | undefined): string | null {
  if (!p) return null;
  try {
    const real = realpathSync(expand(p));
    const root = realpathSync(projectsRoot());
    return real.endsWith(".jsonl") && real.startsWith(root + sep) ? real : null;
  } catch {
    return null;
  }
}

/** Where `key`'s conversation is, or why it cannot be found. */
export function chatPath(
  events: MigrationEvent[],
  key: string,
): { path: string | null; reason?: string } {
  const starts = events.filter((e) => e.type === "agent-start");
  if (key === "orchestrator") {
    const t = str([...starts].reverse().find((e) => str(e.transcript))?.transcript);
    return t
      ? { path: safe(t), reason: safe(t) ? undefined : "unreadable" }
      : { path: null, reason: "no-dispatch" };
  }
  const run = pairRuns(events).runs.find((r) => r.key === key);
  if (!run) return { path: null, reason: "unknown" };
  const stop = [...events]
    .reverse()
    .find(
      (e) =>
        e.type === "agent-stop" &&
        ((run.id && e.id === run.id) || (run.agentId && e.agentId === run.agentId)),
    );
  const own = safe(str(stop?.agentTranscript));
  if (own) return { path: own };
  const parent = safe(str(starts.find((e) => e.id === run.id)?.transcript));
  if (!parent) return { path: null, reason: "no-transcript" };
  const dir = join(dirname(parent), basename(parent, ".jsonl"), "subagents");
  if (run.agentId) {
    const p = safe(join(dir, `agent-${run.agentId}.jsonl`));
    return p ? { path: p } : { path: null, reason: "no-transcript" };
  }
  // A run that ended with no agentId never became an agent (denied, failed, orphaned): whatever the
  // dir gained since belongs to a later dispatch, and showing it here is one agent speaking as another.
  if (run.stopMs !== undefined) return { path: null, reason: "no-transcript" };
  // Files born after the next dispatch from the same session may be that dispatch's, not this one's.
  const next = starts
    .map((e) => ({ ms: Date.parse(e.ts), t: str(e.transcript), id: e.id }))
    .filter((e) => e.id !== run.id && e.t && safe(e.t) === parent && e.ms > run.startMs)
    .reduce((m, e) => Math.min(m, e.ms), Number.POSITIVE_INFINITY);
  // ponytail: a running foreground agent has no agentId in events yet. Take the one file the dir
  // gained after the dispatch that no known agent claims; two concurrent dispatches stay ambiguous
  // until PostToolUse names them. Key on the dispatch id once the hook records the agentId at start.
  const claimed = new Set(
    events
      .map((e) => str(e.agentId))
      .filter(Boolean)
      .map((a) => `agent-${a}.jsonl`),
  );
  let fresh: string[] = [];
  try {
    fresh = readdirSync(dir).filter(
      (f) =>
        f.endsWith(".jsonl") &&
        !claimed.has(f) &&
        statSync(join(dir, f)).birthtimeMs >= run.startMs - 5000 &&
        statSync(join(dir, f)).birthtimeMs < next,
    );
  } catch {
    /* no subagents dir yet */
  }
  if (fresh.length === 1) return { path: safe(join(dir, fresh[0] as string)) };
  return { path: null, reason: fresh.length ? "ambiguous" : "starting" };
}

function tail(path: string): { text: string; truncated: boolean } {
  const size = statSync(path).size;
  const from = Math.max(0, size - TAIL_BYTES);
  const buf = Buffer.alloc(size - from);
  const fd = openSync(path, "r");
  try {
    readSync(fd, buf, 0, buf.length, from);
  } finally {
    closeSync(fd);
  }
  const text = buf.toString("utf8");
  // A tail starts mid-line: drop the partial first one.
  return from
    ? { text: text.slice(text.indexOf("\n") + 1), truncated: true }
    : { text, truncated: false };
}

function toolText(name: string, input: Record<string, unknown>): string {
  if (name === "Agent" || name === "Task") {
    const who = str(input.subagent_type) ?? "agent";
    return `→ ${who}: ${str(input.description) ?? ""}`;
  }
  if (name === "SendMessage") return `→ ${str(input.to) ?? "agent"}: ${str(input.message) ?? ""}`;
  const pick =
    input.command ??
    input.file_path ??
    input.pattern ??
    input.description ??
    input.url ??
    input.skill;
  // `mcp__<server>__<tool>`: the tool is what a reader recognises.
  return `${name.replace(/^mcp__.+?__/, "")}${pick ? ` · ${String(pick)}` : ""}`;
}

const META =
  /^\s*<(system-reminder|command-|local-command|task-notification|user-prompt-submit-hook)/;

/** Fold transcript lines into chat items. Pure, for the tests. */
export function parseChat(jsonl: string): ChatItem[] {
  const out: ChatItem[] = [];
  for (const [lineNo, line] of jsonl.split("\n").entries()) {
    if (!line.trim()) continue;
    let m: {
      type?: string;
      timestamp?: string;
      uuid?: string;
      isMeta?: boolean;
      message?: { content?: unknown; model?: string };
    };
    try {
      m = JSON.parse(line);
    } catch {
      continue;
    }
    if ((m.type !== "user" && m.type !== "assistant") || !m.message) continue;
    const ts = m.timestamp ?? "";
    const first = out.length;
    // `<synthetic>` marks harness-made assistant turns (an interrupted or errored call), not a model.
    const model =
      m.type === "assistant" && str(m.message.model) !== "<synthetic>"
        ? str(m.message.model)
        : undefined;
    const content = m.message.content;
    const blocks: Array<Record<string, unknown>> =
      typeof content === "string"
        ? [{ type: "text", text: content }]
        : Array.isArray(content)
          ? content
          : [];
    for (const b of blocks) {
      if (b.type === "text" && str(b.text)) {
        const text = b.text as string;
        const kind =
          m.type === "assistant" ? "assistant" : m.isMeta || META.test(text) ? "meta" : "user";
        out.push({
          id: "",
          ts,
          kind,
          text: clip(text),
          ...(kind === "assistant" && model ? { model } : {}),
        });
      } else if (b.type === "tool_use") {
        out.push({
          id: "",
          ts,
          kind: "tool",
          text: clip(toolText(String(b.name), (b.input ?? {}) as Record<string, unknown>)),
        });
      } else if (b.type === "tool_result" && b.is_error) {
        const c = b.content;
        const text =
          typeof c === "string"
            ? c
            : Array.isArray(c)
              ? c.map((x) => (x?.type === "text" ? x.text : "")).join("\n")
              : "";
        out.push({ id: "", ts, kind: "error", text: clip(text || "tool error") });
      }
    }
    for (let i = first; i < out.length; i++)
      (out[i] as ChatItem).id = `${m.uuid ?? `${ts}#${lineNo}`}:${i - first}`;
  }
  return out;
}

/** The owner's hub-chat messages to `key`, as chat items. Delivered = the session was handed it
 *  (mid-turn `chat-delivered`, or the Stop hook's `received`); until then the hub says "sent". */
function ownerItems(events: MigrationEvent[], inbox: InboxItem[], key: string): ChatItem[] {
  const got = new Set(
    events
      .map((e) => (e.type === "chat-delivered" ? e.message : e.type === "task-status" && e.status === "received" ? e.task : undefined))
      .filter((x): x is string => typeof x === "string"),
  );
  return inbox
    .filter((i) => i.kind === "message" && i.to === key)
    .map((i) => ({ id: `owner:${i.id}`, ts: i.ts, kind: "user", text: clip(i.text), owner: { delivered: got.has(i.id) } }));
}

export function sessionChat(events: MigrationEvent[], key: string, inbox: InboxItem[] = []): SessionChat {
  const { path, reason } = chatPath(events, key);
  const mine = ownerItems(events, inbox, key);
  if (!path || !existsSync(path))
    return {
      path: null,
      reason: reason ?? "no-transcript",
      items: mine.slice(-MAX_ITEMS),
      truncated: false,
      models: [],
    };
  const { text, truncated } = tail(path);
  // Stable sort: a transcript line and a message with the same ts keep the transcript first.
  const items = [...parseChat(text), ...mine].sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));
  const models = [...new Set(items.map((i) => i.model).filter((x): x is string => !!x))];
  return {
    path,
    items: items.slice(-MAX_ITEMS),
    truncated: truncated || items.length > MAX_ITEMS,
    models,
  };
}
