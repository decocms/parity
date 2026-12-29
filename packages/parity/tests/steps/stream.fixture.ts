import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";

/**
 * The stream of one dispatch, written by hand in the SDK's shapes. `satisfies` is what keeps it
 * honest: an SDK upgrade that changes a shape fails `tsc` here before the replay test runs.
 */
const base = {
  uuid: "00000000-0000-4000-8000-000000000001",
  session_id: "11111111-2222-4333-8444-555555555555",
} as const;
type Assistant = Extract<SDKMessage, { type: "assistant" }>;

const said = (content: Assistant["message"]["content"], more: Partial<Assistant> = {}) =>
  ({
    ...base,
    type: "assistant",
    parent_tool_use_id: null,
    message: {
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: "claude-sonnet-5",
      content,
      container: null,
      context_management: null,
      stop_reason: null,
      stop_sequence: null,
      stop_details: null,
      diagnostics: null,
      usage: {} as Assistant["message"]["usage"],
    },
    ...more,
  }) satisfies SDKMessage;

const answered = (tool_use_id: string, content: string, is_error = false, more: object = {}) =>
  ({
    ...base,
    type: "user",
    parent_tool_use_id: null,
    message: { role: "user", content: [{ type: "tool_result", tool_use_id, content, is_error }] },
    ...more,
  }) satisfies SDKMessage;

const inSubagent = {
  parent_tool_use_id: "toolu_agent",
  agent_id: "task_1",
  subagent_type: "fixer",
};

export const STREAM = [
  {
    ...base,
    type: "system",
    subtype: "init",
    apiKeySource: "none",
    claude_code_version: "2.1.358",
    cwd: "/work/acme",
    tools: ["Bash", "Edit"],
    mcp_servers: [],
    model: "claude-sonnet-5",
    permissionMode: "default",
    slash_commands: [],
    output_style: "default",
    skills: [],
    plugins: [],
  },
  said([{ type: "thinking", thinking: "The header is 8px short.", signature: "sig" }]),
  // Two blocks in one message are two steps.
  said([
    { type: "text", text: "I will measure it first.", citations: null },
    {
      type: "tool_use",
      id: "toolu_bash",
      name: "Bash",
      input: { command: "parity probe --sections" },
    },
  ]),
  {
    ...base,
    type: "tool_progress",
    tool_use_id: "toolu_bash",
    tool_name: "Bash",
    parent_tool_use_id: null,
    elapsed_time_seconds: 3,
  },
  answered("toolu_bash", "exit 2: could not compare", true),
  {
    ...base,
    type: "system",
    subtype: "api_retry",
    attempt: 1,
    max_retries: 10,
    retry_delay_ms: 500,
    error_status: 529,
    error: "overloaded",
  },
  {
    ...base,
    type: "rate_limit_event",
    rate_limit_info: { status: "allowed_warning", rateLimitType: "five_hour", utilization: 0.9 },
  },
  said([
    {
      type: "tool_use",
      id: "toolu_agent",
      name: "Agent",
      input: { subagent_type: "fixer", prompt: "Fix it" },
    },
  ]),
  {
    ...base,
    type: "system",
    subtype: "task_started",
    task_id: "task_1",
    tool_use_id: "toolu_agent",
    description: "Fix the header",
    subagent_type: "fixer",
    task_type: "local_agent",
    prompt: "Fix it",
  },
  said(
    [
      {
        type: "tool_use",
        id: "toolu_edit",
        name: "Edit",
        input: { file_path: "/work/acme/src/Header.tsx" },
      },
    ],
    inSubagent,
  ),
  answered("toolu_edit", "updated", false, inSubagent),
  {
    ...base,
    type: "system",
    subtype: "permission_denied",
    tool_name: "Bash",
    tool_use_id: "toolu_push",
    agent_id: "task_1",
    decision_reason: "push to the default branch",
    message: "denied",
  },
  {
    ...base,
    type: "system",
    subtype: "task_notification",
    task_id: "task_1",
    tool_use_id: "toolu_agent",
    status: "completed",
    output_file: "/tmp/task_1",
    summary: "Header fixed",
  },
  answered("toolu_agent", "done"),
  { ...base, type: "system", subtype: "status", status: "compacting" },
  {
    ...base,
    type: "system",
    subtype: "compact_boundary",
    compact_metadata: { trigger: "auto", pre_tokens: 160_000 },
  },
  {
    ...base,
    type: "result",
    subtype: "success",
    duration_ms: 90_000,
    duration_api_ms: 80_000,
    is_error: false,
    num_turns: 7,
    result: "The header matches.",
    stop_reason: "end_turn",
    total_cost_usd: 0.42,
    usage: {} as Extract<SDKMessage, { type: "result" }>["usage"],
    modelUsage: {
      "claude-sonnet-5": {
        inputTokens: 1200,
        outputTokens: 340,
        cacheReadInputTokens: 9000,
        cacheCreationInputTokens: 100,
        webSearchRequests: 0,
        costUSD: 0.42,
        contextWindow: 200_000,
        maxOutputTokens: 64_000,
      },
    },
    permission_denials: [],
  },
] satisfies SDKMessage[];
