import Anthropic from "@anthropic-ai/sdk";
import {
  type Feature,
  PROVIDER_MODELS,
  type Provider,
  resolveModel,
  snapshotResolved,
} from "./models.ts";
import {
  callMessageSdk,
  callToolSdk,
  isClaudeAgentSdkAvailable,
} from "./providers/claude-agent-sdk.ts";
import type { ImageInput, MessageCallParams, ToolCallParams } from "./types.ts";
import { withUntrustedRule } from "./untrusted.ts";
import { noteFailure, noteUsage, recordUsage } from "./usage.ts";

export type { Feature, Provider } from "./models.ts";
export type { ImageInput, MessageCallParams, ToolCallParams } from "./types.ts";

/**
 * @deprecated Use `resolveModel(feature, provider)` instead. Kept for back-compat with
 * external scripts; defaults to the sonnet tier on the anthropic provider.
 */
/** @deprecated Use `resolveModel(feature, provider)` instead. */

let forcedProvider: Provider | null = null;
let llmDisabled = false;

/**
 * Force a specific provider (set by `--llm <name>`). Pass `null` to clear and
 * fall back to auto-detection. Returns a user-facing error string when the
 * caller asks for a provider whose required credentials are missing — that
 * way the user fails fast at startup instead of getting a 401 from the API
 * mid-run.
 */
export function setForcedProvider(p: Provider | null): string | null {
  if (p === "anthropic" && !process.env.ANTHROPIC_API_KEY) {
    return "--llm anthropic requires ANTHROPIC_API_KEY";
  }
  if (p === "openrouter" && !process.env.OPENROUTER_API_KEY) {
    return "--llm openrouter requires OPENROUTER_API_KEY";
  }
  if (p === "claude-agent-sdk" && !isClaudeAgentSdkAvailable()) {
    return "--llm claude-code requires a local `claude` CLI logged in (~/.claude/ not found)";
  }
  forcedProvider = p;
  if (p) llmDisabled = false;
  return null;
}

/** Disable LLM entirely (set by `--llm none`). Overrides forced provider. */
export function disableLlm(): void {
  llmDisabled = true;
  forcedProvider = null;
}

/**
 * Reset all module-level LLM state. Tests use this to start clean between
 * cases; production code shouldn't need it but it's exposed for libraries
 * that embed the parity engine in long-lived processes.
 */
export function resetLlmState(): void {
  forcedProvider = null;
  llmDisabled = false;
}

/**
 * Detect which LLM provider to use. Order:
 *   1. `--llm none` → disabled
 *   2. `--llm <name>` (forced) — exact provider, no fallback
 *   3. `ANTHROPIC_API_KEY` → `anthropic` (direct API, fastest)
 *   4. `OPENROUTER_API_KEY` → `openrouter`
 *   5. Local `claude` CLI logged in (~/.claude/ exists) → `claude-agent-sdk`
 *   6. null — no provider available
 */
export function getProvider(): Provider | null {
  if (llmDisabled) return null;
  if (forcedProvider) return forcedProvider;
  if (process.env.ANTHROPIC_API_KEY) return "anthropic";
  if (process.env.OPENROUTER_API_KEY) return "openrouter";
  if (isClaudeAgentSdkAvailable()) return "claude-agent-sdk";
  return null;
}

export function isLlmAvailable(): boolean {
  return getProvider() !== null;
}

export function providerLabel(): string {
  const p = getProvider();
  if (!p) return "none";
  const models = snapshotResolved(p);
  // Show three representative tiers so users see at a glance which model serves which task.
  return `${p} (selectors=${models["selector-discovery"]}, visual=${models["visual-diff"]}, fix=${models.explain})`;
}

// Output language for LLM responses. Default `en`. Set to `pt` via the
// `--pt` CLI flag — affects only LLM-generated content (responses + free-form
// messages), not the static report HTML or CLI banners. Issue #67.
type LlmLanguage = "en" | "pt";
let llmLanguage: LlmLanguage = "en";

export function setLlmLanguage(lang: LlmLanguage): void {
  llmLanguage = lang;
}

/**
 * Build the user-facing text for an LLM call, optionally appending a
 * language directive. Centralized so every provider applies the same
 * suffix in the same place. When the language is `en` (default) we don't
 * append anything — the system prompts are already in English.
 */
function withLanguage(userText: string): string {
  if (llmLanguage === "pt") {
    return `${userText}\n\n---\nIMPORTANT: respond in Brazilian Portuguese.`;
  }
  return userText;
}

function defaultTimeout(params: { userImages?: unknown[] }): number {
  return params.userImages && params.userImages.length > 0 ? 120_000 : 60_000;
}

function makeTimeoutSignal(ms: number): { signal: AbortSignal; clear: () => void } {
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(new Error(`LLM call timed out after ${ms}ms`)), ms);
  return { signal: controller.signal, clear: () => clearTimeout(t) };
}

/**
 * Concurrency cap on in-flight LLM calls. With prod+cand running in
 * parallel within each viewport, and viewports themselves now running
 * in parallel, the recovery-budget × side count can easily push 8–12
 * simultaneous LLM calls — past Anthropic's tier-1 rate limit (4 RPS)
 * and into OpenRouter throttling for some models. The semaphore serves
 * two purposes:
 *   1. Avoids 429s that would otherwise show up as silent recovery
 *      failures mid-flow.
 *   2. Keeps the failure mode predictable — calls queue rather than
 *      blow up, so a parallel run is deterministically as fast as a
 *      serial run when the LLM is the bottleneck.
 * Default 3 leaves headroom for the post-collect aggregate call to
 * fire even when collect is at peak concurrency.
 */
const MAX_CONCURRENT_LLM_CALLS = 3;
let activeLlmCalls = 0;
const llmQueue: Array<() => void> = [];

function acquireLlmSlot(): Promise<void> {
  if (activeLlmCalls < MAX_CONCURRENT_LLM_CALLS) {
    activeLlmCalls++;
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    llmQueue.push(() => {
      activeLlmCalls++;
      resolve();
    });
  });
}

function releaseLlmSlot(): void {
  activeLlmCalls--;
  const next = llmQueue.shift();
  if (next) next();
}

/**
 * Unified tool-call interface across providers. The `feature` field selects
 * which model tier we use — see `src/llm/models.ts` for the default map.
 * Returns the parsed tool input object, or null if no provider is configured
 * or the call failed.
 */
export async function callTool<T = Record<string, unknown>>(
  callerParams: ToolCallParams,
): Promise<T | null> {
  // The untrusted-data rule rides on every system prompt here rather than in each caller: the
  // callers wrap page content with `wrapUntrusted`, and the rule that tells the model what the
  // envelope means must never depend on a caller remembering it (#771).
  const params = { ...callerParams, systemPrompt: withUntrustedRule(callerParams.systemPrompt) };
  const provider = getProvider();
  if (!provider) return null;
  const model = resolveModel(params.feature, provider);
  const timeoutMs = params.timeoutMs ?? defaultTimeout(params);
  await acquireLlmSlot();
  try {
    return await recordUsage<T>({ kind: "tool", feature: params.feature, provider, model }, async () => {
      if (provider === "anthropic") return await callAnthropicTool<T>(params, model, timeoutMs);
      if (provider === "openrouter") return await callOpenRouterTool<T>(params, model, timeoutMs);
      if (provider === "claude-agent-sdk") return await callToolSdk<T>({ ...params, model, timeoutMs });
      return null;
    });
  } finally {
    releaseLlmSlot();
  }
}

async function callAnthropicTool<T>(
  params: ToolCallParams,
  model: string,
  timeoutMs: number,
): Promise<T | null> {
  const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY ?? "" });
  const userContent: Anthropic.ContentBlockParam[] = [
    { type: "text", text: withLanguage(params.userText) },
  ];
  for (const img of params.userImages ?? []) {
    userContent.push({
      type: "image",
      source: {
        type: "base64",
        media_type: img.mediaType ?? "image/png",
        data: img.base64,
      },
    });
  }
  const { signal, clear } = makeTimeoutSignal(timeoutMs);
  try {
    const response = await client.messages.create(
      {
        model,
        max_tokens: params.maxTokens ?? 2000,
        // The breakpoint caches tools + system (render order is tools → system → messages), so
        // both must stay byte-identical per call site: tests/llm/untrusted.test.ts holds that
        // (#799). Below the model's minimum cacheable length the marker is silently a no-op;
        // several call sites' prefixes are, and are deliberately not padded to reach it.
        system: [{ type: "text", text: params.systemPrompt, cache_control: { type: "ephemeral" } }],
        tools: [
          {
            name: params.tool.name,
            description: params.tool.description,
            input_schema: params.tool.inputSchema as Anthropic.Tool["input_schema"],
          },
        ],
        tool_choice: { type: "tool", name: params.tool.name },
        messages: [{ role: "user", content: userContent }],
      },
      { signal },
    );
    noteAnthropicUsage(response.usage);
    for (const block of response.content) {
      if (block.type === "tool_use" && block.name === params.tool.name) {
        return block.input as T;
      }
    }
    noteFailure(`the response had no ${params.tool.name} tool_use block (stop_reason ${response.stop_reason})`);
  } catch (err) {
    console.error(`[llm-anthropic] failed: ${(err as Error).message}`);
    noteFailure((err as Error).message);
  } finally {
    clear();
  }
  return null;
}

interface OpenRouterUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  cost?: number;
  prompt_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number };
}

/**
 * OpenRouter forwards Anthropic's `cache_control` only from a content part, so the system prompt
 * goes as one marked text part: the same breakpoint the direct Anthropic path sets (#799). Not the
 * top-level `cache_control` shortcut, which marks the LAST block (the page content) and would pay
 * a cache write on every call for a prefix no other call shares. A slug overridden to another
 * vendor gets the plain string, so nothing it does not understand is sent.
 */
function openRouterSystem(systemPrompt: string, model: string) {
  return model.startsWith("anthropic/")
    ? [{ type: "text", text: systemPrompt, cache_control: { type: "ephemeral" } }]
    : systemPrompt;
}

function noteAnthropicUsage(u: Anthropic.Usage | undefined): void {
  if (!u) return;
  noteUsage({
    input: u.input_tokens,
    output: u.output_tokens,
    cacheRead: u.cache_read_input_tokens,
    cacheWrite: u.cache_creation_input_tokens,
  });
}

function noteOpenRouterUsage(u: OpenRouterUsage | undefined): void {
  if (!u) return;
  const cacheRead = u.prompt_tokens_details?.cached_tokens;
  const cacheWrite = u.prompt_tokens_details?.cache_write_tokens;
  // OpenAI-style `prompt_tokens` already includes the cached part; the ledger uses Anthropic's
  // split (input = uncached only) so a line means the same thing whichever provider wrote it and
  // the cache hit ratio in `parity usage` is not diluted by double-counted tokens.
  const input =
    typeof u.prompt_tokens === "number"
      ? Math.max(0, u.prompt_tokens - (cacheRead ?? 0) - (cacheWrite ?? 0))
      : undefined;
  noteUsage({ input, output: u.completion_tokens, cacheRead, cacheWrite, costUsd: u.cost });
}

interface OpenAiContentBlock {
  type: "text" | "image_url";
  text?: string;
  image_url?: { url: string };
}

async function callOpenRouterTool<T>(
  params: ToolCallParams,
  model: string,
  timeoutMs: number,
): Promise<T | null> {
  // Retry transient failures (5xx, 429, network aborts, or truncated tool
  // arguments that `tryRepairJson` can't salvage). The second attempt
  // doubles `maxTokens` so the model has enough room to complete its
  // tool call; the most common parse failure mode is mid-object
  // truncation when the response hits the cap.
  //
  // `timeoutMs` is the HARD overall budget for the whole call (including
  // retries) — without the elapsed tracking below each attempt would get
  // its own full timeout and a network-stalled second try could push
  // total latency to 2× the documented cap. We pass the REMAINING budget
  // to each attempt and bail out of the retry if there's <2s left.
  const baseTokens = params.maxTokens ?? 2000;
  const totalBudget = timeoutMs;
  const start = Date.now();
  for (let attempt = 1; attempt <= 2; attempt++) {
    const isRetry = attempt > 1;
    const remaining = totalBudget - (Date.now() - start);
    if (remaining <= 2_000 && isRetry) {
      return null;
    }
    const tokens = isRetry ? Math.max(baseTokens * 2, 4000) : baseTokens;
    const result = await openRouterToolOnce<T>(
      params,
      model,
      tokens,
      isRetry,
      Math.max(remaining, 2_000),
    );
    if (result !== undefined) return result;
  }
  return null;
}

/**
 * Single attempt against OpenRouter. Returns:
 *   - T          → parsed successfully
 *   - null       → permanent failure (auth, schema, non-retryable 4xx)
 *   - undefined  → transient failure, caller may retry
 */
async function openRouterToolOnce<T>(
  params: ToolCallParams,
  model: string,
  maxTokens: number,
  isRetry: boolean,
  attemptTimeoutMs: number,
): Promise<T | null | undefined> {
  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) {
    noteFailure("OPENROUTER_API_KEY is not set");
    return null;
  }

  const userContent: OpenAiContentBlock[] = [{ type: "text", text: withLanguage(params.userText) }];
  for (const img of params.userImages ?? []) {
    userContent.push({
      type: "image_url",
      image_url: {
        url: `data:${img.mediaType ?? "image/png"};base64,${img.base64}`,
      },
    });
  }

  const { signal, clear } = makeTimeoutSignal(attemptTimeoutMs);
  try {
    const response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      signal,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        "HTTP-Referer": "https://github.com/decocms/parity",
        "X-Title": "parity CLI",
      },
      body: JSON.stringify({
        model,
        max_tokens: maxTokens,
        messages: [
          { role: "system", content: openRouterSystem(params.systemPrompt, model) },
          { role: "user", content: userContent },
        ],
        tools: [
          {
            type: "function",
            function: {
              name: params.tool.name,
              description: params.tool.description,
              parameters: params.tool.inputSchema,
            },
          },
        ],
        tool_choice: { type: "function", function: { name: params.tool.name } },
      }),
    });
    if (!response.ok) {
      const txt = await response.text().catch(() => "");
      console.error(`[llm-openrouter] HTTP ${response.status}: ${txt.slice(0, 200)}`);
      noteFailure(`HTTP ${response.status}: ${txt.slice(0, 120)}`);
      if (response.status >= 500 || response.status === 429) return undefined;
      return null;
    }
    const json = (await response.json()) as {
      choices?: Array<{
        message?: {
          tool_calls?: Array<{
            function?: { name: string; arguments: string };
          }>;
          content?: string | null;
        };
      }>;
      usage?: OpenRouterUsage;
    };
    noteOpenRouterUsage(json.usage);
    const toolCall = json.choices?.[0]?.message?.tool_calls?.[0];
    if (toolCall?.function?.name === params.tool.name) {
      const raw = toolCall.function.arguments ?? "";
      try {
        return JSON.parse(raw) as T;
      } catch {
        const repaired = tryRepairJson(raw);
        if (repaired) {
          try {
            return JSON.parse(repaired) as T;
          } catch {
            /* fall through */
          }
        }
        if (isRetry) {
          console.error(
            `[llm-openrouter] failed to parse tool arguments after retry (raw len=${raw.length}, head=${JSON.stringify(raw.slice(0, 80))})`,
          );
          noteFailure("the tool arguments are not parseable JSON after a retry");
          return null;
        }
        console.error(
          `[llm-openrouter] parse error, retrying with more tokens (raw len=${raw.length}, head=${JSON.stringify(raw.slice(0, 80))})`,
        );
        return undefined;
      }
    }
    const content = json.choices?.[0]?.message?.content;
    if (typeof content === "string" && content.trim().startsWith("{")) {
      try {
        return JSON.parse(content) as T;
      } catch {
        /* not parseable, fall through */
      }
    }
    noteFailure(`the response had no ${params.tool.name} tool call`);
    return null;
  } catch (err) {
    const msg = (err as Error).message;
    console.error(`[llm-openrouter] failed: ${msg}`);
    noteFailure(msg);
    if (!isRetry && (msg.includes("ECONN") || msg.includes("aborted") || msg.includes("fetch"))) {
      return undefined;
    }
    return null;
  } finally {
    clear();
  }
}

export function tryRepairJson(raw: string): string | null {
  let s = raw.trim();
  if (!s) return null;
  const fence = s.match(/^```(?:json)?\s*([\s\S]*?)\s*```\s*$/);
  if (fence?.[1]) s = fence[1].trim();
  if (!s.startsWith("{") && !s.startsWith("[")) return null;
  let depthObj = 0;
  let depthArr = 0;
  let inString = false;
  let isEscaped = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (isEscaped) {
      isEscaped = false;
      continue;
    }
    if (ch === "\\") {
      isEscaped = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (ch === "{") depthObj++;
    else if (ch === "}") depthObj--;
    else if (ch === "[") depthArr++;
    else if (ch === "]") depthArr--;
  }
  if (inString) s += '"';
  while (depthArr > 0) {
    s += "]";
    depthArr--;
  }
  while (depthObj > 0) {
    s += "}";
    depthObj--;
  }
  return s;
}

/**
 * Free-form text response (no tool-use). Used by `parity explain`.
 * Shares the global concurrency cap with `callTool` (see `acquireLlmSlot`).
 */
export async function callMessage(callerParams: MessageCallParams): Promise<string | null> {
  const params = { ...callerParams, systemPrompt: withUntrustedRule(callerParams.systemPrompt) };
  const provider = getProvider();
  if (!provider) return null;
  const model = resolveModel(params.feature, provider);
  const timeoutMs = params.timeoutMs ?? 60_000;
  await acquireLlmSlot();
  try {
    return await recordUsage<string>({ kind: "message", feature: params.feature, provider, model }, async () => {
      if (provider === "anthropic") return await callAnthropicMessage(params, model, timeoutMs);
      if (provider === "openrouter") return await callOpenRouterMessage(params, model, timeoutMs);
      if (provider === "claude-agent-sdk") return await callMessageSdk({ ...params, model, timeoutMs });
      return null;
    });
  } finally {
    releaseLlmSlot();
  }
}

async function callAnthropicMessage(
  params: MessageCallParams,
  model: string,
  timeoutMs: number,
): Promise<string | null> {
  const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY ?? "" });
  const { signal, clear } = makeTimeoutSignal(timeoutMs);
  try {
    const response = await client.messages.create(
      {
        model,
        max_tokens: params.maxTokens ?? 1500,
        system: [{ type: "text", text: params.systemPrompt, cache_control: { type: "ephemeral" } }],
        messages: [{ role: "user", content: withLanguage(params.userText) }],
      },
      { signal },
    );
    noteAnthropicUsage(response.usage);
    const parts: string[] = [];
    for (const block of response.content) {
      if (block.type === "text") parts.push(block.text);
    }
    if (!parts.length) noteFailure(`the response had no text block (stop_reason ${response.stop_reason})`);
    return parts.join("\n");
  } catch (err) {
    console.error(`[llm-anthropic] failed: ${(err as Error).message}`);
    noteFailure((err as Error).message);
    return null;
  } finally {
    clear();
  }
}

async function callOpenRouterMessage(
  params: MessageCallParams,
  model: string,
  timeoutMs: number,
): Promise<string | null> {
  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) {
    noteFailure("OPENROUTER_API_KEY is not set");
    return null;
  }
  const { signal, clear } = makeTimeoutSignal(timeoutMs);
  try {
    const response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      signal,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        "HTTP-Referer": "https://github.com/decocms/parity",
        "X-Title": "parity CLI",
      },
      body: JSON.stringify({
        model,
        max_tokens: params.maxTokens ?? 1500,
        messages: [
          { role: "system", content: openRouterSystem(params.systemPrompt, model) },
          { role: "user", content: withLanguage(params.userText) },
        ],
      }),
    });
    if (!response.ok) {
      noteFailure(`HTTP ${response.status}`);
      return null;
    }
    const json = (await response.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
      usage?: OpenRouterUsage;
    };
    noteOpenRouterUsage(json.usage);
    const text = json.choices?.[0]?.message?.content ?? null;
    if (text === null) noteFailure("the response had no message content");
    return text;
  } catch (err) {
    noteFailure((err as Error).message);
    return null;
  } finally {
    clear();
  }
}
