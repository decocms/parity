/**
 * Reads token usage out of a Claude Code transcript (JSONL). Structural fields
 * only: `type`, `message.id`, `message.model`, `message.usage`, `timestamp`,
 * and tool_use / tool_result block shapes. Message text, tool inputs and tool
 * results are never kept, only their sizes.
 *
 * Verified shape (read from real transcripts, subagent and main): one assistant
 * message is written as SEVERAL lines, one per content block (thinking,
 * text, tool_use), each repeating the same `message.id` and the same `usage`.
 * Counting lines would multiply the cost by the block count, so each id is
 * counted once. Check against an independent number: for a finished subagent,
 * the unique tool_use ids equalled the Agent tool result's `totalToolUseCount`,
 * and the last message's input+output+cache tokens equalled its `totalTokens`.
 */
import { readFileSync } from "node:fs";

export interface Tokens {
  input: number;
  output: number;
  cacheRead: number;
  cacheCreation: number;
  /** Of `cacheCreation`, the part written to the 1-hour cache, and the part the transcript split at all
   *  (`usage.cache_creation.ephemeral_5m/1h`): the two writes are priced differently. Absent when no
   *  message carried the split. */
  cacheCreation1h?: number;
  cacheSplit?: number;
  total: number;
}

export interface TranscriptUsage {
  /** Distinct assistant messages with usage. */
  turns: number;
  model?: string;
  tokens: Tokens;
  byModel: Record<string, Tokens>;
  /** Input-side tokens (fresh + cache read + cache creation) of the first and last turn: the context the run started and ended with. */
  firstInput: number;
  lastInput: number;
  /** One entry per message, for attributing spend to a phase or round by time. */
  messages: Array<{ ts: number; tokens: Tokens; model?: string }>;
  /**
   * Compaction markers (`type: "system", subtype: "compact_boundary"`, with
   * `compactMetadata.preTokens` = the context size it compacted). Empty means
   * "no marker seen", which is NOT the same as "never compacted": the markers
   * are not part of any documented transcript contract.
   */
  compactions: Array<{ ts: number; preTokens?: number }>;
  /** Estimate of what entered the context per tool: result text length, NOT billed tokens. */
  tools: Record<string, { calls: number; resultBytes: number }>;
  /** Bash calls that ran a hand-written script (`node|bun|python <file>` or a heredoc into an interpreter). */
  scripts: number;
}

/**
 * A script an agent wrote and ran instead of asking the CLI. Inline one-liners
 * (`node -e`) and `bun run <package-script>` are not scripts: the first needs a
 * file extension or a heredoc after the interpreter.
 */
const SCRIPT_RUN =
  /(?:^|[;&|(\n])\s*(?:node|bun(?:\s+run)?|tsx|deno\s+run|python3?)\s+(?:-\s+)?(?:<<|[^\s<>|;&]+\.(?:[cm]?[jt]s|py)\b)/;
export const isScriptRun = (cmd: unknown): boolean =>
  typeof cmd === "string" && SCRIPT_RUN.test(cmd);

/** What a turn re-reads: the context size entering it. */
export const inputSide = (t: Tokens) => t.input + t.cacheRead + t.cacheCreation;

export const zeroTokens = (): Tokens => ({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheCreation: 0,
  total: 0,
});

export function addTokens(a: Tokens, b: Tokens): Tokens {
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheCreation: a.cacheCreation + b.cacheCreation,
    ...(a.cacheSplit !== undefined || b.cacheSplit !== undefined
      ? {
          cacheCreation1h: (a.cacheCreation1h ?? 0) + (b.cacheCreation1h ?? 0),
          cacheSplit: (a.cacheSplit ?? 0) + (b.cacheSplit ?? 0),
        }
      : {}),
    total: a.total + b.total,
  };
}

const n = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

function toTokens(u: Record<string, unknown>): Tokens {
  const t = {
    input: n(u.input_tokens),
    output: n(u.output_tokens),
    cacheRead: n(u.cache_read_input_tokens),
    cacheCreation: n(u.cache_creation_input_tokens),
    total: 0,
  };
  t.total = t.input + t.output + t.cacheRead + t.cacheCreation;
  const split = u.cache_creation as Record<string, unknown> | undefined;
  if (split && typeof split === "object") {
    const five = n(split.ephemeral_5m_input_tokens);
    const hour = n(split.ephemeral_1h_input_tokens);
    return { ...t, cacheCreation1h: hour, cacheSplit: five + hour };
  }
  return t;
}

const sizeOf = (c: unknown): number =>
  typeof c === "string"
    ? c.length
    : Array.isArray(c)
      ? c.reduce(
          (s: number, b: { text?: unknown }) =>
            s + (typeof b?.text === "string" ? b.text.length : JSON.stringify(b ?? "").length),
          0,
        )
      : 0;

/** Null when no assistant message carried usage — "not measured", never zero. */
export function parseTranscript(text: string): TranscriptUsage | null {
  const msgs = new Map<string, { ts: number; tokens: Tokens; model?: string }>();
  const toolNames = new Map<string, string>();
  const seenResults = new Set<string>();
  const tools: TranscriptUsage["tools"] = {};
  const compactions: TranscriptUsage["compactions"] = [];
  let scripts = 0;
  let anon = 0;

  for (const line of text.split("\n")) {
    if (!line) continue;
    // biome-ignore lint/suspicious/noExplicitAny: structural read of foreign JSON
    let o: any;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    const m = o?.message;
    if (o?.type === "system" && o.subtype === "compact_boundary") {
      const ts = Date.parse(o.timestamp);
      const pre = o.compactMetadata?.preTokens;
      compactions.push({
        ts: Number.isFinite(ts) ? ts : 0,
        preTokens: typeof pre === "number" && Number.isFinite(pre) ? pre : undefined,
      });
    } else if (o?.type === "assistant" && m && typeof m === "object") {
      for (const b of Array.isArray(m.content) ? m.content : []) {
        if (b?.type === "tool_use" && typeof b.id === "string" && !toolNames.has(b.id)) {
          toolNames.set(b.id, String(b.name));
          tools[String(b.name)] = tools[String(b.name)] ?? { calls: 0, resultBytes: 0 };
          const t = tools[String(b.name)] as { calls: number; resultBytes: number };
          t.calls++;
          if (b.name === "Bash" && isScriptRun(b.input?.command)) scripts++;
        }
      }
      if (m.usage && typeof m.usage === "object") {
        const ts = Date.parse(o.timestamp);
        // Later lines of the same id win: a streamed message's last usage is final.
        msgs.set(typeof m.id === "string" ? m.id : `anon-${anon++}`, {
          ts: Number.isFinite(ts) ? ts : 0,
          tokens: toTokens(m.usage),
          model: typeof m.model === "string" ? m.model : undefined,
        });
      }
    } else if (o?.type === "user" && Array.isArray(m?.content)) {
      for (const b of m.content) {
        if (b?.type !== "tool_result" || seenResults.has(b.tool_use_id)) continue;
        seenResults.add(b.tool_use_id);
        const name = toolNames.get(b.tool_use_id);
        const tl = name ? tools[name] : undefined;
        if (tl) tl.resultBytes += sizeOf(b.content);
      }
    }
  }
  const messages = [...msgs.values()];
  const first = messages[0];
  const last = messages.at(-1);
  if (!first || !last) return null;
  const byModel: Record<string, Tokens> = {};
  let tokens = zeroTokens();
  for (const x of messages) {
    tokens = addTokens(tokens, x.tokens);
    const k = x.model ?? "unknown";
    byModel[k] = addTokens(byModel[k] ?? zeroTokens(), x.tokens);
  }
  return {
    turns: messages.length,
    model: last.model,
    tokens,
    byModel,
    firstInput: inputSide(first.tokens),
    lastInput: inputSide(last.tokens),
    messages,
    compactions,
    tools,
    scripts,
  };
}

/** Null on a missing or unreadable file. */
export function readTranscript(path: string): TranscriptUsage | null {
  try {
    return parseTranscript(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

/**
 * Combine several transcripts (a resumed migration spans sessions) and keep
 * only messages inside [from, to]. Tool sizes carry no timestamps, so they are
 * summed whole: a window narrower than the transcript overstates them.
 */
export function mergeUsage(
  list: TranscriptUsage[],
  from: number,
  to: number,
): TranscriptUsage | null {
  const messages = list
    .flatMap((u) => u.messages)
    .filter((m) => m.ts >= from && m.ts <= to)
    .sort((a, b) => a.ts - b.ts);
  const first = messages[0];
  const last = messages.at(-1);
  if (!first || !last) return null;
  const byModel: Record<string, Tokens> = {};
  let tokens = zeroTokens();
  for (const m of messages) {
    tokens = addTokens(tokens, m.tokens);
    const k = m.model ?? "unknown";
    byModel[k] = addTokens(byModel[k] ?? zeroTokens(), m.tokens);
  }
  const tools: TranscriptUsage["tools"] = {};
  for (const u of list)
    for (const [k, t] of Object.entries(u.tools)) {
      tools[k] = tools[k] ?? { calls: 0, resultBytes: 0 };
      const x = tools[k] as { calls: number; resultBytes: number };
      x.calls += t.calls;
      x.resultBytes += t.resultBytes;
    }
  const side = (t: Tokens) => t.input + t.cacheRead + t.cacheCreation;
  return {
    turns: messages.length,
    model: last.model,
    tokens,
    byModel,
    firstInput: side(first.tokens),
    lastInput: side(last.tokens),
    messages,
    compactions: list
      .flatMap((u) => u.compactions)
      .filter((c) => c.ts >= from && c.ts <= to)
      .sort((a, b) => a.ts - b.ts),
    tools,
    scripts: list.reduce((n, u) => n + u.scripts, 0),
  };
}
