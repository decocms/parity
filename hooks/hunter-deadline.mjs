#!/usr/bin/env node
// The hunter's timebox, enforced from outside the prompt.
//
// Why: `huntMinutes: 30` was a sentence in the hunter's prompt and an LLM cannot read a clock;
// measured over 13 runs it averaged 51.8 min. The dispatch now carries an absolute `deadline`
// (ISO) and this hook is what makes it bind.
//
//  1. PreToolUse(Agent|Task) dispatching a hunter: read `deadline` (or `budget` minutes) from
//     the prompt and park it as `.parity/hunt/deadlines/pending-<tool_use_id>.json`.
//  2. PreToolUse from inside a hunter (`agent_id` set): the first call claims the OLDEST pending
//     entry as `agent-<agent_id>.json`, so two parallel hunters never share a deadline. After
//     `deadline + grace` every tool call is denied except Write under `.parity/hunt/`, with a
//     reminder to write what it has and its `deferred` list, then stop.
//
// ponytail: the claim is FIFO by dispatch time. PreToolUse(Agent) has the prompt but no agent id,
// and the subagent's hooks have the id but no prompt, so the two are joined by order; two hunters
// that start in the opposite order of their dispatch swap deadlines. Fixed by a hook that sees both.
// ponytail: a `runner` the hunter dispatched before the deadline keeps running after it — the hook only
// sees the hunter's own calls. The hunter puts a `timeout` on every command it delegates (hunter.md).
// Fails OPEN on any error; no active migration → untouched.

import { mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

const GRACE_MS = Number(process.env.PARITY_HUNT_GRACE_S ?? 120) * 1000;
const allow = () => process.exit(0);
const deny = (reason) => {
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason },
    }),
  );
  process.exit(0);
};
const isHunter = (t) => /^(parity:)?hunter$/.test(String(t ?? ""));

let input;
try {
  input = JSON.parse(await new Promise((r) => { let s = ""; process.stdin.on("data", (c) => (s += c)); process.stdin.on("end", () => r(s)); }));
} catch {
  allow();
}
if (!input || typeof input !== "object") allow();

// Every Bash/Read/Write/Grep/Glob of every session starts this process: do nothing heavier than
// parsing the input until we know it is a hunter dispatch or a hunter's own call.
const dispatch = (input.tool_name === "Agent" || input.tool_name === "Task") && isHunter(input.tool_input?.subagent_type);
const inside = !dispatch && isHunter(input.agent_type) && typeof input.agent_id === "string" && input.agent_id;
if (!dispatch && !inside) allow();

let active;
try {
  const { activeMigration } = await import("./lib/state.mjs");
  active = activeMigration(input.cwd || process.cwd());
} catch {
  allow();
}
if (!active) allow();
const dir = join(dirname(active.file), "hunt", "deadlines");

function deadlineFrom(prompt) {
  const iso = /deadline\W{0,6}(\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d{2}:?\d{2})?)/i.exec(prompt);
  if (iso && Number.isFinite(Date.parse(iso[1]))) return Date.parse(iso[1]);
  const min = /budget\W{0,6}(\d+(?:\.\d+)?)/i.exec(prompt);
  return min ? Date.now() + Number(min[1]) * 60_000 : null;
}

try {
  if (dispatch) {
    const at = deadlineFrom(String(input.tool_input?.prompt ?? ""));
    if (at === null) allow();
    mkdirSync(dir, { recursive: true });
    const id = String(input.tool_use_id ?? `${Date.now()}-${process.pid}`).replace(/[^\w-]/g, "_");
    writeFileSync(join(dir, `pending-${id}.json`), JSON.stringify({ deadline: at, dispatchedAt: Date.now() }));
    allow();
  }

  const mine = join(dir, `agent-${String(input.agent_id).replace(/[^\w-]/g, "_")}.json`);
  let deadline;
  try {
    deadline = JSON.parse(readFileSync(mine, "utf8")).deadline;
  } catch {
    const now = Date.now();
    const pending = readdirSync(dir)
      .filter((f) => f.startsWith("pending-"))
      .map((f) => {
        try { return { f, ...JSON.parse(readFileSync(join(dir, f), "utf8")) }; } catch { return null; }
      })
      .filter(Boolean)
      // A dispatch that never started (cancelled, or denied by another hook) leaves its entry
      // behind. Handing that out would give the next hunter a dead deadline and deny it on the
      // first call, so an entry past its deadline + grace is dropped.
      .filter((p) => {
        const stale = now > p.deadline + GRACE_MS;
        if (stale) try { unlinkSync(join(dir, p.f)); } catch {}
        return !stale;
      })
      .sort((a, b) => a.dispatchedAt - b.dispatchedAt);
    for (const p of pending) {
      try {
        renameSync(join(dir, p.f), mine); // atomic: a racing hunter loses and takes the next one
        deadline = p.deadline;
        break;
      } catch {}
    }
  }
  if (!Number.isFinite(deadline) || Date.now() <= deadline + GRACE_MS) allow();

  const parity = dirname(active.file);
  const huntDir = `${resolve(parity, "hunt")}/`;
  const target = input.tool_input?.file_path ?? input.tool_input?.path;
  // The findings file lives in qa/, not hunt/: a late hunter that cannot write it loses everything it found.
  // hunt/deadlines/ holds the hunter's own deadline: a late hunter must not be able to rewrite it.
  const writable = (p) => (p.startsWith(huntDir) && !p.startsWith(`${huntDir}deadlines/`)) || (dirname(p) === resolve(parity, "qa") && /^hunt-round-[\w.-]+\.json$/.test(basename(p)));
  if (input.tool_name === "Write" && typeof target === "string" && writable(resolve(input.cwd || process.cwd(), target))) allow();
  deny(
    `Hunt deadline passed (${new Date(deadline).toISOString()}). Stop exploring: write the drafts and files you have under ` +
      `.parity/hunt/ and the findings file .parity/qa/hunt-round-<n>.json, then end with your PARITY_RESULT — verdict "partial", and a "deferred" list naming every route/cell/` +
      `idea you did not get to. Only Write to those paths is allowed now.`,
  );
} catch {
  allow();
}
