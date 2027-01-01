/**
 * Claude Agent SDK provider — reuses the user's local `claude` CLI auth
 * (same path Conductor uses to spawn subagents). Billed to the user's Claude
 * plan, no API key needed.
 *
 * Tradeoffs vs the direct `anthropic` provider:
 *   - higher latency (spawns the `claude` binary per call)
 *   - costs go to the user's Claude plan, not API billing
 *   - works without setting any env var
 *
 * Vision: when `userImages` is set, we switch from the plain-string `prompt`
 * form to the async-iterable `SDKUserMessage` form so the SDK can pass real
 * image blocks (base64) to the model — the same shape the direct Anthropic
 * SDK uses (`MessageParam` from `@anthropic-ai/sdk/resources`). Without this,
 * vision features (`visual-diff`, `section-understanding`) would silently
 * produce garbage because data-URL strings in `prompt` text are NOT parsed
 * as image inputs by the SDK.
 */

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { credentialEnv } from "../../agent-runtime/accounts.mjs";
import { hubConfig, lease, report } from "../../agent-runtime/hub-lease.mjs";
import { parseResetMs } from "../../agent-runtime/token-pool.mjs";
import { tryRepairJson } from "../client.ts";
import type { ImageInput, MessageCallParams, ToolCallParams } from "../types.ts";
import { noteFailure, noteModel, noteUsage } from "../usage.ts";

/**
 * Cheap synchronous check — does `~/.claude/` exist? If yes, the user has logged
 * into Claude Code at least once and the SDK can attempt to use those credentials.
 * Actual auth validity is checked on the first real call.
 */
export function isClaudeAgentSdkAvailable(): boolean {
  // A sandbox that leases its account from the hub has no login of its own.
  if (hubConfig()) return true;
  // Nor has a server that hands an organization's subscription to this process: the token is the login.
  if (process.env.CLAUDE_CODE_OAUTH_TOKEN) return true;
  const dir = join(homedir(), ".claude");
  return existsSync(dir);
}

interface SdkQueryParams {
  prompt: string | AsyncIterable<{ type: "user"; message: unknown; parent_tool_use_id: null }>;
  options?: Record<string, unknown>;
}

interface SdkModule {
  query: (params: SdkQueryParams) => AsyncIterable<unknown>;
}

/** Lazy-load the SDK so installs without the optional dep still run. */
async function loadSdk(): Promise<SdkModule | null> {
  try {
    const mod = (await import("@anthropic-ai/claude-agent-sdk")) as SdkModule;
    return { query: mod.query };
  } catch (err) {
    console.error(
      `[llm-claude-sdk] failed to load @anthropic-ai/claude-agent-sdk: ${(err as Error).message}`,
    );
    // A call that never reached a model is an error with a reason, not "the model had nothing to say".
    noteFailure("the Claude Agent SDK could not be loaded");
    return null;
  }
}

interface SdkResultSuccess {
  type: "result";
  subtype: "success";
  result: string;
  structured_output?: unknown;
  is_error: boolean;
  usage?: SdkUsage;
  total_cost_usd?: number;
}

interface SdkUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

interface SdkResultError {
  type: "result";
  subtype: string; // "error_max_turns" | "error_during_execution" | "error_max_budget_usd" | ...
  is_error: boolean;
}

function isResultMessage(m: unknown): m is SdkResultSuccess | SdkResultError {
  return typeof m === "object" && m !== null && (m as { type?: string }).type === "result";
}

/**
 * Construct an abort controller paired with a timer that aborts after `ms`.
 * Returns the controller plus a `clear()` callback the caller MUST invoke in
 * a `finally` block — otherwise the timer leaks (and pins an unref'd handle
 * in the event loop).
 */
function makeAbortHandle(ms: number): { controller: AbortController; clear: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error(`SDK call timed out after ${ms}ms`)),
    ms,
  );
  return { controller, clear: () => clearTimeout(timer) };
}

/**
 * Shared SDK options for plain LLM calls. We:
 *   - disable all built-in tools with `tools: []`: the prompt carries text from
 *     third-party pages, so the model must have nothing to act with. This is
 *     NOT what `allowedTools: []` does: that list only skips the approval
 *     prompt, and reads need no approval even under `dontAsk`. Structured
 *     output still works: the SDK adds its own tool for it.
 *   - skip filesystem context (`settingSources: []`) so we don't auto-load
 *     the user's CLAUDE.md / skills / agents into the prompt.
 *   - silence the permission UI (`permissionMode: 'dontAsk'`).
 *
 * `maxTurns` is intentionally NOT set. Live testing showed `maxTurns: 1`
 * caused every call to fail with `error_max_turns` — Claude Code's harness
 * counts the response emission as turn 2 even when no tools can fire. With
 * `tools: []` the model has nothing to do with extra turns anyway,
 * so leaving it to the SDK default is safe. Issue #98.
 */
function baseSdkOptions(model: string, controller: AbortController): Record<string, unknown> {
  return {
    model,
    tools: [],
    allowedTools: [],
    permissionMode: "dontAsk",
    abortController: controller,
    settingSources: [],
  };
}

/**
 * The hub's account pool (PARITY_HUB_URL + PARITY_MACHINE_TOKEN): each call leases an account for
 * its own process and reports back, so a limit hit here takes the account out of rotation on every
 * machine. Unset, nothing here runs and the call uses whatever login the process has.
 *
 * `undefined` = no hub configured, `false` = the hub refused or is unreachable (fail closed: the call
 * is skipped with the reason in the ledger, never a silent fall back to some other credential).
 * The leased token goes into the child's `env` only, and nothing here logs it. The role of every
 * call parity makes itself is `other`; a process parity starts for an agent (hub/dispatch.ts) leases
 * under the agent's name.
 */
interface Leased {
  label: string;
}
export async function leaseCredential(
  model: string | undefined,
  role = "other",
): Promise<
  | (Leased & { env: Record<string, string | undefined> })
  | { refused: string; earliestAt?: string | null; unreachable?: true }
  | undefined
> {
  const cfg = hubConfig();
  if (!cfg) return undefined;
  try {
    const got = await lease(cfg, { role, model });
    if ("none" in got)
      return {
        refused: `no Claude account available from the hub: ${got.error}${got.earliestAt ? ` (earliest ${got.earliestAt})` : ""}`,
        earliestAt: got.earliestAt,
      };
    return { label: got.label, env: credentialEnv(got.token) };
  } catch (e) {
    return { refused: (e as Error).message, unreachable: true };
  }
}

let warnedHub = false;
async function leaseAccount(model: string, opts: Record<string, unknown>): Promise<Leased | false | undefined> {
  const got = await leaseCredential(model);
  if (!got) return undefined;
  if ("refused" in got) {
    if (got.unreachable) {
      if (!warnedHub) console.error(`[llm-claude-sdk] ${got.refused}: LLM features are skipped until the hub answers`);
      warnedHub = true;
    }
    noteFailure(got.refused);
    return false;
  }
  opts.env = { ...process.env, ...got.env };
  return { label: got.label };
}

export const LIMIT_TEXT = /usage limit|rate limit|limit reached|limit will reset|hit your limit/i;
export const DEAD_TEXT = /authentication|invalid (?:api key|token)|credit balance|not logged in|\/login/i;

/** Tell the hub how the leased call went. Never throws and never carries a token. */
async function settle(
  acct: Leased | false | undefined,
  result: SdkResultSuccess | SdkResultError | null,
  model: string,
): Promise<void> {
  const cfg = hubConfig();
  if (!acct || !cfg || !result) return;
  const text = typeof (result as SdkResultSuccess).result === "string" ? (result as SdkResultSuccess).result : "";
  const u = (result as SdkResultSuccess).usage;
  try {
    if (result.is_error && LIMIT_TEXT.test(text)) {
      const reset = parseResetMs(text, Date.now());
      await report(cfg, { label: acct.label, event: "limited", ...(reset ? { resetAt: new Date(reset).toISOString() } : {}) });
    } else if (result.is_error && DEAD_TEXT.test(text)) {
      await report(cfg, { label: acct.label, event: "failed" });
    } else {
      await report(cfg, { label: acct.label, event: "ok", model, usage: { input: u?.input_tokens, output: u?.output_tokens, cacheWrite: u?.cache_creation_input_tokens } });
    }
  } catch {
    /* the call already happened; the hub missing one report is not a reason to fail it */
  }
}

/**
 * Build a text-only prompt string (when no images are present).
 */
function buildTextPrompt(systemPrompt: string, userText: string): string {
  return `SYSTEM:\n${systemPrompt}\n\nUSER:\n${userText}`;
}

/**
 * Build an async-iterable prompt yielding one user message with image blocks.
 * Shape mirrors `MessageParam.content` from `@anthropic-ai/sdk/resources` —
 * the SDK passes the message through to the Anthropic API verbatim.
 */
async function* buildImagePrompt(
  systemPrompt: string,
  userText: string,
  images: ImageInput[],
): AsyncIterable<{ type: "user"; message: unknown; parent_tool_use_id: null }> {
  const content: Array<Record<string, unknown>> = [
    { type: "text", text: `SYSTEM:\n${systemPrompt}\n\nUSER:\n${userText}` },
  ];
  for (const img of images) {
    content.push({
      type: "image",
      source: {
        type: "base64",
        media_type: img.mediaType ?? "image/png",
        data: img.base64,
      },
    });
  }
  yield { type: "user", message: { role: "user", content }, parent_tool_use_id: null };
}

/**
 * Drain the SDK's async iterator until a `result` message arrives. We only
 * care about the terminal message; intermediate `assistant`/`status` messages
 * are ignored since `maxTurns: 1` means there's only one round-trip.
 */
async function awaitResult(
  iter: AsyncIterable<unknown>,
): Promise<SdkResultSuccess | SdkResultError | null> {
  for await (const msg of iter) {
    if (isResultMessage(msg)) {
      // Error results carry usage too: a failed call still spent the tokens.
      const m = msg as {
        usage?: SdkUsage;
        total_cost_usd?: number;
        modelUsage?: Record<string, { outputTokens?: number }>;
      };
      // We pass an alias (`sonnet`); `modelUsage` is keyed by the concrete id that served it.
      // The one that wrote the most output is the call's model (Claude Code may add a small
      // side call on another one).
      const served = Object.entries(m.modelUsage ?? {}).sort(
        (a, b) => (b[1].outputTokens ?? 0) - (a[1].outputTokens ?? 0),
      )[0]?.[0];
      noteModel(served);
      noteUsage({
        input: m.usage?.input_tokens,
        output: m.usage?.output_tokens,
        cacheRead: m.usage?.cache_read_input_tokens,
        cacheWrite: m.usage?.cache_creation_input_tokens,
        costUsd: m.total_cost_usd,
      });
      return msg;
    }
  }
  noteFailure("the SDK stream ended without a result message");
  return null;
}

/**
 * An error result. Claude Code answers an unauthenticated call with `is_error` and the text "Not
 * logged in · Please run /login" — and Claude Code strips CLAUDE_CODE_OAUTH_TOKEN from the
 * environment of the commands its agents run, so a `parity` started by an agent is exactly that
 * call. Said once per process, loudly, with the fix; every call records the reason.
 */
let warnedAuth = false;
function failed(result: SdkResultSuccess | SdkResultError): null {
  const text = typeof (result as SdkResultSuccess).result === "string" ? (result as SdkResultSuccess).result : "";
  const reason = text || result.subtype;
  noteFailure(reason);
  if (/not logged in|\/login/i.test(reason)) {
    if (!warnedAuth)
      console.error(
        "[llm-claude-sdk] Claude Code is not logged in for this process, so every LLM feature is skipped. A token in the session's environment (CLAUDE_CODE_OAUTH_TOKEN) does not reach the commands its agents run: log the machine in with `claude` → /login, so ~/.claude/.credentials.json is valid for every process.",
      );
    warnedAuth = true;
  } else console.error(`[llm-claude-sdk] call failed: ${reason.slice(0, 160)}`);
  return null;
}

export async function callToolSdk<T>(
  params: ToolCallParams & { model: string; timeoutMs: number },
): Promise<T | null> {
  const sdk = await loadSdk();
  if (!sdk) return null;
  const { controller, clear } = makeAbortHandle(params.timeoutMs);
  try {
    const opts = baseSdkOptions(params.model, controller);
    const acct = await leaseAccount(params.model, opts);
    if (acct === false) return null;
    // Ask for structured output matching the tool's input schema. The SDK
    // surfaces the parsed object on the success message as `structured_output`.
    opts.outputFormat = { type: "json_schema", schema: params.tool.inputSchema };
    const queryParams: SdkQueryParams = params.userImages?.length
      ? {
          prompt: buildImagePrompt(params.systemPrompt, params.userText, params.userImages),
          options: opts,
        }
      : { prompt: buildTextPrompt(params.systemPrompt, params.userText), options: opts };
    const result = await awaitResult(sdk.query(queryParams));
    await settle(acct, result, params.model);
    if (!result) return null;
    if (result.subtype !== "success" || result.is_error) return failed(result);
    const success = result as SdkResultSuccess;
    if (success.structured_output && typeof success.structured_output === "object") {
      return success.structured_output as T;
    }
    // Some models bypass structured_output and emit the JSON in `result` —
    // attempt a parse, with the same fence/brace repair the OpenRouter
    // provider uses.
    const text = success.result;
    // `"null"` / `"[]"` / `"3"` parse fine and are not an answer to an object-root schema: a
    // parsed non-object used to flow out as the call's result with no failure noted.
    const asObject = (raw: string): T | null => {
      const v = JSON.parse(raw) as unknown;
      return v && typeof v === "object" && !Array.isArray(v) ? (v as T) : null;
    };
    if (typeof text === "string") {
      try {
        const v = asObject(text);
        if (v) return v;
      } catch {
        const repaired = tryRepairJson(text);
        if (repaired) {
          try {
            const v = asObject(repaired);
            if (v) return v;
          } catch {
            /* fall through */
          }
        }
      }
      console.error(
        `[llm-claude-sdk] no structured_output and result is not a JSON object (head=${text.slice(0, 80)})`,
      );
      noteFailure("no structured output and the reply is not a JSON object");
    } else noteFailure("the call succeeded without a structured output or a text reply");
    return null;
  } catch (err) {
    console.error(`[llm-claude-sdk] failed: ${(err as Error).message}`);
    noteFailure((err as Error).message);
    return null;
  } finally {
    clear();
  }
}

export async function callMessageSdk(
  params: MessageCallParams & { model: string; timeoutMs: number },
): Promise<string | null> {
  const sdk = await loadSdk();
  if (!sdk) return null;
  const { controller, clear } = makeAbortHandle(params.timeoutMs);
  try {
    const opts = baseSdkOptions(params.model, controller);
    const acct = await leaseAccount(params.model, opts);
    if (acct === false) return null;
    const result = await awaitResult(
      sdk.query({ prompt: buildTextPrompt(params.systemPrompt, params.userText), options: opts }),
    );
    await settle(acct, result, params.model);
    if (!result) return null;
    if (result.subtype !== "success" || result.is_error) return failed(result);
    const reply = (result as SdkResultSuccess).result;
    if (typeof reply !== "string") noteFailure("the call succeeded without a text reply");
    return typeof reply === "string" ? reply : null;
  } catch (err) {
    console.error(`[llm-claude-sdk] failed: ${(err as Error).message}`);
    noteFailure((err as Error).message);
    return null;
  } finally {
    clear();
  }
}
