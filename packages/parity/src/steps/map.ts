/**
 * One Agent SDK message → the steps it stands for (#904). Pure: the ledger owns ids, time and disk.
 *
 * Nothing the SDK sends is dropped by accident. A type or subtype this file has never heard of, or a
 * known one whose shape changed, is an `unknown` step with the message in it. The two tables below
 * are typed against the SDK's own union, so an upgrade that ADDS a message fails `tsc` until someone
 * decides what it means.
 */
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";

/** The subagent a step happened in (or, for a `subagent-*` step, the one that launched it). */
export interface StepAgent {
  id: string | null;
  type: string | null;
  /** The tool call that spawned it. */
  toolUseId: string | null;
}

interface StepBase {
  toolUseId?: string | null;
  /** null = the dispatch's main thread. */
  parentAgent?: StepAgent | null;
}

/** Steps the SDK stream does not carry: the caller of `query()` records them itself. */
export type CallerStep = StepBase &
  (
    | { type: "router-decision"; decision: unknown; reason: string; state: unknown }
    | { type: "permission-requested"; toolName: string; input?: unknown; reason?: string }
    | {
        type: "permission-resolved";
        toolName: string;
        outcome: "allow" | "deny" | "parked";
        by?: string;
        reason?: string;
      }
    /** A `PreToolUse` hook's denial: the SDK sends no `permission_denied` for those. */
    | { type: "permission-denied"; toolName: string; reason: string }
  );

type SdkStepType =
  | "text"
  | "reasoning"
  | "prompt"
  | "tool-start"
  | "tool-end"
  | "permission-denied"
  | "api-retry"
  | "rate-limit"
  | "compaction"
  | "subagent-start"
  | "subagent-end"
  | "result"
  | "session"
  | "unknown";

export interface SdkStep extends StepBase {
  type: SdkStepType;
  [field: string]: unknown;
}

/**
 * `mapped`: has its own case below. `session`: kept whole as a `session` step. `repeat`: makes no
 * step, because another message delivers the same content complete (deltas, ticks, progress).
 */
type Fate = "mapped" | "session" | "repeat";

const MESSAGE: Record<Exclude<SDKMessage["type"], "system">, Fate> = {
  assistant: "mapped",
  user: "mapped",
  result: "mapped",
  rate_limit_event: "mapped",
  tool_progress: "mapped",
  // Partial deltas: the whole block follows in an `assistant` message. Recording the pieces would
  // also split a secret over two lines, where no pattern can see it.
  stream_event: "repeat",
  auth_status: "session",
  tool_use_summary: "session",
  prompt_suggestion: "session",
  conversation_reset: "session",
};

const SYSTEM: Record<Extract<SDKMessage, { type: "system" }>["subtype"], Fate> = {
  init: "mapped",
  api_retry: "mapped",
  status: "mapped",
  compact_boundary: "mapped",
  permission_denied: "mapped",
  task_started: "mapped",
  task_notification: "mapped",
  task_progress: "repeat",
  hook_progress: "repeat",
  thinking_tokens: "repeat",
  background_tasks_changed: "repeat",
  commands_changed: "repeat",
  task_updated: "session",
  hook_started: "session",
  hook_response: "session",
  control_request_progress: "session",
  model_refusal_fallback: "session",
  model_refusal_no_fallback: "session",
  local_command_output: "session",
  plugin_install: "session",
  session_state_changed: "session",
  worker_shutting_down: "session",
  notification: "session",
  files_persisted: "session",
  memory_recall: "session",
  elicitation_complete: "session",
  mirror_error: "session",
  informational: "session",
  session_writes_lost: "session",
};

const own = (table: Record<string, Fate>, key: unknown): Fate | undefined =>
  typeof key === "string" && Object.hasOwn(table, key) ? table[key] : undefined;

const unknownStep = (raw: unknown, parentAgent: StepAgent | null = null): SdkStep => {
  const m = (raw ?? {}) as { type?: unknown; subtype?: unknown };
  return { type: "unknown", parentAgent, sdkType: m.type, sdkSubtype: m.subtype, raw };
};

/**
 * @param subagents task id → agent type of the subagents started so far. A `task_notification` does
 * not say whether the task that ended was a subagent or a background shell; its start did.
 */
export function mapMessage(
  message: unknown,
  subagents: ReadonlyMap<string, string | null> = new Map(),
): SdkStep[] {
  const { type, subtype } = (message ?? {}) as { type?: unknown; subtype?: unknown };
  const fate = type === "system" ? own(SYSTEM, subtype) : own(MESSAGE, type);
  if (fate === "repeat") return [];
  if (fate === "session")
    return [{ type: "session", event: type === "system" ? subtype : type, raw: message }];
  if (fate === undefined) return [unknownStep(message)];
  try {
    return mapKnown(message as SDKMessage, subagents);
  } catch {
    // A known type without the fields its types promise: the CLI is newer or older than the SDK.
    return [unknownStep(message)];
  }
}

function mapKnown(m: SDKMessage, subagents: ReadonlyMap<string, string | null>): SdkStep[] {
  // By `agent_id` first: a resumed subagent keeps it, while the tool call that resumed it is not
  // the `parent_tool_use_id` its messages carry.
  const agent = (id?: string | null, type?: string, toolUseId?: string | null): StepAgent | null =>
    id || toolUseId
      ? {
          id: id ?? null,
          type: type ?? subagents.get(id ?? "") ?? null,
          toolUseId: toolUseId ?? null,
        }
      : null;

  switch (m.type) {
    case "assistant": {
      const parentAgent = agent(m.agent_id, m.subagent_type, m.parent_tool_use_id);
      const steps = m.message.content.map((b) => ({
        ...mapBlock(b, parentAgent),
        ...(m.error ? { error: m.error } : {}),
      }));
      return steps.length ? steps : [unknownStep(m, parentAgent)];
    }
    case "user": {
      const parentAgent =
        "agent_id" in m || "subagent_type" in m
          ? agent(m.agent_id, m.subagent_type, m.parent_tool_use_id)
          : agent(null, undefined, m.parent_tool_use_id);
      const { content } = m.message;
      const blocks =
        typeof content === "string" ? [{ type: "text" as const, text: content }] : content;
      const steps = blocks.map((b): SdkStep => {
        if (b.type === "tool_result")
          return {
            type: "tool-end",
            toolUseId: b.tool_use_id,
            parentAgent,
            isError: b.is_error === true,
            output: b.content,
          };
        const prompt = b.type === "text" ? { text: b.text } : { content: b };
        return { type: "prompt", parentAgent, synthetic: m.isSynthetic === true, ...prompt };
      });
      return steps.length ? steps : [unknownStep(m, parentAgent)];
    }
    case "result":
      return [
        {
          type: "result",
          status: m.subtype,
          isError: m.is_error,
          sessionId: m.session_id,
          turns: m.num_turns,
          durationMs: m.duration_ms,
          costUsd: m.total_cost_usd,
          // Not `usage`: that is the main loop only, so a dispatch with subagents would under-report.
          usageByModel: m.modelUsage,
          stopReason: m.stop_reason,
          terminalReason: m.terminal_reason,
          permissionDenials: m.permission_denials,
          ...(m.subtype === "success" ? { text: m.result } : { errors: m.errors }),
        },
      ];
    case "rate_limit_event":
      return [{ type: "rate-limit", limit: m.rate_limit_info }];
    case "tool_progress":
      // A tick of a running tool, except when it says that the subagent under it is retrying.
      return m.subagent_retry
        ? [
            {
              type: "api-retry",
              parentAgent: agent(m.subagent_retry.agent_id, m.subagent_type, m.tool_use_id),
              attempt: m.subagent_retry.attempt,
              maxRetries: m.subagent_retry.max_retries,
              delayMs: m.subagent_retry.retry_delay_ms,
              httpStatus: m.subagent_retry.error_status,
              error: m.subagent_retry.error_category,
            },
          ]
        : [];
    case "system":
      break;
    default:
      return [unknownStep(m)];
  }

  switch (m.subtype) {
    case "init":
      return [{ type: "session", event: "init", sessionId: m.session_id, model: m.model, raw: m }];
    case "api_retry":
      return [
        {
          type: "api-retry",
          attempt: m.attempt,
          maxRetries: m.max_retries,
          delayMs: m.retry_delay_ms,
          httpStatus: m.error_status,
          error: m.error,
          usageLimit: m.usage_limit,
        },
      ];
    case "status":
      if (m.status === "compacting") return [{ type: "compaction", phase: "started" }];
      if (m.compact_result)
        return [{ type: "compaction", phase: m.compact_result, error: m.compact_error }];
      // Otherwise "requesting" / idle ticks, unless the permission mode moved.
      return m.permissionMode ? [{ type: "session", event: "status", raw: m }] : [];
    case "compact_boundary":
      return [
        {
          type: "compaction",
          phase: "boundary",
          trigger: m.compact_metadata.trigger,
          preTokens: m.compact_metadata.pre_tokens,
          postTokens: m.compact_metadata.post_tokens,
          durationMs: m.compact_metadata.duration_ms,
        },
      ];
    case "permission_denied":
      return [
        {
          type: "permission-denied",
          toolUseId: m.tool_use_id,
          parentAgent: agent(m.agent_id),
          toolName: m.tool_name,
          reason: m.decision_reason ?? m.message,
          reasonType: m.decision_reason_type,
          message: m.message,
        },
      ];
    case "task_started":
      // Background shells and monitors are tasks too.
      return [
        m.subagent_type || m.task_type === "local_agent"
          ? {
              type: "subagent-start",
              toolUseId: m.tool_use_id,
              parentAgent: agent(m.parent_task_id),
              taskId: m.task_id,
              agentType: m.subagent_type ?? null,
              description: m.description,
              text: m.prompt,
            }
          : { type: "session", event: m.subtype, toolUseId: m.tool_use_id, raw: m },
      ];
    case "task_notification":
      return [
        subagents.has(m.task_id) || m.task_type === "local_agent"
          ? {
              type: "subagent-end",
              toolUseId: m.tool_use_id,
              taskId: m.task_id,
              agentType: subagents.get(m.task_id) ?? null,
              status: m.status,
              reason: m.reason,
              text: m.summary,
              usage: m.usage,
            }
          : { type: "session", event: m.subtype, toolUseId: m.tool_use_id, raw: m },
      ];
    default:
      return [unknownStep(m)];
  }
}

type AssistantBlock = Extract<SDKMessage, { type: "assistant" }>["message"]["content"][number];

function mapBlock(b: AssistantBlock, parentAgent: StepAgent | null): SdkStep {
  switch (b.type) {
    case "text":
      return { type: "text", parentAgent, text: b.text };
    case "thinking":
      return { type: "reasoning", parentAgent, text: b.thinking };
    case "redacted_thinking":
      // Encrypted by the API: there is nothing to read, only the fact that it reasoned.
      return { type: "reasoning", parentAgent, text: "", encrypted: true };
    case "tool_use":
    case "server_tool_use":
    case "mcp_tool_use":
      return { type: "tool-start", toolUseId: b.id, parentAgent, toolName: b.name, input: b.input };
    default:
      // A tool the API ran itself answers inside the assistant message.
      if ("tool_use_id" in b)
        return {
          type: "tool-end",
          toolUseId: b.tool_use_id,
          parentAgent,
          isError: ("is_error" in b && b.is_error === true) || "error_code" in Object(b.content),
          output: b.content,
        };
      return unknownStep(b, parentAgent);
  }
}
