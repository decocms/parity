#!/usr/bin/env node
// PreToolUse / PostToolUse / PostToolUseFailure / PermissionDenied on the Agent tool, and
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
import { closeSync, existsSync, fstatSync, openSync, readSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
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

const strings = (v, n, len) =>
  Array.isArray(v) ? v.filter((x) => typeof x === "string" && x).slice(0, n).map((x) => brief(x, len)) : undefined;

// The last PARITY_RESULT line is the agents' own contract (agents/*.md). `found` says whether
// there was one at all: a run with none still gets an outcome (`outcome` below).
function result(text) {
  const lines = String(text ?? "").split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = lines[i].match(/PARITY_RESULT:\s*(\{.*\})\s*$/);
    if (!m) continue;
    try {
      const r = JSON.parse(m[1]);
      const ok = typeof r.ok === "boolean" ? r.ok : typeof r.approved === "boolean" ? r.approved : undefined;
      return {
        found: true,
        // A gate's own verdict (reviewer / qa / security), turned into `review-verdict` below.
        approved: typeof r.approved === "boolean" ? r.approved : undefined,
        reasons: strings(r.blockers, 8, 200)?.length ? strings(r.blockers, 8, 200) : strings(r.findings, 8, 200),
        detail: str(r.verdict) ? brief(r.verdict, 40) : undefined,
        ok,
        signal: str(r.signal) ? brief(r.signal, 160) : undefined,
        // The gap an agent declared when it wrote its own script (agents/fixer.md): `parity timeline` lists it.
        probeGap: str(r.probeGap) ? brief(r.probeGap, 200) : undefined,
        // The knowledge files the agent says it loaded (agents/fixer.md): `parity learn` tells a
        // failure nobody documented from one whose reference file existed but was not read.
        refsUsed: strings(r.refsUsed, 12, 160),
      };
    } catch {
      return { found: true, ok: false, signal: "unreadable PARITY_RESULT", reason: "bad-result" };
    }
  }
  return { found: false };
}

// An API error ends an agent without a PARITY_RESULT: Claude Code puts "API Error: 429 {…}" (or
// 500/529, "overloaded", "rate limit") where the answer would be. Its status code, when it has one.
function apiError(text) {
  const t = String(text ?? "");
  const m = t.match(/\bAPI Error\b\D{0,12}(\d{3})?/i);
  if (m) return m[1] ? `api-error ${m[1]}` : "api-error";
  const c = t.match(/\b(429|5\d\d)\b[^\n]{0,80}\b(rate[_ ]limit|overloaded|server[_ ]error|internal[_ ]error)/i);
  if (c) return `api-error ${c[1]}`;
  if (/\b(rate_limit_error|overloaded_error)\b/.test(t)) return "api-error";
  return undefined;
}

// The plugin's own agents (agents/<name>.md) owe a PARITY_RESULT; Claude Code's (Explore,
// general-purpose…) never write one, so their silence is not a failure.
const agentsDir = join(dirname(fileURLToPath(import.meta.url)), "..", "agents");
const isContractAgent = (agent) => {
  const name = String(agent ?? "").replace(/^parity:/, "");
  return /^[\w-]+$/.test(name) && existsSync(join(agentsDir, `${name}.md`));
};
const GATES = new Set(["reviewer", "qa", "security"]);

// Every stop gets an outcome a learner can read: the agent's own PARITY_RESULT, else an API error
// (`ok: false, reason: "api-error"`), else `reason: "no-result"` — `ok: false` for a plugin agent
// that owed a result, no `ok` (unknown) for one that never writes one.
function outcome(text, agent) {
  const { found, approved, reasons, detail, ...r } = result(text);
  if (found) return { stop: r, verdict: approved === undefined ? undefined : { approved, reasons, detail } };
  const api = apiError(text);
  if (api) return { stop: { ok: false, signal: api, reason: "api-error" } };
  return { stop: isContractAgent(agent) ? { ok: false, signal: "no-result", reason: "no-result" } : { reason: "no-result" } };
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

// The dispatch contract: a `card: <id>` line among the prompt's first lines names the card the
// agent works on. Absent when the dispatch has none — a card is never guessed out of prose.
function card(prompt) {
  for (const line of String(prompt ?? "").split("\n", 4)) {
    const m = line.trim().match(/^card:\s+(\S.*)$/);
    if (m) return brief(m[1], 80);
  }
  return undefined;
}

// A background agent's SubagentStop knows only agentId. Join it back to its start through the
// log itself (`agent-backgrounded` / a foreground stop carry id + agentId), so the stop can carry
// the same id, round, card and a duration. Bounded to the log's tail: a long run's log is large.
function readLog() {
  try {
    const fd = openSync(join(parityDir, "events.jsonl"), "r");
    let text;
    try {
      const size = fstatSync(fd).size;
      const len = Math.min(size, 8 * 1024 * 1024);
      const buf = Buffer.alloc(len);
      readSync(fd, buf, 0, len, size - len);
      text = buf.toString("utf8");
    } finally {
      closeSync(fd);
    }
    return text.split("\n").flatMap((l) => {
      try {
        return [JSON.parse(l)];
      } catch {
        return [];
      }
    });
  } catch {
    return [];
  }
}

function startOf(agentId) {
  if (!agentId) return undefined;
  const ev = readLog();
  const id = ev.find((e) => e.agentId === agentId && e.id && (e.type === "agent-backgrounded" || e.type === "agent-stop" || e.type === "agent-stop-detail"))?.id;
  return id ? { id, start: ev.find((e) => e.type === "agent-start" && e.id === id) } : undefined;
}

// ONE `agent-stop` per agent. PostToolUse and SubagentStop both fire for a foreground agent, a
// PermissionDenied is followed by an empty PostToolUse, and a hook can run twice: a stop whose `id`
// or `agentId` is already on a stop in the log is written as `agent-stop-detail` instead, so the
// extra fields (the transcript pointer, telemetry) are kept and nobody counts the agent twice.
function stopped(id, agentId) {
  if (!id && !agentId) return false;
  return readLog().some((e) => e.type === "agent-stop" && ((id && e.id === id) || (agentId && e.agentId === agentId)));
}
function emitStop(data, verdict) {
  if (stopped(data.id, data.agentId)) {
    emit(parityDir, "agent-stop-detail", data);
    return;
  }
  emit(parityDir, "agent-stop", data);
  // A gate's decision as its own event: what review sent back is the defect signal `parity learn` reads.
  const gate = String(data.agent ?? "").replace(/^parity:/, "");
  if (verdict && GATES.has(gate))
    emit(parityDir, "review-verdict", {
      card: data.card,
      verdict: verdict.approved ? "approve" : "changes",
      by: gate,
      reasons: verdict.reasons ?? [],
      detail: verdict.detail,
      id: data.id,
      agentId: data.agentId,
      round: data.round,
    });
}

function denied(ti) {
  const id = str(input.tool_use_id);
  if (id && readLog().some((e) => e.type === "agent-stop" && e.id === id)) return;
  emit(parityDir, "agent-stop", { agent: str(ti.subagent_type) ?? "general-purpose", id, round: num(state.round), card: card(ti.prompt), ok: false, signal: "denied", reason: "denied" });
}

// Only an explicit refusal is a denial. A response that carries a result (content, telemetry, a
// PARITY_RESULT) is a completion even when it has no agentId/status: other Claude Code versions and
// shapes exist, and calling a finished agent "denied" would hide its result and report it failed.
function isDenial(tr) {
  if (str(tr.agentId) || str(tr.status) || num(tr.totalDurationMs) !== undefined) return false;
  const text = `${textOf(tr.content)}\n${typeof tr.error === "string" ? tr.error : ""}`;
  if (/PARITY_RESULT:/.test(text)) return false;
  return Boolean(tr.error) || /permission|denied|not allowed|refus|blocked by/i.test(text);
}

// "Stop what you started" (agents/*.md "Leave nothing running"), checked at the agent's stop: a
// listener still running inside the stopped agent's linked worktree is `stale-process {pid, port,
// cwd}`. Only a LINKED worktree: in the main checkout a listener may be the orchestrator's own
// candidate server. `parity capacity --under` does the lsof work; no parity or lsof = no event.
function staleProcesses(cwd) {
  const git = (a) => spawnSync("git", ["-C", cwd, ...a], { encoding: "utf8", timeout: 3000 }).stdout?.trim();
  try {
    if (!git(["rev-parse", "--git-dir"]) || git(["rev-parse", "--git-dir"]) === git(["rev-parse", "--git-common-dir"])) return [];
    const root = git(["rev-parse", "--show-toplevel"]);
    const r = spawnSync("parity", ["capacity", "--under", root, "--dir", root, "--json"], { encoding: "utf8", timeout: 8000 });
    const st = JSON.parse(r.stdout).strays;
    return st?.status === "ok" ? st.listeners : [];
  } catch {
    return [];
  }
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
      round: num(state.round),
      card: card(ti.prompt),
      model: str(ti.model),
      session: str(input.session_id),
      transcript: tilde(input.transcript_path),
      phase: state.phase,
      capacity: capacity(),
    });
  } else if (event === "PostToolUse") {
    const tr = input.tool_response && typeof input.tool_response === "object" ? input.tool_response : {};
    if (isDenial(tr)) {
      denied(ti);
    } else if (tr.status === "async_launched") {
      emit(parityDir, "agent-backgrounded", { agent, id: str(input.tool_use_id), agentId: str(tr.agentId) });
    } else {
      const o = outcome(`${textOf(tr.content)}\n${typeof tr.error === "string" ? tr.error : ""}`, agent);
      emitStop(
        {
          agent,
          id: str(input.tool_use_id),
          agentId: str(tr.agentId),
          round: num(state.round),
          card: card(ti.prompt),
          ...o.stop,
          durationMs: num(tr.totalDurationMs),
          toolUses: num(tr.totalToolUseCount),
          // The docs: the final API request only, not a run total. Named so.
          lastRequestTokens: num(tr.totalTokens),
        },
        o.verdict,
      );
    }
  } else if (event === "PermissionDenied") {
    // Auto mode's classifier (or a deny rule) refused the dispatch after PreToolUse logged its start.
    denied(ti);
  } else if (event === "PostToolUseFailure") {
    const api = apiError(input.error);
    emitStop({
      agent,
      id: str(input.tool_use_id),
      round: num(state.round),
      card: card(ti.prompt),
      ok: false,
      signal: api ?? (brief(input.error, 160) || "tool-failure"),
      reason: api ? "api-error" : "tool-failure",
    });
  } else if (event === "SubagentStop") {
    const from = startOf(str(input.agent_id));
    const began = Date.parse(from?.start?.ts);
    const o = outcome(input.last_assistant_message, input.agent_type);
    const data = {
      agent: input.agent_type,
      id: from?.id,
      agentId: str(input.agent_id),
      // The stop carries the round/card the START recorded, not the state at stop time.
      round: num(from?.start?.round),
      card: str(from?.start?.card),
      durationMs: Number.isFinite(began) ? Math.max(0, Date.now() - began) : undefined,
      ...o.stop,
      agentTranscript: tilde(input.agent_transcript_path),
      source: "SubagentStop",
    };
    // Nothing joins this agent to a start: it is a FOREGROUND agent whose PostToolUse (which knows
    // the dispatch id and card) has not fired yet. That PostToolUse writes the one stop; this one
    // only keeps the transcript pointer and the outcome, as a detail.
    if (!from) emit(parityDir, "agent-stop-detail", data);
    else emitStop(data, o.verdict);
    if (typeof input.cwd === "string")
      for (const l of staleProcesses(input.cwd))
        emit(parityDir, "stale-process", { agent: input.agent_type, agentId: str(input.agent_id), pid: l.pid, port: l.port, cwd: l.cwd, command: str(l.command) });
  }
} catch {
  /* a timing log must never break the migration it measures */
}
done();
