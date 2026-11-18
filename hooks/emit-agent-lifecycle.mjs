#!/usr/bin/env node
// PreToolUse / PostToolUse / PostToolUseFailure on the Agent tool, and
// SubagentStop — records when each agent started and stopped, so
// `parity timeline` can answer "where did the time go".
//
// What Claude Code documents (https://code.claude.com/docs/en/hooks):
//   - PreToolUse(Agent): tool_input {prompt, description, subagent_type, model?}
//     and tool_use_id. This is the only event that carries the task.
//   - PostToolUse(Agent): tool_response {status, agentId, totalDurationMs,
//     totalToolUseCount, totalTokens, content[]}. A FOREGROUND agent is
//     "completed" with telemetry; a BACKGROUND one returns at once with
//     status "async_launched" and agentId only.
//   - SubagentStop: agent_id, agent_type, last_assistant_message. It fires for
//     background agents when they actually finish, and also for Claude Code's
//     own internal agents (empty agent_type), which are skipped here.
//   - SubagentStart carries no prompt or description, so it is not used.
//
// Pairing: the start is keyed by the dispatching tool_use_id. A foreground stop
// reuses it. A background stop only knows agent_id, so the launch records
// `agent-backgrounded {id, agentId}` and the timeline joins on agentId. The docs
// do not say tool_response.agentId equals SubagentStop.agent_id; if they differ
// a background agent shows up as "still running or never reported" — it is
// never counted as zero. Foreground agents are unaffected.
//
// Same posture as emit-activity.mjs: active migration only, never blocks,
// fails open and silent. Prompt bodies are never written, only a short
// redacted task description.

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname } from "node:path";
import { brief } from "./lib/redact.mjs";
import { activeMigration, emit, pagePath } from "./lib/state.mjs";

const done = () => process.exit(0);

let input;
try {
  input = JSON.parse(readFileSync(0, "utf8"));
} catch {
  done();
}
if (!input || typeof input !== "object") done();

const event = input.hook_event_name;
const isAgentTool = input.tool_name === "Agent" || input.tool_name === "Task";
if (event === "SubagentStop" ? !input.agent_type : !isAgentTool) done();

const active = activeMigration(input.cwd || process.cwd());
if (!active) done();
const parityDir = dirname(active.file);
const { state } = active;

const str = (v) => (typeof v === "string" && v ? v : undefined);
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

// The last PARITY_RESULT line is the agents' own contract (agents/*.md).
function result(text) {
  const lines = String(text ?? "").split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = lines[i].match(/PARITY_RESULT:\s*(\{.*\})\s*$/);
    if (!m) continue;
    try {
      const r = JSON.parse(m[1]);
      const ok = typeof r.ok === "boolean" ? r.ok : typeof r.approved === "boolean" ? r.approved : undefined;
      return { ok, signal: str(r.signal) ? brief(r.signal, 160) : undefined };
    } catch {
      return {};
    }
  }
  return {};
}

const textOf = (content) =>
  Array.isArray(content) ? content.map((c) => (c && typeof c.text === "string" ? c.text : "")).join("\n") : "";

// Token usage is NOT read here. The transcripts are the only source of a run's
// real totals (PostToolUse's totalTokens covers the final request only), and
// whether the subagent transcript is flushed when SubagentStop fires is not
// documented. So the hook records pointers and `parity timeline` reads the
// files afterwards. `~` stands for the home dir so the log carries no username.
const tilde = (p) => {
  const h = homedir();
  return str(p) && h && p.startsWith(h) ? `~${p.slice(h.length)}` : str(p);
};

// Machine headroom at dispatch time, so a slow round can be read against load.
// Bounded and optional: no `parity` on PATH just means no field.
function capacity() {
  try {
    const r = spawnSync("parity", ["capacity", "--json"], { encoding: "utf8", timeout: 3000 });
    const c = JSON.parse(r.stdout);
    return {
      slots: num(c.slots),
      limitedBy: str(c.limitedBy),
      load1: num(c.inputs?.load1),
      availableGB: num(c.inputs?.availableGB),
    };
  } catch {
    return undefined;
  }
}

// The dispatch contract (SKILL.md): the prompt's FIRST line is exactly
// `target: component=<name> page=<path>` (either may be omitted; quote a value with spaces). Nothing else in the
// prompt is read — guessing a component out of prose would link agents to the wrong card.
function target(prompt) {
  const first = String(prompt ?? "").split("\n", 1)[0].trim();
  const m = first.match(/^target:\s+(.*)$/);
  if (!m) return {};
  const out = {};
  for (const [, k, v] of m[1].matchAll(/\b(component|page)=("[^"]*"|\S+)/g)) out[k] = v.replace(/^"|"$/g, "");
  return out;
}

try {
  const ti = input.tool_input ?? {};
  const agent = str(ti.subagent_type) ?? str(input.agent_type) ?? "general-purpose";
  if (event === "PreToolUse") {
    emit(parityDir, "agent-start", {
      agent,
      id: str(input.tool_use_id),
      task: brief(ti.description || ti.prompt, 120),
      page: pagePath(state.currentPage),
      ...target(ti.prompt),
      model: str(ti.model),
      session: str(input.session_id),
      transcript: tilde(input.transcript_path),
      phase: state.phase,
      capacity: capacity(),
    });
  } else if (event === "PostToolUse") {
    const tr = input.tool_response && typeof input.tool_response === "object" ? input.tool_response : {};
    if (tr.status === "async_launched") {
      emit(parityDir, "agent-backgrounded", { agent, id: str(input.tool_use_id), agentId: str(tr.agentId) });
    } else {
      emit(parityDir, "agent-stop", {
        agent,
        id: str(input.tool_use_id),
        agentId: str(tr.agentId),
        ...result(textOf(tr.content)),
        durationMs: num(tr.totalDurationMs),
        toolUses: num(tr.totalToolUseCount),
        // The docs: the final API request only, not a run total. Named so.
        lastRequestTokens: num(tr.totalTokens),
      });
    }
  } else if (event === "PostToolUseFailure") {
    emit(parityDir, "agent-stop", { agent, id: str(input.tool_use_id), ok: false, signal: brief(input.error, 160) || undefined });
  } else if (event === "SubagentStop") {
    emit(parityDir, "agent-stop", {
      agent: input.agent_type,
      agentId: str(input.agent_id),
      ...result(input.last_assistant_message),
      agentTranscript: tilde(input.agent_transcript_path),
      source: "SubagentStop",
    });
  }
} catch {
  /* a timing log must never break the migration it measures */
}
done();
