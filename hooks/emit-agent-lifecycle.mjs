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

import { spawn, spawnSync } from "node:child_process";
import { closeSync, fstatSync, openSync, readSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { launchReap } from "./lib/reap.mjs";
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
      return {
        ok,
        signal: str(r.signal) ? brief(r.signal, 160) : undefined,
        // The gap an agent declared when it wrote its own script (agents/fixer.md): `parity timeline` lists it.
        probeGap: str(r.probeGap) ? brief(r.probeGap, 200) : undefined,
      };
    } catch {
      return {};
    }
  }
  return {};
}

// Who judges and who produces. `attempt` counts the producers' dispatches on one target, and a
// gate's verdict says which of them it judged, so rework is read off the log, not inferred from a
// repeated dispatch. Agent names arrive as `parity:porter` or `porter`.
const bare = (a) => String(a ?? "").replace(/^parity:/, "");
const GATES = new Set(["reviewer", "card-reviewer", "security", "qa"]);
// perf-optimizer is not one: it is dispatched again by design (one pass per budget) and no gate
// judges it, so counting its repeats would report rework that is just the schedule.
const PRODUCERS = new Set(["porter", "fixer"]);
// The target a dispatch works on: its card, else component@page, else the page. The component is
// part of it: two porters on different components of one page are two targets, not a retry. A
// producer dispatched with none of them has no attempt number (never a guess).
const targetKey = (e) => {
  const c = str(e.card);
  if (c) return c;
  const comp = str(e.component);
  const page = str(e.page);
  return comp ? (page ? `${comp}@${page}` : comp) : page;
};
// A dispatch the harness refused (denied) or that died (ok:false) did no work to redo: it does not
// count towards the next one's attempt.
const countable = (log, start) => !log.some((e) => e.type === "agent-stop" && e.id === start.id && (e.ok === false || e.signal === "denied"));
const producerStarts = (log, key) =>
  log.filter((e) => e.type === "agent-start" && PRODUCERS.has(bare(e.agent)) && targetKey(e) === key && countable(log, e));

// A gate's own decision, from its PARITY_RESULT: `approved` (reviewer, security, qa) with the
// blockers, else the findings, as reasons. No `approved` = no verdict: a gate that died on an API
// error or answered in counts only (card-reviewer) judged nothing, and nothing is written for it.
function verdictOf(text) {
  const lines = String(text ?? "").split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = lines[i].match(/PARITY_RESULT:\s*(\{.*\})\s*$/);
    if (!m) continue;
    try {
      const r = JSON.parse(m[1]);
      if (typeof r.approved !== "boolean") return undefined;
      const list = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === "string" && x).slice(0, 8).map((x) => brief(x, 200)) : []);
      return { approved: r.approved, reasons: list(r.blockers).length ? list(r.blockers) : list(r.findings), detail: str(r.verdict) ? brief(r.verdict, 40) : undefined };
    } catch {
      return undefined;
    }
  }
  return undefined;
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

// The worktree the agent works in: a `worktree: <path>` line among the prompt's first four lines, else
// the dispatching session's own cwd when that is inside one (`.parity/worktrees/<name>`). Absent, never
// guessed: the hub then falls back to matching by name for logs and dispatches that do not say.
function worktree(prompt, cwd) {
  for (const line of String(prompt ?? "").split("\n", 4)) {
    const m = line.trim().match(/^worktree:\s+(\S.*)$/);
    if (m) return tilde(m[1].trim());
  }
  const m = typeof cwd === "string" ? cwd.match(/^(.*[\\/]\.parity[\\/]worktrees[\\/][^\\/]+)/) : null;
  return m ? tilde(m[1]) : undefined;
}

// A background agent's SubagentStop knows only agentId. Join it back to its start through the
// log itself (`agent-backgrounded` / a foreground stop carry id + agentId), so the stop can carry
// the same id, round, card and a duration. Bounded to the log's tail: a long run's log is large.
function readLog() {
  try {
    const fd = openSync(join(parityDir, "events.jsonl"), "r");
    let text;
    let truncated = false;
    try {
      const size = fstatSync(fd).size;
      truncated = size > 8 * 1024 * 1024;
      const len = Math.min(size, 8 * 1024 * 1024);
      const buf = Buffer.alloc(len);
      readSync(fd, buf, 0, len, size - len);
      text = buf.toString("utf8");
    } finally {
      closeSync(fd);
    }
    const events = text.split("\n").flatMap((l) => {
      try {
        return [JSON.parse(l)];
      } catch {
        return [];
      }
    });
    // Only the tail is read: counting attempts over it would undercount on a long run.
    events.truncated = truncated;
    return events;
  } catch {
    return [];
  }
}

function startOf(agentId) {
  if (!agentId) return undefined;
  const ev = readLog();
  const id = ev.find((e) => e.agentId === agentId && e.id && (e.type === "agent-backgrounded" || e.type === "agent-stop"))?.id;
  return id ? { id, start: ev.find((e) => e.type === "agent-start" && e.id === id) } : undefined;
}

// PermissionDenied and the empty PostToolUse that follows it describe ONE refusal: one stop per dispatch id.
function denied(ti) {
  const id = str(input.tool_use_id);
  if (id && readLog().some((e) => e.type === "agent-stop" && e.id === id)) return;
  emit(parityDir, "agent-stop", { agent: str(ti.subagent_type) ?? "general-purpose", id, round: num(state.round), card: card(ti.prompt), ok: false, signal: "denied" });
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

// The listener check above only sees the stopped agent's own worktree, and the hook's cwd is the
// session's, so in a real run it found nothing in ten rounds while eleven servers of removed
// worktrees held memory. `parity capacity --reap` needs no owner: it stops a server whose worktree is
// gone or whose PR merged, and removes the worktrees nothing needs any more. It runs detached and
// writes its own events (`stale-process`, `worktree-removed`, and `reap-run` even when it did nothing).
function reapOrphans(parityDir) {
  launchReap(parityDir);
}

// `review-verdict {card, page, verdict: approve|changes, by, reasons, detail, attempt, id, agentId, round}`:
// emitted once per gate run (PostToolUse and SubagentStop both fire for a foreground agent, so a
// verdict already on the log for this id/agentId is not written again). `attempt` is the attempt of
// the producer dispatch it judged: the latest producer start on the same card (page, without one).
function reviewVerdict(agent, text, ref) {
  const gate = bare(agent);
  if (!GATES.has(gate)) return;
  const v = verdictOf(text);
  if (!v) return;
  const log = readLog();
  if (log.some((e) => e.type === "review-verdict" && ((ref.id && e.id === ref.id) || (ref.agentId && e.agentId === ref.agentId)))) return;
  const key = targetKey(ref);
  const judged = key ? producerStarts(log, key).at(-1) : undefined;
  emit(parityDir, "review-verdict", {
    card: ref.card,
    component: ref.component,
    page: ref.page,
    verdict: v.approved ? "approve" : "changes",
    by: gate,
    reasons: v.reasons,
    detail: v.detail,
    attempt: num(judged?.attempt),
    id: ref.id,
    agentId: ref.agentId,
    round: ref.round,
  });
}

// Tokens per dispatch go into the ledger from the transcripts (`parity usage --collect-only`,
// src/llm/agent-usage.ts). Detached: the hook returns at once and the collector (which waits out the
// transcript's last write itself) outlives it, so a stop never pays for re-reading the logs.
// Idempotent: whatever it misses is picked up by the next stop or the next `parity usage`/hub read.
function collectUsage(parityDir) {
  try {
    const child = spawn("parity", ["usage", "--collect-only", "--dir", parityDir], { detached: true, stdio: "ignore" });
    child.on("error", () => {}); // no parity on PATH just means no line
    child.unref();
  } catch {
    /* optional */
  }
}

try {
  const ti = input.tool_input ?? {};
  const agent = str(ti.subagent_type) ?? str(input.agent_type) ?? "general-purpose";
  if (event === "PreToolUse") {
    const at = { page: pagePath(state.currentPage), ...target(ti.prompt), card: card(ti.prompt) };
    const key = targetKey(at);
    const log = PRODUCERS.has(bare(agent)) && key ? readLog() : [];
    // Past the log window the count would be short: say nothing rather than a wrong number.
    const attempt = PRODUCERS.has(bare(agent)) && key && !log.truncated ? 1 + producerStarts(log, key).length : undefined;
    emit(parityDir, "agent-start", {
      agent,
      id: str(input.tool_use_id),
      task: brief(ti.description || ti.prompt, 120),
      page: pagePath(state.currentPage),
      ...target(ti.prompt),
      attempt,
      round: num(state.round),
      card: card(ti.prompt),
      worktree: worktree(ti.prompt, input.cwd),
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
      emit(parityDir, "agent-stop", {
        agent,
        id: str(input.tool_use_id),
        agentId: str(tr.agentId),
        round: num(state.round),
        card: card(ti.prompt),
        ...result(textOf(tr.content)),
        durationMs: num(tr.totalDurationMs),
        toolUses: num(tr.totalToolUseCount),
        // The docs: the final API request only, not a run total. Named so.
        lastRequestTokens: num(tr.totalTokens),
      });
      reviewVerdict(agent, textOf(tr.content), {
        card: card(ti.prompt),
        component: target(ti.prompt).component,
        page: target(ti.prompt).page ?? pagePath(state.currentPage),
        id: str(input.tool_use_id),
        agentId: str(tr.agentId),
        round: num(state.round),
      });
      reapOrphans(parityDir);
    }
  } else if (event === "PermissionDenied") {
    // Auto mode's classifier (or a deny rule) refused the dispatch after PreToolUse logged its start.
    denied(ti);
  } else if (event === "PostToolUseFailure") {
    emit(parityDir, "agent-stop", { agent, id: str(input.tool_use_id), round: num(state.round), card: card(ti.prompt), ok: false, signal: brief(input.error, 160) || undefined });
  } else if (event === "SubagentStop") {
    const from = startOf(str(input.agent_id));
    const began = Date.parse(from?.start?.ts);
    emit(parityDir, "agent-stop", {
      agent: input.agent_type,
      id: from?.id,
      agentId: str(input.agent_id),
      // The stop carries the round/card the START recorded, not the state at stop time.
      round: num(from?.start?.round),
      card: str(from?.start?.card),
      durationMs: Number.isFinite(began) ? Math.max(0, Date.now() - began) : undefined,
      ...result(input.last_assistant_message),
      agentTranscript: tilde(input.agent_transcript_path),
      source: "SubagentStop",
    });
    // A foreground agent's SubagentStop fires BEFORE its PostToolUse, when the log does not yet tie
    // its agentId to a start: a verdict written now would have no card or attempt, and the attributed
    // one the PostToolUse writes next would be dropped as a duplicate. So only a stop that resolved
    // its start (a background agent) writes here; a foreground one leaves it to the PostToolUse.
    if (from?.id)
      reviewVerdict(input.agent_type, input.last_assistant_message, {
        card: str(from.start?.card),
        component: str(from.start?.component),
        page: str(from.start?.page),
        id: from.id,
        agentId: str(input.agent_id),
        round: num(from.start?.round),
      });
    if (typeof input.cwd === "string")
      for (const l of staleProcesses(input.cwd))
        emit(parityDir, "stale-process", { agent: input.agent_type, agentId: str(input.agent_id), pid: l.pid, port: l.port, cwd: l.cwd, command: str(l.command) });
    reapOrphans(parityDir);
    collectUsage(parityDir);
  }
} catch {
  /* a timing log must never break the migration it measures */
}
done();
