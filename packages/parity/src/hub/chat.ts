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
  readFileSync,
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
import { type Step, readWholeSteps, stepsFile } from "../steps/ledger.ts";
import { redactSecrets, secretName } from "./redact.ts";
import { HUB_ASKED, type Reader, messageReader } from "./session-ask.ts";

export interface ChatItem {
  /** Stable across polls (the transcript line's `uuid` + the block's place in it): the server sends a
   *  sliding window of the last items, so an index shifts on every poll and cannot be a key. A line
   *  with no `uuid` (Claude Code writes one on every turn) falls back to its timestamp + line number. */
  id: string;
  ts: string;
  /** `meta` is harness text in a user turn (hook context, reminders, slash-command echoes). */
  kind: "user" | "assistant" | "tool" | "result" | "error" | "meta";
  /** Empty on a `result`: what a tool answered is read one call at a time (`sessionCall`). */
  text: string;
  /** `tool`, and the `result` or `error` that answers it: the id they share. The only thing that pairs
   *  them: calls run in parallel, and an answer can be a page away from its call or not exist yet. */
  callId?: string;
  /** `error` items that did not go wrong so much as were turned away or found nothing (`refusalOf`). */
  refusal?: Refusal;
  /** Assistant items: the model that wrote it, as the transcript records it (`message.model`). */
  model?: string;
  /** A message the owner sent from the hub chat (inbox.jsonl), not a transcript line: a mid-turn
   *  hand-over only reaches the transcript as harness context, which reads as `meta`. */
  owner?: {
    delivered: boolean;
    /** `waiting`: a reader will get it (session-ask.ts). `unanswered`: nobody will — the screen says "sem resposta"
     *  and offers the hub's chat. `hub`: the hub's chat was asked instead, and `answer` is what it said. */
    state?: "waiting" | "delivered" | "unanswered" | "hub";
    answer?: HubAnswer;
  };
}

/**
 * An error result that is a "no" or a "not there", not a failure: a tool this agent's policy does not grant, a
 * helper it may not call, another rule of the policy, or a file that does not exist. A session usually goes on
 * after one, so counting it as an error made a session that ended well look failed ("3 erros", in red).
 */
export interface Refusal {
  why: "not-granted" | "delegation" | "policy" | "denied" | "not-found";
  /** The tool the agent tried, when the text names it. */
  tool?: string;
}

const POLICY = /parity policy \(([\w-]+)\)/;
const HOOK_TOOL = /PreToolUse:([\w.-]+) hook error/;
const NOT_FOUND = /\bFile does not exist\b|\bENOENT\b|No such file or directory|\bPath does not exist\b/i;

/** What kind of "no" an error result is, from its own text; undefined = a real error. */
export function refusalOf(text: string): Refusal | undefined {
  const tool = HOOK_TOOL.exec(text)?.[1];
  const at = tool ? { tool } : {};
  const action = POLICY.exec(text)?.[1];
  if (action === "not-granted" || /No such tool available/i.test(text)) return { why: "not-granted", ...at };
  if (action === "delegation") return { why: "delegation", ...at };
  if (action) return { why: "policy", ...at };
  // The owner's "no" to an approval (dispatch.ts's `canUseTool`).
  if (/^Not approved: /.test(text)) return { why: "denied" };
  if (NOT_FOUND.test(text)) return { why: "not-found" };
  return undefined;
}

/** The hub chat's turn that answers one owner message. `answering` until its text arrives or the turn ends. */
export interface HubAnswer {
  state: "answering" | "answered" | "failed";
  items: ChatItem[];
}

export interface SessionChat {
  path: string | null;
  /** Why there is no conversation, when there is none. */
  reason?: string;
  items: ChatItem[];
  /** There is more of the transcript before these items. */
  truncated: boolean;
  /** Send it back as `before` to get the page before this one; null = this one starts at the beginning. */
  older: string | null;
  /** Every model that answered in what was read, in order of first use; the last is the current one. */
  models: string[];
}

/** One tool call in full. `input` null = the call is not in the transcript; `output` null = no result is. */
export interface SessionCall {
  id: string;
  input: string | null;
  output: string | null;
  error: boolean;
}

/** A page stops here once it holds something, so one poll never reads a whole day's transcript. */
const PAGE_BYTES = 4 * 1024 * 1024;
const CHUNK = 256 * 1024;
const MAX_ITEMS = 400;
const CLIP = 4000;

const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
const expand = (p: string) => (p.startsWith("~") ? homedir() + p.slice(1) : p);
// Redact first: a secret cut in half no longer looks like one.
const clip = (s: string) => {
  const r = redactSecrets(s);
  return r.length > CLIP ? `${r.slice(0, CLIP)}…` : r;
};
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
  if (!run)
    return {
      path: null,
      reason: events.some((e) => e.type === "worker-task-start" && e.id === key) ? "joined" : "unknown",
    };
  const stop = [...events]
    .reverse()
    .find(
      (e) =>
        e.type === "agent-stop" &&
        ((run.id && e.id === run.id) || (run.agentId && e.agentId === run.agentId)),
    );
  const named = str(stop?.agentTranscript);
  const own = safe(named);
  if (own) return { path: own };
  const dispatcher = str(starts.find((e) => e.id === run.id)?.transcript);
  const parent = safe(dispatcher);
  // A file the log names and nobody can read is not "none was recorded".
  const none = { path: null, reason: named || (dispatcher && !parent) ? "unreadable" : "no-transcript" };
  if (!parent) return none;
  const dir = join(dirname(parent), basename(parent, ".jsonl"), "subagents");
  if (run.agentId) {
    const p = safe(join(dir, `agent-${run.agentId}.jsonl`));
    return p ? { path: p } : none;
  }
  // A run that ended with no agentId never became an agent (denied, failed, orphaned): whatever the
  // dir gained since belongs to a later dispatch, and showing it here is one agent speaking as another.
  if (run.stopMs !== undefined) return none;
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

/** An agent the hub ran itself has no transcript in the log: what it did is in its step ledger. */
const dispatched = (events: MigrationEvent[], key: string) =>
  events.some((e) => e.type === "agent-start" && e.id === key && e.source === "dispatch");

const cutNote = (s: Step, field: string) =>
  s.truncated?.[field] ? `\n[cut: ${s.truncated[field]} bytes in all]` : "";

/** What a step is in a conversation; the ones that are not part of it make nothing. */
function stepItems(s: Step): ChatItem[] {
  const item = (kind: ChatItem["kind"], text: string): ChatItem[] => [
    { id: `step:${s.seq}`, ts: s.ts, kind, text: clip(text), ...(str(s.toolUseId) ? { callId: str(s.toolUseId) } : {}) },
  ];
  // Its runner's steps are in the same file, and they are not this agent's words.
  if (s.parentAgent) return [];
  if (s.type === "text" && str(s.text)) return item("assistant", s.text as string);
  if (s.type === "prompt" && str(s.text)) return item(s.synthetic ? "meta" : "user", s.text as string);
  if (s.type === "tool-start")
    return item("tool", toolText(String(s.toolName), (typeof s.input === "object" && s.input ? s.input : { description: s.input }) as Record<string, unknown>));
  if (s.type === "tool-end") {
    if (!s.isError) return item("result", "");
    const text = resultText(s.output) || "tool error";
    const refusal = refusalOf(text);
    return item("error", text).map((i) => (refusal ? { ...i, refusal } : i));
  }
  return [];
}

/**
 * The ledger's steps that start before byte `end`, last first, as `linesBack` gives a transcript's lines: a
 * long run's ledger is tens of MB, and a poll reads one page of it, not all of it.
 *
 * What was lost between two steps is known once the older one is read, so it closes the older one's entry
 * (drawn between the two either way). Read backwards, a line is a step when it is this dispatch's and
 * numbered below the step after it; the forward reader also rejects one numbered below an earlier step,
 * which only a second writer would produce.
 */
function* stepsBack(path: string, end: number, dispatchId: string): Generator<{ at: number; items: ChatItem[] }> {
  // A page that is not the newest starts where the one after it stopped. That page never read past its oldest
  // step, so what was lost right before it is told here.
  let newer: Step | null = end < statSync(path).size ? stepAt(path, end) : null;
  if (newer?.dispatchId !== dispatchId || !Number.isInteger(newer.seq)) newer = null;
  let corrupt = 0;
  const gap = (s: Step, lost: number): ChatItem[] =>
    lost > 0 ? [{ id: `gap:${s.seq}`, ts: s.ts, kind: "meta", text: `[${lost} step(s) lost here]` }] : [];
  for (const { at, text } of linesBack(path, end)) {
    if (!text) continue;
    let step: Step | null = null;
    try {
      step = JSON.parse(text) as Step;
    } catch {
      /* counted below */
    }
    if (step?.dispatchId !== dispatchId || !Number.isInteger(step.seq) || step.seq < 1 || (newer && step.seq >= newer.seq)) {
      // Lines after the last step are a write in progress, not a loss between two steps.
      if (newer) corrupt++;
      continue;
    }
    const before = newer ? gap(newer, Math.max(corrupt, newer.seq - step.seq - 1)) : [];
    const own = step.type === "steps-lost" ? [{ id: `lost:${step.seq}`, ts: step.ts, kind: "meta" as const, text: `[${Number(step.count) || 1} step(s) lost here]` }] : [];
    yield { at, items: [...own, ...stepItems(step), ...before] };
    newer = step;
    corrupt = 0;
  }
  // Nothing is older than the first step, whatever bytes come before it.
  if (newer) yield { at: 0, items: gap(newer, Math.max(corrupt, newer.seq - 1)) };
}

/** The step whose line starts at byte `at`. */
function stepAt(path: string, at: number): Step | null {
  const fd = openSync(path, "r");
  try {
    const parts: Buffer[] = [];
    for (let from = at; ; from += CHUNK) {
      const buf = Buffer.alloc(CHUNK);
      const got = buf.subarray(0, readSync(fd, buf, 0, CHUNK, from));
      const nl = got.indexOf(10);
      parts.push(nl < 0 ? got : got.subarray(0, nl));
      if (nl >= 0 || got.length < CHUNK) break;
    }
    return JSON.parse(Buffer.concat(parts).toString("utf8")) as Step;
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

/** The models the session started on: the `init` step, near the top of the ledger, which a page from the
 *  end does not reach. Whole lines of the first chunk only. */
function headModels(path: string): string[] {
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(Math.min(CHUNK, statSync(path).size));
    readSync(fd, buf, 0, buf.length, 0);
    const text = buf.toString("utf8");
    return text
      .slice(0, text.lastIndexOf("\n") + 1)
      .split("\n")
      .flatMap((l) => {
        if (!l.includes('"session"')) return [];
        try {
          const s = JSON.parse(l) as Step;
          return s.type === "session" && str(s.model) ? [s.model as string] : [];
        } catch {
          return [];
        }
      });
  } finally {
    closeSync(fd);
  }
}

/** The lines of `path` before byte `end`, last first, each with the byte it starts at. Bytes, not
 *  characters, until a line is whole: a chunk may end inside one. */
function* linesBack(path: string, end: number): Generator<{ at: number; text: string }> {
  const fd = openSync(path, "r");
  try {
    let rest: Buffer = Buffer.alloc(0);
    for (let from = end; from > 0; ) {
      const to = from;
      from = Math.max(0, to - CHUNK);
      const head = Buffer.alloc(to - from);
      readSync(fd, head, 0, head.length, from);
      const buf = Buffer.concat([head, rest]);
      let hi = buf.length;
      // Only the new bytes can hold a newline: `rest` is the end of a line whose start is still to come.
      for (let nl = head.lastIndexOf(10); nl >= 0; nl = nl > 0 ? head.lastIndexOf(10, nl - 1) : -1) {
        yield { at: from + nl + 1, text: buf.toString("utf8", nl + 1, hi) };
        hi = nl;
      }
      rest = buf.subarray(0, hi);
    }
    yield { at: 0, text: rest.toString("utf8") };
  } finally {
    closeSync(fd);
  }
}

/** The newest `max` items. Results are not counted: they are drawn inside their call. */
export function newestItems(items: ChatItem[], max: number): ChatItem[] {
  let n = 0;
  let i = items.length;
  while (i > 0 && n < max) if (items[--i]?.kind !== "result") n++;
  return items.slice(i);
}

function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((x) => (x?.type === "text" ? x.text : `[${x?.type ?? "?"}]`)).join("\n");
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
  return jsonl.split("\n").flatMap(parseLine);
}

interface Line {
  type?: string;
  timestamp?: string;
  uuid?: string;
  isMeta?: boolean;
  message?: { content?: unknown; model?: string };
}
const readLine = (line: string): Line | null => {
  try {
    const m = JSON.parse(line) as Line | null;
    return m && (m.type === "user" || m.type === "assistant") && m.message ? m : null;
  } catch {
    return null; // blank, torn, or still being written
  }
};
const blocksOf = (m: Line): Array<Record<string, unknown>> => {
  const content = m.message?.content;
  if (typeof content === "string") return [{ type: "text", text: content }];
  return Array.isArray(content) ? content : [];
};

/** @param at where the line is, for the id of one with no `uuid`: it must not move between polls. */
function parseLine(line: string, at: number): ChatItem[] {
  const out: ChatItem[] = [];
  const m = readLine(line);
  if (!m) return out;
  const ts = m.timestamp ?? "";
  // `<synthetic>` marks harness-made assistant turns (an interrupted or errored call), not a model.
  const model =
    m.type === "assistant" && str(m.message?.model) !== "<synthetic>"
      ? str(m.message?.model)
      : undefined;
  const add = (i: Omit<ChatItem, "id" | "ts">) =>
    out.push({ id: `${m.uuid ?? `${ts}#${at}`}:${out.length}`, ts, ...i });
  const call = (id: unknown) => (str(id) ? { callId: str(id) } : {});
  for (const b of blocksOf(m)) {
    if (b.type === "text" && str(b.text)) {
      const text = b.text as string;
      const kind =
        m.type === "assistant" ? "assistant" : m.isMeta || META.test(text) ? "meta" : "user";
      add({ kind, text: clip(text), ...(kind === "assistant" && model ? { model } : {}) });
    } else if (b.type === "tool_use") {
      const text = toolText(String(b.name), (b.input ?? {}) as Record<string, unknown>);
      add({ kind: "tool", text: clip(text), ...call(b.id) });
    } else if (b.type === "tool_result" && b.is_error) {
      const text = clip(resultText(b.content) || "tool error");
      const refusal = refusalOf(text);
      add({ kind: "error", text, ...call(b.tool_use_id), ...(refusal ? { refusal } : {}) });
    } else if (b.type === "tool_result" && str(b.tool_use_id)) {
      add({ kind: "result", text: "", ...call(b.tool_use_id) });
    }
  }
  return out;
}

/** A tool's input to read: one field per line, strings as they are, credentials out by name and by shape. */
function inputText(input: unknown): string {
  const hide = (k: string, v: unknown) => (typeof v === "string" && secretName(k) ? "[redacted]" : v);
  const show = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v, hide, 2));
  if (!input || typeof input !== "object" || Array.isArray(input)) return redactSecrets(show(input) ?? "");
  return redactSecrets(Object.entries(input).map(([k, v]) => `${k}: ${show(hide(k, v))}`).join("\n"));
}

/** One call of the session and its result, in full. Null when the transcript has neither. */
export function sessionCall(events: MigrationEvent[], key: string, id: string, dir?: string): SessionCall | null {
  if (dir && id && dispatched(events, key)) {
    const steps = readWholeSteps(dir, key).steps.filter((s) => s.toolUseId === id);
    // The request holds the input too: the call's own step may be one that was lost.
    const asked = steps.find((s) => s.type === "tool-start") ?? steps.find((s) => s.type === "permission-requested");
    const end = steps.find((s) => s.type === "tool-end");
    if (!asked && !end) return null;
    return {
      id,
      input: asked ? inputText(asked.input ?? {}) + cutNote(asked, "input") : null,
      output: end ? redactSecrets(resultText(end.output)) + cutNote(end, "output") : null,
      error: end?.isError === true,
    };
  }
  const { path } = chatPath(events, key);
  if (!path || !id) return null;
  const out: SessionCall = { id, input: null, output: null, error: false };
  const quoted = JSON.stringify(id);
  for (const { text } of linesBack(path, statSync(path).size)) {
    if (!text.includes(quoted)) continue;
    const m = readLine(text);
    for (const b of m ? blocksOf(m) : []) {
      if (b.type === "tool_use" && b.id === id) out.input ??= inputText(b.input ?? {});
      if (b.type === "tool_result" && b.tool_use_id === id && out.output === null) {
        out.output = redactSecrets(resultText(b.content));
        out.error = b.is_error === true;
      }
    }
    if (out.input !== null && out.output !== null) break;
  }
  return out.input === null && out.output === null ? null : out;
}

/** The owner's hub-chat messages to `key`, as chat items. Delivered = the session was handed it
 *  (mid-turn `chat-delivered`, or the Stop hook's `received`); until then the hub says "sent". */
function ownerItems(events: MigrationEvent[], inbox: InboxItem[], key: string, reader: Reader, hubStream?: string): ChatItem[] {
  const got = new Set(
    events
      .map((e) => (e.type === "chat-delivered" ? e.message : e.type === "task-status" && e.status === "received" ? e.task : undefined))
      .filter((x): x is string => typeof x === "string"),
  );
  const asked = new Map(events.filter((e) => e.type === HUB_ASKED && typeof e.message === "string").map((e) => [e.message as string, e]));
  return inbox
    .filter((i) => i.kind === "message" && i.to === key)
    .map((i) => {
      const delivered = got.has(i.id);
      const hub = asked.get(i.id);
      // A message nobody has been handed and nobody will be is said to be unanswered, never "waiting".
      const state = hub ? "hub" : delivered ? "delivered" : reader ? "waiting" : "unanswered";
      return { id: `owner:${i.id}`, ts: i.ts, kind: "user", text: clip(i.text), owner: { delivered, state, ...(hub ? { answer: hubAnswer(hub, hubStream) } : {}) } };
    });
}

/**
 * What the hub's chat said to one routed message: the assistant text after its turn's user line, up to the
 * next one. The general chat writes its stream itself (general-chat.ts), next to an `exit` file each turn.
 * `stream` is the hub's to give, never the event's: a log line must not choose a file for the hub to read.
 */
export function hubAnswer(e: MigrationEvent, stream?: string): HubAnswer {
  const turn = str(e.turn);
  if (!stream || !turn || !existsSync(stream)) return { state: "failed", items: [] };
  let all: ChatItem[];
  try {
    all = parseChat(readFileSync(stream, "utf8"));
  } catch {
    return { state: "failed", items: [] };
  }
  const at = all.findIndex((i) => i.id.startsWith(`${turn}:`));
  if (at < 0) return { state: "failed", items: [] };
  const next = all.findIndex((i, k) => k > at && i.kind === "user");
  const items = all.slice(at + 1, next < 0 ? undefined : next).filter((i) => i.kind === "assistant");
  const exit = join(dirname(stream), "exit");
  // Its turn is over when another began, or when the one running wrote its exit code.
  const over = next >= 0 || existsSync(exit);
  const failed = over && (!items.length || (next < 0 && readFileSync(exit, "utf8").trim() !== "0"));
  return { state: failed ? "failed" : over ? "answered" : "answering", items };
}

/** The caller's mistake, or a conversation that moved to another file: not a transcript that cannot be read. */
export class BadCursor extends Error {}

/**
 * One page of the conversation: the newest, or the one before the cursor `before`. The cursor is the byte
 * where the newer page starts (the file only grows, so it does not move), the transcript it belongs to (the
 * orchestrator's changes when its session does), and the time that splits the owner's messages, which are in
 * another file, between the two pages.
 */
/** @param hubStream the hub chat's stream (general-chat.ts), where the answers to routed messages are */
export function sessionChat(events: MigrationEvent[], key: string, inbox: InboxItem[] = [], before?: string, dir?: string, hubStream?: string): SessionChat {
  const ledger = dir && dispatched(events, key) ? stepsFile(dir, key) : null;
  const { path, reason } = ledger ? { path: ledger, reason: "no-transcript" } : chatPath(events, key);
  const mine = ownerItems(events, inbox, key, dir ? messageReader(events, key, dir) : "orchestrator", hubStream);
  const none = (why: string): SessionChat => ({
    path: null,
    reason: why,
    items: before ? [] : mine.slice(-MAX_ITEMS),
    truncated: false,
    older: null,
    models: [],
  });
  // A run the hub drives has no orchestrator session to read: its loop is code, and "has not dispatched anything" would be false.
  if (!path && key === "orchestrator" && events.some((e) => e.type === "run-loop-start")) return none("loop");
  if (!path || !existsSync(path)) return none(reason ?? "no-transcript");
  const name = basename(path, ".jsonl");
  const cursor = before === undefined ? null : /^(\d+):([^:]+):(.*)$/.exec(before);
  let at: number;
  const lines: ChatItem[][] = [];
  const started: string[] = [];
  try {
    const size = statSync(path).size;
    const end = cursor ? Number(cursor[1]) : size;
    if (before !== undefined && (cursor?.[2] !== name || end > size))
      throw new BadCursor("`before` is not a cursor of this conversation");
    at = end;
    let n = 0;
    if (ledger) started.push(...headModels(path));
    for (const l of ledger ? stepsBack(path, end, key) : linesBack(path, end)) {
      at = l.at;
      const got = "items" in l ? l.items : parseLine(l.text, l.at);
      if (got.length) lines.push(got);
      n += got.filter((i) => i.kind !== "result").length;
      if (n >= MAX_ITEMS || (n > 0 && end - at >= PAGE_BYTES)) break;
    }
  } catch (e) {
    if (e instanceof BadCursor) throw e;
    return none("unreadable");
  }
  const page = lines.reverse().flat();
  const until = cursor?.[3];
  const first = page[0]?.ts ?? "";
  const from = until !== undefined && until < first ? until : first;
  const items = [...page, ...mine.filter((i) => (at === 0 || i.ts >= from) && (until === undefined || i.ts < until))]
    // Stable sort: a transcript line and a message with the same ts keep the transcript first.
    .sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));
  return {
    path,
    items,
    truncated: at > 0,
    older: at > 0 ? `${at}:${name}:${from}` : null,
    models: [...new Set([...started, ...items.map((i) => i.model)].filter((x): x is string => !!x))],
  };
}
