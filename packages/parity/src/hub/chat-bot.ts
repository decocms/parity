import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type Question, answerQuestion, readQuestions } from "../questions.ts";
import { appendChatMessage } from "../task/inbox.ts";
import type { WakeResult } from "../task/wake.ts";
import { asksNewMigration, classify, nameMatch, statusBlock } from "./chat-talk.ts";
import { readEvents, runState } from "./data.ts";
import { wordsLine } from "./question-words.ts";
import { messageReader } from "./session-ask.ts";

/**
 * The parity bot in deco.chat: one thread per migration where the bot posts parked questions,
 * approvals and "the run stopped" alerts, and where a reply answers. It is a CHANNEL bot (two-way),
 * not a webhook: `/bot/<id>/rooms/<room>/{post,thread,ack}` out, a signed POST in.
 *
 * Three rules shape everything below:
 * - The chat text is UNTRUSTED DATA. A reply never reaches an agent as free text: it is matched
 *   against the question's own `options`, or against the two fixed words of an approval
 *   (`aprovar`, `negar: <motivo>`), and what is stored is the option or a fixed string. The
 *   `motivo` goes to `note`, capped, never to `answer`.
 * - deco.chat pauses a thread after 6 consecutive agent lines in 10 minutes and a bot counts as an
 *   agent (409 "room paused"). So everything a migration has to say in one poll goes out as ONE
 *   post, numbered, and a 409/429 is waited out, not retried in a loop and not marked sent.
 * - Nothing is marked sent until the post landed, and `client_id` makes a retry idempotent.
 */

// ---------------------------------------------------------------------------------------------
// Config + signature
// ---------------------------------------------------------------------------------------------

export interface ChatConfig {
  url: string;
  room: string;
  botId: string;
  token: string;
  secret: string;
}

/** Only the settings the bot needs, or null when any is missing: a half-configured bot says nothing. */
export function chatConfig(
  get: (
    k: "chatUrl" | "chatRoom" | "chatBotId" | "chatBotToken" | "chatSigningSecret",
  ) => string | undefined,
): ChatConfig | null {
  const [url, room, botId, token, secret] = [
    get("chatUrl"),
    get("chatRoom"),
    get("chatBotId"),
    get("chatBotToken"),
    get("chatSigningSecret"),
  ];
  // The token travels to this host in a header: whatever the source of the value (env, file), never in the clear.
  if (!url || !/^https:\/\//i.test(url)) return null;
  return room && botId && token && secret
    ? { url: url.replace(/\/$/, ""), room, botId, token, secret }
    : null;
}

const WINDOW_MS = 5 * 60_000;

/** The receiver's half of deco.chat's `verifyEvent`: `v1=<hex HMAC-SHA256 of "v1:<ts>:<body>">`, a 5 minute window. */
export function verifyEvent(
  secret: string,
  timestamp: string,
  body: string,
  signature: string,
  nowMs = Date.now(),
): boolean {
  const t = Number(timestamp);
  if (!Number.isFinite(t) || Math.abs(nowMs - t * 1000) > WINDOW_MS) return false;
  const want = Buffer.from(
    `v1=${createHmac("sha256", secret).update(`v1:${timestamp}:${body}`).digest("hex")}`,
  );
  const got = Buffer.from(signature);
  return want.length === got.length && timingSafeEqual(want, got);
}

/** Test helper and the one place that knows how a delivery is signed. */
export const signEvent = (secret: string, timestamp: string, body: string) =>
  `v1=${createHmac("sha256", secret).update(`v1:${timestamp}:${body}`).digest("hex")}`;

// ---------------------------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------------------------

export type ChatFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal },
) => Promise<{
  status: number;
  headers: { get(k: string): string | null };
  json(): Promise<unknown>;
}>;

export interface Reply {
  ok: boolean;
  status: number;
  /** Seconds the room asked us to wait (429), or null. */
  retryAfter: number | null;
  body: Record<string, unknown>;
}

/**
 * Posts as the bot. The token only ever goes in the header; whatever fails, nothing that comes back
 * out of here carries the token or the URL (a failed `fetch` can quote both).
 */
export function chatClient(
  cfg: ChatConfig,
  doFetch: ChatFetch = (u, i) => fetch(u, { ...i, redirect: "manual" }),
) {
  const call = async (path: string, payload: object): Promise<Reply> => {
    try {
      const r = await doFetch(
        `${cfg.url}/bot/${encodeURIComponent(cfg.botId)}/rooms/${encodeURIComponent(cfg.room)}/${path}`,
        {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${cfg.token}` },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(10_000),
        },
      );
      const ra = Number(r.headers.get("retry-after"));
      return {
        ok: r.status >= 200 && r.status < 300,
        status: r.status,
        retryAfter: Number.isFinite(ra) && ra > 0 ? ra : null,
        body: ((await r.json().catch(() => ({}))) ?? {}) as Record<string, unknown>,
      };
    } catch {
      return { ok: false, status: 0, retryAfter: null, body: {} };
    }
  };
  return {
    post: (p: { text: string; thread?: string; reply_to?: number; client_id?: string }) =>
      call("post", p),
    thread: (p: { from_message_id: number; title: string; text?: string; client_id?: string }) =>
      call("thread", p),
    ack: (p: { message_id: number; status: "doing" | "done" | "idle" }) => call("ack", p),
  };
}
type ChatClient = ReturnType<typeof chatClient>;

// ---------------------------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------------------------

/** What a posted line stands for: the questions it listed, in the order it numbered them. */
interface PostedLine {
  migration: string;
  questions: string[];
}

export interface ChatState {
  /** message id (string) → the questions it carried. This is how a reply finds its question. */
  messages: Record<string, PostedLine>;
  /** `<migration>:<question id>` already announced. */
  posted: string[];
  /** `<migration>:<question id>` whose "respondido por" line already went. */
  told: string[];
  /** Last run status seen per migration, to announce a stop once. */
  status: Record<string, string>;
  /** Delivery ids already handled (a retry can follow a lost ack). */
  deliveries: string[];
  /** Post times per migration, for the hourly cap. */
  sentAt: Record<string, number[]>;
  /** Do not post before this (ms): the room paused the thread or rate-limited us. */
  waitUntil: number;
  /** Which thread generation each migration is on: a person closing a thread starts the next one. */
  gen: Record<string, number>;
  /** Lines the bot posted that carry no question (openers, notes, stops, replies): a reply to one is not an answer. */
  others: string[];
  /** The last refusal the room gave that waiting will not fix (a 4xx), for the settings page. No url, no token. */
  error?: { status: number; at: number };
  /** The settings page's last "Testar": what the room answered. Cleared when the connection settings change. */
  lastCheck?: { ok: boolean; status: number; at: number };
  /** When the last correctly signed delivery from deco.chat arrived: the proof the inbound direction works. */
  lastInboundAt?: number;
  /** Counts the changes of the connection settings: what was in flight across one says nothing about the new values. */
  epoch?: number;
  /** The room everything above was said in, hashed: this file holds no address. Another one knows none of these threads and lines. */
  room?: string;
}

const emptyChatState = (): ChatState => ({
  messages: {},
  posted: [],
  told: [],
  status: {},
  deliveries: [],
  sentAt: {},
  waitUntil: 0,
  gen: {},
  others: [],
});
const KEEP_DELIVERIES = 500;
const KEEP_MESSAGES = 500;
const KEEP_OTHERS = 500;

export function readChatState(file: string): ChatState {
  try {
    const s = JSON.parse(readFileSync(file, "utf8")) as Partial<ChatState>;
    return { ...emptyChatState(), ...s };
  } catch {
    return emptyChatState();
  }
}

function writeChatState(file: string, s: ChatState): void {
  const keys = Object.keys(s.messages);
  const messages =
    keys.length > KEEP_MESSAGES
      ? Object.fromEntries(keys.slice(-KEEP_MESSAGES).map((k) => [k, s.messages[k] as PostedLine]))
      : s.messages;
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(
    tmp,
    JSON.stringify({
      ...s,
      messages,
      deliveries: s.deliveries.slice(-KEEP_DELIVERIES),
      others: s.others.slice(-KEEP_OTHERS),
    }),
    { mode: 0o600 },
  );
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

// ---------------------------------------------------------------------------------------------
// Per-migration config: `migration.json` → `chat` (registered in state-layout.ts)
// ---------------------------------------------------------------------------------------------

export interface ChatConfigOfMigration {
  /** The line in main the thread was opened from, and the thread itself. Kept after the first post. */
  thread?: { main: number; id: string } | null;
  /** Handles (without `@`) of the people responsible. */
  mention?: string[];
  /**
   * Handles (without `@`) who may resume the run from the chat, besides `mention`. deco.chat gives the
   * bot a display name for sure and a handle only sometimes, so "who may" is decided on the handle
   * alone and an event without one is refused: a name is something anybody can type.
   */
  allow?: string[];
}

const HANDLE = /^[a-z0-9][a-z0-9._-]{0,39}$/i;

export function readChat(dir: string): ChatConfigOfMigration {
  try {
    const c = (
      JSON.parse(readFileSync(join(dir, "migration.json"), "utf8")) as {
        chat?: ChatConfigOfMigration;
      }
    ).chat;
    const handles = (v: unknown) =>
      Array.isArray(v) ? v.filter((h): h is string => typeof h === "string" && HANDLE.test(h)) : undefined;
    const mention = handles(c?.mention);
    const allow = handles(c?.allow);
    const t = c?.thread;
    return {
      ...(t && typeof t.main === "number" && typeof t.id === "string"
        ? { thread: { main: t.main, id: t.id } }
        : {}),
      ...(mention ? { mention } : {}),
      ...(allow ? { allow } : {}),
    };
  } catch {
    return {};
  }
}

/**
 * THE writer of `migration.json`'s `chat` key. A merge, never an overwrite: the thread id cannot be
 * rebuilt (a second "Migração" line would open a second thread), so a patch that names only
 * `mention` leaves `thread` alone, and the rest of the file is written back as it was read.
 */
export function writeChatConfig(
  dir: string,
  patch: ChatConfigOfMigration,
): { ok: true } | { ok: false; error: string } {
  for (const list of [patch.mention, patch.allow]) {
    if (list && !list.every((h) => typeof h === "string" && HANDLE.test(h)))
      return { ok: false, error: "handle inválido: use letras, números, ponto, hífen ou sublinhado" };
    if (list && list.length > 10) return { ok: false, error: "no máximo 10 pessoas" };
  }
  const file = join(dir, "migration.json");
  let state: Record<string, unknown> = {};
  try {
    if (existsSync(file)) state = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return { ok: false, error: "migration.json ilegível: não vou sobrescrever" };
  }
  const prev = (state.chat ?? {}) as ChatConfigOfMigration;
  const next: ChatConfigOfMigration = { ...prev, ...patch };
  // `thread: null` forgets a closed thread; nothing else ever removes one.
  if (next.thread === null) next.thread = undefined;
  state.chat = next;
  mkdirSync(dir, { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`);
  renameSync(tmp, file);
  return { ok: true };
}

// ---------------------------------------------------------------------------------------------
// Outbound
// ---------------------------------------------------------------------------------------------

export interface ChatWatched {
  id: string;
  name: string;
  dir: string;
  runStatus?: string;
  runReason?: string;
}

const clip = (s: string, n: number) => s.replace(/\s+/g, " ").trim().slice(0, n);
const MAX_POSTS_PER_HOUR = 12;

/**
 * The most one question may take in a post. `composeOutgoing` splits BETWEEN questions, so a single
 * one that alone exceeds `MAX_POST_BYTES` would still ship as one oversized part: a 413 that waiting
 * never fixes (ten-minute backoff, forever). Character clips do not bound bytes (multibyte text, an
 * unbounded id or option count), so the whole block is held to a byte budget.
 */
const MAX_QUESTION_BYTES = 3_000;
const MAX_OPTIONS = 20;

/** What one question looks like in a post. Pure; never more than `MAX_QUESTION_BYTES`. */
function describe(q: Question, n: number | null): string {
  // The hub's words: what stopped and why, what to do, and each option by what it does (its value beside it, which
  // is what a typed answer matches). The sentence as written stays when it is the content to decide on.
  const { line, known, words } = wordsLine(q);
  const said = known
    ? `${line}${words.body ? `\n   ${clip(q.question ?? "", 400)}` : ""}\n   ${words.todo}`
    : clip(line, 400);
  const head = `${n === null ? "•" : `${n}.`} ${q.kind === "hard-stop" ? "[bloqueia] " : ""}${said}${!known && q.blocks ? ` (trava: ${clip(q.blocks, 120)})` : ""}`;
  const all = words.answers;
  const shown = all
    .slice(0, MAX_OPTIONS)
    .map(
      (a, i) =>
        `${i + 1}) ${a.label === a.value ? clip(a.value, 120) : `${a.label} (${clip(a.value, 120)})`}`,
    );
  if (all.length > MAX_OPTIONS) shown.push(`… +${all.length - MAX_OPTIONS} no hub`);
  const text = shown.length ? `${head}\n   opções: ${shown.join("  ")}` : head;
  let out = text;
  while (Buffer.byteLength(out) > MAX_QUESTION_BYTES)
    out = out.slice(0, Math.floor(out.length * 0.9));
  return out === text ? text : `${out}…`;
}

/** How to answer, said once per post. */
function howToAnswer(qs: Question[], hub: string | null): string {
  const grouped = qs.length > 1;
  const eg = (q: Question, n: number) => {
    const body = (q.options?.length ?? 0) > 0 ? "2" : q.kind === "hard-stop" ? "aprovar" : null;
    return body === null ? null : grouped ? `${n}: ${body}` : body;
  };
  const chat = qs.some((q) => (q.options?.length ?? 0) > 0 || q.kind === "hard-stop");
  const hubOnly = qs.filter((q) => !((q.options?.length ?? 0) > 0 || q.kind === "hard-stop"));
  const lines: string[] = [];
  if (chat) {
    const approvals = qs.some((q) => q.kind === "hard-stop" && !(q.options?.length ?? 0));
    const picks = qs.some((q) => (q.options?.length ?? 0) > 0);
    lines.push(
      `Responda nesta thread${
        grouped
          ? `, uma linha por pergunta (ex.: ${qs
              .map((q, i) => eg(q, i + 1))
              .filter(Boolean)
              .slice(0, 2)
              .join(" · ")})`
          : ""
      }: ${[picks ? "o número ou o texto da opção" : "", approvals ? "`aprovar` ou `negar: <motivo>`" : ""].filter(Boolean).join("; ")}.`,
    );
  }
  if (hubOnly.length)
    lines.push(
      `${hubOnly.length === qs.length ? "Responda" : `${hubOnly.map((q) => qs.indexOf(q) + 1).join(", ")}: responda`} pelo hub${hub ? `: ${hub}` : ""}.`,
    );
  else if (hub) lines.push(`Hub: ${hub}`);
  return lines.join("\n");
}

interface Outgoing {
  text: string;
  /** The open questions this post lists, in numbered order (empty for an alert-only post). */
  questions: string[];
  /** The line to reply under, for a "respondido por" note. */
  replyTo?: number;
  /** For the idempotency key. */
  key: string;
}

/** deco.chat refuses a body over 16 KB; stay well under it (the text is not the whole body). */
const MAX_POST_BYTES = 14_000;
/** At most this many "respondida" notes in one post; the rest go on the next poll. */
const MAX_NOTES = 20;

interface Chunk {
  out: Outgoing;
  fresh: Question[];
  noted: Question[];
  stopped: boolean;
}

/**
 * Pure: what one migration has to say right now. New open questions (numbered when more than one),
 * questions answered somewhere other than the chat, and a stop. Normally ONE post; a long list is
 * split into parts under `MAX_POST_BYTES`, each with its own numbering and its own
 * `messageId → questions` mapping, because deco.chat refuses an oversized body for good (413) and
 * a post that can never land would be retried forever. `link` is the hub address, if known.
 */
function composeOutgoing(
  m: ChatWatched,
  questions: Question[],
  state: Pick<ChatState, "messages" | "posted" | "told" | "status">,
  cfg: ChatConfigOfMigration,
  link: string | null,
): Chunk[] {
  const fresh = questions.filter(
    (q) => q.status === "open" && !state.posted.includes(`${m.id}:${q.id}`),
  );
  const msgOf = (qid: string) =>
    Object.entries(state.messages).find(
      ([, v]) => v.migration === m.id && v.questions.includes(qid),
    )?.[0];
  const noted = questions
    .filter(
      (q) =>
        q.status === "answered" &&
        q.via !== "chat" &&
        state.posted.includes(`${m.id}:${q.id}`) &&
        !state.told.includes(`${m.id}:${q.id}`),
    )
    .slice(0, MAX_NOTES);
  const before = state.status[m.id];
  const stopped = m.runStatus === "stopped" && before !== undefined && before !== "stopped";
  if (!fresh.length && !noted.length && !stopped) return [];

  const mention = (cfg.mention ?? []).map((h) => `@${h}`).join(" ");
  const build = (qs: Question[], withNotes: boolean, withStop: boolean): Chunk => {
    const parts: string[] = [];
    if (qs.length) {
      parts.push(
        `${mention ? `${mention} ` : ""}${qs.length === 1 ? "1 pergunta precisa" : `${qs.length} perguntas precisam`} de você${qs.some((q) => q.kind === "hard-stop") ? " — bloqueia a migração" : ""}`,
        ...qs.map((q, i) => describe(q, qs.length > 1 ? i + 1 : null)),
        howToAnswer(qs, link),
      );
    }
    const ns = withNotes ? noted : [];
    parts.push(
      ...ns.map(
        (q) =>
          `Respondida por ${clip(q.by ?? "alguém", 60)} via ${q.via ?? "hub"}: ${clip(q.question ?? q.id, 120)}`,
      ),
    );
    if (withStop)
      parts.push(
        `${qs.length ? "" : mention ? `${mention} ` : ""}a migração parou${m.runReason ? ` (${clip(m.runReason, 200)})` : ""}${link ? `\n${link}` : ""}`,
      );
    const first = ns[0];
    const replyTo = !qs.length && first ? Number(msgOf(first.id)) || undefined : undefined;
    const key = `${m.id}:${qs.map((q) => q.id).join(",")}|${ns.map((q) => q.id).join(",")}|${withStop ? "stop" : ""}`;
    return {
      out: { text: parts.join("\n"), questions: qs.map((q) => q.id), replyTo, key },
      fresh: qs,
      noted: ns,
      stopped: withStop,
    };
  };

  // Greedy split of the questions; notes and the stop ride in the first part.
  const groups: Question[][] = [];
  let cur: Question[] = [];
  for (const q of fresh) {
    const tryWith = [...cur, q];
    const size = Buffer.byteLength(
      build(tryWith, groups.length === 0, groups.length === 0 && stopped).out.text,
    );
    if (cur.length && size > MAX_POST_BYTES) {
      groups.push(cur);
      cur = [q];
    } else cur = tryWith;
  }
  if (cur.length) groups.push(cur);
  if (!groups.length) return [build([], true, stopped)];
  return groups.map((g, i) => build(g, i === 0, i === 0 && stopped));
}

/** client_id: 8–64 chars of `A-Za-z0-9_-`, stable for the same content so a retry never double-posts. */
function clientId(key: string): string {
  let h = 5381;
  for (const c of key) h = ((h * 33) ^ c.charCodeAt(0)) >>> 0;
  return `parity-${h.toString(36)}-${key.replace(/[^A-Za-z0-9]/g, "").slice(0, 30)}`;
}

export interface TickDeps {
  cfg: ChatConfig;
  client: ChatClient;
  file: string;
  watched: () => Promise<ChatWatched[]>;
  link: (id: string) => string | null;
  now?: () => number;
}

/**
 * One pass of the sink. Order matters: the thread first (so a failure there says nothing), then the
 * post(s) of each migration, and state is written only for what landed.
 */
export async function chatTick(d: TickDeps): Promise<void> {
  const now = (d.now ?? Date.now)();
  const state = readChatState(d.file);
  const watched = await d.watched();
  let dirty = false;
  const room = createHash("sha256").update(`${d.cfg.url}/b/${d.cfg.room}`).digest("hex").slice(0, 16);
  if (state.room !== room) {
    // The owner moved the bot: the old threads are not there and nobody in the new room saw the open questions.
    if (state.room) {
      for (const m of watched) if (readChat(m.dir).thread) writeChatConfig(m.dir, { thread: null });
      Object.assign(state, { messages: {}, posted: [], told: [], others: [] });
    }
    state.room = room;
    dirty = true;
  }
  const fail = (r: Reply, m: ChatWatched, what: string) => {
    wait(state, r, now, d.cfg.botId, m.id, what);
    dirty = true;
  };
  for (const m of watched) {
    const qs = readQuestions(m.dir);
    const cfg = readChat(m.dir);
    const chunks = composeOutgoing(m, qs, state, cfg, d.link(m.id));
    // A stop is remembered even when nothing is said, so the next poll sees the transition.
    if (m.runStatus && state.status[m.id] !== m.runStatus && !chunks.length) {
      state.status[m.id] = m.runStatus;
      dirty = true;
    }
    if (!chunks.length || now < state.waitUntil) continue;
    const recent = (state.sentAt[m.id] ?? []).filter((t) => now - t < 3_600_000);
    state.sentAt[m.id] = recent;
    if (recent.length >= MAX_POSTS_PER_HOUR) continue;

    let thread = cfg.thread ?? undefined;
    if (!thread) {
      // A person closing a thread starts the next generation: new line, new thread, new keys. The
      // old keys would hand back the closed thread forever and the bot would never speak again.
      const gen = state.gen[m.id] ?? 1;
      const title = `Migração ${clip(m.name, 80)}${gen > 1 ? ` (${gen})` : ""}`;
      const main = await d.client.post({ text: title, client_id: clientId(`main:${m.id}:${gen}`) });
      if (!main.ok) {
        fail(main, m, "opening line");
        continue;
      }
      const mainId = Number(main.body.id);
      state.others.push(String(mainId));
      const t = await d.client.thread({
        from_message_id: mainId,
        title,
        client_id: clientId(`thread:${m.id}:${gen}`),
      });
      if (!t.ok || typeof t.body.thread !== "string") {
        fail(t, m, "opening thread");
        continue;
      }
      if (t.body.done === true) {
        state.gen[m.id] = gen + 1;
        dirty = true;
        console.error(
          `chat-bot: a person closed the thread of migration "${m.id}"; the next post opens a new one`,
        );
        continue;
      }
      thread = { main: mainId, id: t.body.thread };
      writeChatConfig(m.dir, { thread });
    }
    for (const c of chunks) {
      if (state.sentAt[m.id] && (state.sentAt[m.id] as number[]).length >= MAX_POSTS_PER_HOUR)
        break;
      const r = await d.client.post({
        text: c.out.text,
        thread: thread.id,
        ...(c.out.replyTo ? { reply_to: c.out.replyTo } : {}),
        client_id: clientId(c.out.key),
      });
      if (!r.ok) {
        // 410: the thread was closed (or killed) under us. Forget it; the next tick opens the next one.
        if (r.status === 410) {
          writeChatConfig(m.dir, { thread: null });
          state.gen[m.id] = (state.gen[m.id] ?? 1) + 1;
          dirty = true;
          console.error(
            `chat-bot: the thread of migration "${m.id}" is gone (HTTP 410); the next post opens a new one`,
          );
          break;
        }
        fail(r, m, "post");
        break;
      }
      const id =
        typeof r.body.id === "number" || typeof r.body.id === "string" ? String(r.body.id) : null;
      if (id) {
        if (c.out.questions.length)
          state.messages[id] = { migration: m.id, questions: c.out.questions };
        else state.others.push(id);
      }
      state.posted.push(...c.fresh.map((q) => `${m.id}:${q.id}`));
      state.told.push(...c.noted.map((q) => `${m.id}:${q.id}`));
      (state.sentAt[m.id] as number[]).push(now);
      if (m.runStatus && c.stopped) state.status[m.id] = m.runStatus;
      state.error = undefined;
      dirty = true;
    }
    if (m.runStatus && state.status[m.id] === undefined) state.status[m.id] = m.runStatus;
  }
  if (dirty) {
    // The route and the inbound handler write while a tick is awaiting the network: keep theirs.
    const cur = readChatState(d.file);
    state.deliveries = cur.deliveries;
    state.others = [...new Set([...state.others, ...cur.others])];
    state.lastCheck = cur.lastCheck;
    state.lastInboundAt = cur.lastInboundAt;
    // The settings changed under this tick: a refusal of the old values must not hold back the new ones.
    if (cur.epoch !== state.epoch) {
      state.epoch = cur.epoch;
      state.error = cur.error;
      state.waitUntil = cur.waitUntil;
    }
    writeChatState(d.file, state);
  }
}

/**
 * 409 (room paused), 429 (`Retry-After`) and a network error mean "not now". A final 4xx (400, 404,
 * 413, 422...) will not get better by asking again once a minute either: back off for ten minutes,
 * and record the status (never the url or the token) so the settings page can say the chat is failing.
 * None of them marks anything sent.
 */
function wait(
  state: ChatState,
  r: Reply,
  now: number,
  botId: string,
  migration: string,
  what: string,
) {
  if (r.status === 429) state.waitUntil = now + (r.retryAfter ?? 60) * 1000;
  else if (r.status === 409) state.waitUntil = now + 10 * 60_000;
  else if (r.status === 0 || r.status >= 500) state.waitUntil = now + 60_000;
  else {
    state.waitUntil = now + 10 * 60_000;
    state.error = { status: r.status, at: now };
    console.error(
      `chat-bot: bot ${botId} ${what} for migration "${migration}" refused (HTTP ${r.status})`,
    );
  }
}

// ---------------------------------------------------------------------------------------------
// Inbound
// ---------------------------------------------------------------------------------------------

export interface ChatEvent {
  event_id?: string;
  type?: string;
  room?: string;
  thread?: string;
  message?: {
    id?: number;
    text?: string;
    reply_to?: number | null;
    from?: { kind?: string; name?: string; handle?: string };
  };
}

export type Decision =
  | { q: string; answer: string; note?: string }
  | { q: string; refused: "hub" | "unknown" };

/** `@tag` mentions at the start of a line are how the room addresses the bot; they are not part of the answer. */
const stripMentions = (s: string) => s.replace(/^(?:\s*@[\w.-]+)+/, "").trim();

/**
 * Pure: the answer(s) a reply carries for the questions of ONE posted line. Only an option of the
 * question or an approval word is recognised; anything else is `refused`, never stored. A quoted
 * "aprovar" inside a sentence is not an approval: the whole reply (or the whole `N:` line) must be it.
 */
export function parseReply(text: string, listed: Question[]): Decision[] {
  const body = stripMentions(text);
  const lines = body
    .split(/\n/)
    .map((l) => stripMentions(l))
    .filter(Boolean);
  const perQuestion = new Map<number, string>();
  for (const l of lines) {
    const m = /^(\d{1,2})\s*[:.)-]\s*(.+)$/.exec(l);
    if (m) perQuestion.set(Number(m[1]) - 1, (m[2] as string).trim());
  }
  // One listed question may be answered with just the word, no number.
  if (listed.length === 1 && perQuestion.size === 0 && body) perQuestion.set(0, body);
  const out: Decision[] = [];
  for (const [idx, raw] of perQuestion) {
    const q = listed[idx];
    if (!q) continue;
    out.push(decide(q, raw));
  }
  return out;
}

function decide(q: Question, raw: string): Decision {
  const options = q.options ?? [];
  const text = raw.trim().replace(/[.!]+$/, "");
  if (options.length) {
    const n = /^\d{1,2}$/.test(text) ? Number(text) : 0;
    if (n >= 1 && n <= options.length) return { q: q.id, answer: options[n - 1] as string };
    const hit = options.find((o) => o.trim().toLowerCase() === text.toLowerCase());
    return hit ? { q: q.id, answer: hit } : { q: q.id, refused: "unknown" };
  }
  if (q.kind === "hard-stop") {
    if (/^aprovar$/i.test(text)) return { q: q.id, answer: "aprovado" };
    const deny = /^negar(?:\s*:\s*([\s\S]*))?$/i.exec(text);
    if (deny)
      return {
        q: q.id,
        answer: "negado",
        ...(deny[1]?.trim() ? { note: clip(deny[1], 500) } : {}),
      };
    return { q: q.id, refused: "unknown" };
  }
  return { q: q.id, refused: "hub" };
}

export interface InboundDeps {
  cfg: ChatConfig;
  client: ChatClient;
  file: string;
  /** Where each local migration's `.parity` lives, by id. A migration this hub does not hold is not here. */
  dirOf: (migration: string) => string | null;
  link: (id: string) => string | null;
  /** The hub's own address, for a mention that is not about any migration. */
  root: () => string | null;
  /** The local migrations a person can talk to (id, display name, `.parity` dir). */
  migrations: () => { id: string; name: string; dir: string }[];
  /** Nudges the migration's idle session: the one resume the hub has (`wakeSession`). Tests inject it. */
  wake: (dir: string) => WakeResult;
  /** Starts the run the hub itself drives: the button's own function, so its refusals are the same. */
  start: (dir: string) => Promise<{ ok: true } | { ok: false; running?: true; error: string }>;
}

/** Remembers a line of ours that is not a question, so a reply to it is never read as an answer. */
function rememberOther(file: string, id: string): void {
  const s = readChatState(file);
  s.others.push(id);
  writeChatState(file, s);
}

/** A display name from the event: short, one line, no control characters. It is a label, never an identity. */
const personName = (n: unknown) =>
  clip(
    [...String(n ?? "")]
      .map((c) => (c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127 ? " " : c))
      .join(""),
    80,
  ) || "chat";

/**
 * Handles one verified, fresh, not-yet-seen delivery. Returns what it did (for the tests); the route
 * has already answered 200, so nothing here can make deco.chat retry.
 */
export async function handleEvent(
  ev: ChatEvent,
  d: InboundDeps,
): Promise<
  "ignored" | "hub-link" | "answered" | "already" | "refused" | "mixed" | "status" | "queued" | "resumed" | "denied"
> {
  const msg = ev.message;
  if (ev.type !== "message" || !msg || typeof msg.id !== "number" || typeof msg.text !== "string")
    return "ignored";
  // Only a person answers. A line from an agent could be a prompt-injected one.
  if (msg.from?.kind !== "person") return "ignored";
  const state = readChatState(d.file);
  const line = msg.reply_to != null ? state.messages[String(msg.reply_to)] : undefined;
  const dir = line ? d.dirOf(line.migration) : null;
  const post = async (text: string) => {
    const r = await d.client.post({
      text,
      ...(ev.thread ? { thread: ev.thread } : {}),
      reply_to: msg.id as number,
      client_id: clientId(`re:${ev.event_id ?? msg.id}`),
    });
    // Our own reply carries no question: a "valeu" under it must not get an answer of its own.
    if (r.ok && r.body.id !== undefined) rememberOther(d.file, String(r.body.id));
    return r;
  };
  // Inside a migration's own thread everything said to the bot belongs to that migration, a reply to
  // one of our lines included; a reply to a line that asks nothing, anywhere else, has nothing to answer.
  const migs = d.migrations();
  const inThread = ev.thread ? migs.find((m) => readChat(m.dir).thread?.id === ev.thread) : undefined;
  if (!inThread && msg.reply_to != null && state.others.includes(String(msg.reply_to))) return "ignored";
  // A question of a migration this hub does not hold (a remote one, or another machine's): silently ignored.
  if (line && !dir) return "ignored";
  if (!line) return talk(ev, msg as TalkMsg, d, post, inThread ?? null, migs);
  if (!dir) return "ignored";
  await d.client.ack({ message_id: msg.id, status: "doing" });
  const all = readQuestions(dir);
  const listed = line.questions.map((id) => all.find((q) => q.id === id) ?? ({ id } as Question));
  const by = personName(msg.from?.name);
  const decisions = parseReply(msg.text, listed);
  const notes: string[] = [];
  let answered = 0;
  let already = 0;
  let refused = 0;
  for (const dec of decisions) {
    if ("refused" in dec) {
      refused++;
      notes.push(
        dec.refused === "hub"
          ? `${dec.q}: essa pergunta é respondida pelo hub${d.link(line.migration) ? `: ${d.link(line.migration)}` : ""}.`
          : `${dec.q}: não reconheci a resposta (use o número ou o texto de uma opção, ou aprovar / negar: motivo).`,
      );
      continue;
    }
    const r = answerQuestion(dir, dec.q, dec.answer, {
      by,
      via: "chat",
      ...(dec.note ? { note: dec.note } : {}),
    });
    if (r.ok) {
      answered++;
      notes.push(`${dec.q}: registrado "${dec.answer}" por ${by}.`);
    } else {
      const was = readQuestions(dir).find((q) => q.id === dec.q);
      if (was?.status === "answered") {
        already++;
        notes.push(`${dec.q}: já respondida por ${clip(was.by ?? "alguém", 60)}.`);
      } else {
        refused++;
        notes.push(`${dec.q}: não deu para registrar.`);
      }
    }
  }
  if (!decisions.length) {
    refused++;
    notes.push(
      "Não encontrei uma resposta para nenhuma pergunta. Responda com o número da opção ou `aprovar` / `negar: <motivo>`.",
    );
  }
  // An answer already written is never undone by a failed courtesy line.
  await post(notes.join("\n")).catch(() => undefined);
  await d.client.ack({ message_id: msg.id, status: "done" }).catch(() => undefined);
  if (answered && !already && !refused) return "answered";
  if (!answered && already && !refused) return "already";
  if (!answered && !already) return "refused";
  return "mixed";
}

type TalkMsg = { id: number; text: string; from?: { name?: string; handle?: string } };
type Post = (text: string) => Promise<Reply>;

const cleanHandle = (h: unknown) => (typeof h === "string" ? h.replace(/^@/, "").toLowerCase() : "");

/**
 * A person talking TO a migration (not answering one of its questions). The target is the migration
 * whose thread this is, or the one a main-line mention names; with neither, the reply lists them and
 * writes nothing. Three things can be said: ask for the status (answered here, no LLM), `retomar`
 * (allowed people only), anything else (queued for the agent as untrusted text, answered later with
 * `parity chat say`). One post per event: deco.chat pauses a thread after a short run of bot lines.
 */
async function talk(
  ev: ChatEvent,
  msg: TalkMsg,
  d: InboundDeps,
  post: Post,
  inThread: { id: string; name: string; dir: string } | null,
  migs: { id: string; name: string; dir: string }[],
): Promise<"ignored" | "hub-link" | "status" | "queued" | "resumed" | "denied" | "refused"> {
  const hub = d.root();
  let target = inThread;
  if (!target) {
    const hit = nameMatch(msg.text, migs);
    if (hit && hit !== "many") target = hit;
  }
  if (!target) {
    const reply = asksNewMigration(msg.text)
      ? `Começar uma migração nova não dá por aqui ainda.${hub ? ` Use o assistente do hub: ${hub}` : ""}`
      : migs.length
        ? `Não sei de qual migração você fala. Migrações: ${migs.map((m) => m.name).join(", ")}. Cite o nome ("@parity ${migs[0]?.name} como está?") ou escreva na thread dela.${hub ? ` Hub: ${hub}` : ""}`
        : `Não há migrações neste hub.${hub ? ` Hub: ${hub}` : ""}`;
    await post(reply).catch(() => undefined);
    return "hub-link";
  }
  const intent = classify(msg.text, inThread ? [] : [target.id, target.name]);
  // A "valeu" under one of our lines is not a question for the agent.
  if (intent === "thanks") return "ignored";
  const cfg = readChat(target.dir);
  const link = d.link(target.id);
  const by = personName(msg.from?.name);
  await d.client.ack({ message_id: msg.id, status: "doing" });

  // Where the answer goes: the thread the person is in; from the main line, the migration's own thread
  // (opened now when it does not exist yet, with the same keys the sink uses, so it is never opened twice).
  let thread = inThread ? ev.thread : cfg.thread?.id;
  if (!thread) thread = await openThread(d, target, readChatState(d.file));
  const say = async (text: string) => {
    if (!thread) return;
    const r = await d.client.post({
      text,
      thread,
      ...(inThread ? { reply_to: msg.id } : {}),
      client_id: clientId(`re:${ev.event_id ?? msg.id}`),
    });
    if (r.ok && r.body.id !== undefined) rememberOther(d.file, String(r.body.id));
  };
  const finish = async () => {
    await d.client.ack({ message_id: msg.id, status: "done" }).catch(() => undefined);
  };
  if (!thread) {
    await post("Não consegui abrir a thread dessa migração agora; tente de novo daqui a pouco.").catch(
      () => undefined,
    );
    return "hub-link";
  }

  if (intent === "status") {
    await say(statusBlock(target.dir, target.name, link)).catch(() => undefined);
    await finish();
    return "status";
  }

  const events = readEvents(target.dir);
  const run = events.length ? runState(events).status : "no-events";
  // The hub's code drives this one: there is no session to wake and none that reads a message (session-ask.ts).
  const byHub = events.some((e) => e.type === "run-loop-start") && !messageReader(events, "orchestrator", target.dir);
  if (intent === "resume") {
    const handle = cleanHandle(msg.from?.handle);
    const allowed = [...new Set([...(cfg.allow ?? []), ...(cfg.mention ?? [])].map(cleanHandle))];
    if (!handle || !allowed.includes(handle)) {
      await say(
        allowed.length
          ? `Só ${allowed.map((h) => `@${h}`).join(", ")} podem retomar.`
          : "Ninguém está autorizado a retomar por aqui: liste os handles em `chat.allow` da migração no hub.",
      ).catch(() => undefined);
      await finish();
      return "denied";
    }
    if (byHub) {
      const r = await d.start(target.dir);
      await say(
        r.ok
          ? `Retomando a migração (pedido de ${by}).`
          : r.running
            ? "A migração já está rodando; nada a retomar."
            : `Não retomei: ${clip(r.error, 400)}${link ? ` Hub: ${link}` : ""}`,
      ).catch(() => undefined);
      await finish();
      return r.ok || r.running ? "resumed" : "refused";
    }
    if (run === "running" || run === "waiting") {
      await say("A migração já está rodando; nada a retomar.").catch(() => undefined);
      await finish();
      return "resumed";
    }
    const w = d.wake(target.dir);
    await say(
      w === "woken"
        ? `Retomando a migração (pedido de ${by}).`
        : w === "no-pane"
          ? `Não há uma sessão aberta para acordar.${link ? ` Retome pelo hub: ${link}` : ""}`
          : `Não consegui acordar a sessão (${w}).${link ? ` Retome pelo hub: ${link}` : ""}`,
    ).catch(() => undefined);
    await finish();
    return "resumed";
  }

  if (byHub) {
    await say(
      `Quem conduz esta migração é o hub, e nenhum agente lê mensagens daqui ainda: não registrei o seu texto. Por aqui dá para pedir \`status\`, \`retomar\` e responder perguntas.${link ? ` Para perguntar ou pedir algo, use o hub: ${link}` : ""}`,
    ).catch(() => undefined);
    await finish();
    return "refused";
  }

  // Anything else is for the agent: queued as data, answered later with `parity chat say`.
  appendChatMessage(target.dir, msg.text.replace(/(?:^|\s)@[\w.-]+/g, " ").trim().slice(0, 2000), by, msg.id);
  d.wake(target.dir);
  const done = readStatePhase(target.dir) === "done";
  await say(
    done
      ? `A migração está concluída; registrei sua mensagem, mas ninguém está rodando para responder.${link ? ` Hub: ${link}` : ""}`
      : run === "paused" || run === "stopped"
        ? `A migração está ${run === "paused" ? "pausada" : "parada"}: registrei sua mensagem e o agente responde aqui quando voltar. Quem tem permissão pode dizer \`retomar\`${link ? `, ou retome pelo hub: ${link}` : ""}.`
        : "Recebi — o agente responde aqui quando terminar o passo atual.",
  ).catch(() => undefined);
  return "queued";
}

const readStatePhase = (dir: string): string | null => {
  try {
    const p = (JSON.parse(readFileSync(join(dir, "migration.json"), "utf8")) as { phase?: unknown }).phase;
    return typeof p === "string" ? p : null;
  } catch {
    return null;
  }
};

/** Opens "Migração <name>" for a migration the sink has not reached yet; the sink's own keys make a repeat a no-op. */
async function openThread(
  d: InboundDeps,
  m: { id: string; name: string; dir: string },
  state: ChatState,
): Promise<string | undefined> {
  const gen = state.gen[m.id] ?? 1;
  const title = `Migração ${clip(m.name, 80)}${gen > 1 ? ` (${gen})` : ""}`;
  const main = await d.client.post({ text: title, client_id: clientId(`main:${m.id}:${gen}`) });
  if (!main.ok) return undefined;
  const mainId = Number(main.body.id);
  rememberOther(d.file, String(mainId));
  const t = await d.client.thread({
    from_message_id: mainId,
    title,
    client_id: clientId(`thread:${m.id}:${gen}`),
  });
  if (!t.ok || typeof t.body.thread !== "string" || t.body.done === true) return undefined;
  writeChatConfig(m.dir, { thread: { main: mainId, id: t.body.thread } });
  return t.body.thread;
}

/**
 * The agent answering in its migration's thread (`parity chat say` → the hub's `POST /api/chat/say`).
 * One post, in the thread the migration already has; when the answer is to a person's line, that line
 * is acked `done`. The bot token stays in the hub: the agent only ever holds the hub token.
 */
export async function chatSay(
  cfg: ChatConfig,
  client: ChatClient,
  file: string,
  o: { id: string; dir: string; text: string; replyTo?: number; now?: number },
): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
  const thread = readChat(o.dir).thread?.id;
  if (!thread) return { ok: false, status: 409, error: "esta migração ainda não tem thread no deco.chat" };
  const text = o.text.trim().slice(0, 12_000);
  if (!text) return { ok: false, status: 400, error: "texto vazio" };
  const r = await client.post({
    text,
    thread,
    ...(o.replyTo ? { reply_to: o.replyTo } : {}),
    // A retry of the same answer inside ten minutes is the same post; a later identical one is new.
    client_id: clientId(`say:${o.id}:${o.replyTo ?? 0}:${Math.floor((o.now ?? Date.now()) / 600_000)}:${text}`),
  });
  if (!r.ok) {
    if (r.status === 410) writeChatConfig(o.dir, { thread: null });
    return { ok: false, status: r.status === 409 || r.status === 429 ? 503 : 502, error: `deco.chat recusou o post (HTTP ${r.status})` };
  }
  if (r.body.id !== undefined) rememberOther(file, String(r.body.id));
  if (o.replyTo) await client.ack({ message_id: o.replyTo, status: "done" }).catch(() => undefined);
  return { ok: true };
}

/** Marks a delivery id seen and tells whether it was new. A retry of a handled delivery is a no-op. */
export function firstDelivery(file: string, id: string): boolean {
  const s = readChatState(file);
  if (s.deliveries.includes(id)) return false;
  s.deliveries.push(id);
  writeChatState(file, s);
  return true;
}

/**
 * Remembers the outcome of a "Testar", so the page can say "conectado" without posting again. `epoch` is the
 * one the test started in: a test of values that were changed meanwhile is dropped.
 */
export function recordChatCheck(
  file: string,
  c: { ok: boolean; status: number; at: number },
  epoch: number | undefined,
): void {
  const s = readChatState(file);
  if (s.epoch !== epoch) return;
  s.lastCheck = c;
  writeChatState(file, s);
}

/** A verified, in-window delivery arrived (whatever it says): inbound works. */
export function recordInbound(file: string, at: number): void {
  const s = readChatState(file);
  s.lastInboundAt = at;
  writeChatState(file, s);
}

/**
 * A passed test, or a 4xx, says nothing about a different room, bot or token: forget both when the
 * connection settings change, and lift the backoff the old values earned so the new ones are tried now.
 */
export function clearChatCheck(file: string): void {
  const s = readChatState(file);
  s.epoch = (s.epoch ?? 0) + 1;
  s.lastCheck = undefined;
  s.error = undefined;
  s.waitUntil = 0;
  writeChatState(file, s);
}

/**
 * `https://<host>/b/<room>` (the link deco.chat shows for a room) → the two settings it holds: the
 * origin the bot API lives on and the room id. Pure. https only: the bot token travels to this host.
 */
export function parseChatRoomLink(
  link: string,
): { ok: true; url: string; room: string } | { ok: false; error: string } {
  let u: URL;
  try {
    u = new URL(link.trim());
  } catch {
    return {
      ok: false,
      error:
        "isso não parece um link. Cole o endereço da sala, como https://chat.exemplo.com/b/<sala>",
    };
  }
  if (u.protocol !== "https:")
    return { ok: false, error: "o link da sala precisa começar com https://" };
  const m = /^\/b\/([A-Za-z0-9_-]{1,120})\/?$/.exec(u.pathname);
  if (!m)
    return { ok: false, error: "não achei a sala nesse link: ele precisa terminar em /b/<sala>" };
  return { ok: true, url: u.origin, room: m[1] as string };
}

/** What a refusal means to someone who never read the bot API. 0 = no answer at all. */
export function explainChatStatus(status: number): string {
  if (status === 0)
    return "o deco.chat não respondeu: confira o endereço da sala ou se o deco.chat está no ar";
  if (status === 401)
    return "token errado: copie de novo o token que o deco.chat mostrou ao adicionar o bot";
  if (status === 403)
    return "o bot não tem permissão nesta sala: confira se ele foi adicionado a ela";
  if (status === 404)
    return "bot não instalado nesta sala (ou o id do bot está errado): confira o id e a sala";
  if (status === 413) return "o deco.chat recusou a mensagem por ser grande demais";
  if (status === 429)
    return "o deco.chat pediu para esperar um pouco: tente de novo em alguns minutos";
  if (status >= 500)
    return `o deco.chat está com problema do lado dele (HTTP ${status}): tente de novo mais tarde`;
  return `o deco.chat recusou o teste (HTTP ${status})`;
}

/** Polls like the webhook notifier: `cfg` is read every tick (the settings page changes it while the hub runs). */
export function startChatSink(o: {
  cfg: () => ChatConfig | null;
  fetch?: ChatFetch;
  file: string;
  watched: () => Promise<ChatWatched[]>;
  link: (id: string) => string | null;
  everyMs?: number;
}): () => void {
  let busy = false;
  const tick = async () => {
    const cfg = o.cfg();
    if (!cfg || busy) return;
    busy = true;
    try {
      await chatTick({
        cfg,
        client: chatClient(cfg, o.fetch),
        file: o.file,
        watched: o.watched,
        link: o.link,
      });
    } catch (e) {
      // The message can quote a URL; the token is only ever in a header, so it cannot be here.
      console.error(`chat-bot: ${(e as Error).name}`);
    } finally {
      busy = false;
    }
  };
  void tick();
  const t = setInterval(() => void tick(), o.everyMs ?? 60_000);
  t.unref?.();
  return () => clearInterval(t);
}

/**
 * The settings page's "Testar": one line in the room, in a test thread. Everything carries a
 * `client_id` that is fixed for the day, so pressing it ten times posts once and never fills the room.
 */
export async function testChat(
  cfg: ChatConfig,
  doFetch?: ChatFetch,
  day = new Date().toISOString().slice(0, 10),
): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
  const c = chatClient(cfg, doFetch);
  const fail = (status: number) => ({
    ok: false as const,
    status,
    error: explainChatStatus(status),
  });
  const main = await c.post({
    text: `parity · teste do bot (${day})`,
    client_id: clientId(`test-main:${day}`),
  });
  if (!main.ok) return fail(main.status);
  const t = await c.thread({
    from_message_id: Number(main.body.id),
    title: `parity · teste (${day})`,
    client_id: clientId(`test-thread:${day}`),
  });
  if (!t.ok || typeof t.body.thread !== "string") return fail(t.status);
  const r = await c.post({
    text: "o parity bot chegou até aqui.",
    thread: t.body.thread,
    client_id: clientId(`test-line:${day}`),
  });
  return r.ok ? { ok: true } : fail(r.status);
}
