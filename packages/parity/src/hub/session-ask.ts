/**
 * Who reads a message the owner writes to one session, and what happens when nobody will (#908).
 *
 * The box under a session used to take any text and file it in inbox.jsonl addressed to that session. Its
 * readers are the plugin's hooks, inside a Claude Code orchestrator: in a run the hub drives (V1) there is no
 * such session, so a question to an agent that had ended, or to "the orchestrator", sat in the file forever
 * while the screen said "aguardando a sessão". The rule now: a message goes into the inbox only when this
 * function names a reader, and every other one is answered by the hub's chat, with the session's steps as
 * context, or refused before it is sent.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { MigrationEvent } from "../events.ts";
import { skillPart } from "../llm/skill.ts";
import { stepsFile } from "../steps/ledger.ts";
import { pairRuns } from "../timeline/compute.ts";
import { liveRule, readEvents } from "./data.ts";

/**
 * `agent`: a hub dispatch that is running; its PostToolUse hook hands the message over (dispatch.ts).
 * `orchestrator`: a Claude Code orchestrator session exists (`pane.json`, written by its Stop hook), and its
 * hooks relay it. null: nobody will read it.
 */
export type Reader = "agent" | "orchestrator" | null;

export function messageReader(
  events: MigrationEvent[],
  key: string,
  dir: string,
  now = Date.now(),
): Reader {
  const orchestrator = existsSync(join(dir, "pane.json"));
  if (key === "orchestrator") return orchestrator ? "orchestrator" : null;
  const run = pairRuns(events).runs.find((r) => r.id === key);
  if (!run || !liveRule(events, now)(run)) return null;
  const start = events.find((e) => e.type === "agent-start" && e.id === key);
  // A hub dispatch reads its own; a subagent of the plugin hears it only through the orchestrator that started it.
  if (start?.source === "dispatch") return "agent";
  return orchestrator ? "orchestrator" : null;
}

/** Why a message to `to` would be read by nobody, as the refusal says it; null = somebody reads it. */
export function noReader(dir: string, to: string): string | null {
  if (!to) return "a message needs `to`: a session id from events.jsonl, or `orchestrator`";
  if (messageReader(readEvents(dir), to, dir)) return null;
  return to === "orchestrator"
    ? "nobody reads messages to `orchestrator` here: the hub's code runs this migration's loop, and no orchestrator session exists. Ask the hub's chat instead (Sessões, or the Chat button)."
    : `nobody reads messages to ${to} any more: that session is not running. Ask the hub's chat about it instead (Sessões, "Perguntar ao chat do hub").`;
}

/** The event that says a message went to the hub's chat, and which turn of it answers. */
export const HUB_ASKED = "hub-chat-asked";

/**
 * What the hub's chat is given: the question, whose session it is about, and where that session's steps are.
 * The steps are a path, not pasted: the chat reads files, and a long session would not fit in a message.
 */
export function askPrompt(
  events: MigrationEvent[],
  key: string,
  text: string,
  m: { name: string; dir: string },
): string {
  const start = events.find((e) => e.type === "agent-start" && e.id === key);
  const stop = [...events].reverse().find((e) => e.type === "agent-stop" && e.id === key);
  const about =
    key === "orchestrator"
      ? skillPart("general-chat", "about-migration", { migration: m.name, dir: m.dir })
      : skillPart("general-chat", "about-session", {
          migration: m.name,
          dir: m.dir,
          agent: String(start?.agent ?? "an agent"),
          session: key,
          task: String(start?.task ?? "—"),
          ended: stop
            ? `ended ${stop.ts} (${stop.status ?? (stop.ok ? "done" : "failed")})`
            : "no longer running",
          steps: stepsOf(m.dir, key),
        });
  return skillPart("general-chat", "session-question", { about, question: text.trim() });
}

function stepsOf(dir: string, key: string): string {
  try {
    const f = stepsFile(dir, key);
    return existsSync(f) ? f : "(this session left no steps file)";
  } catch {
    return "(this session left no steps file)";
  }
}
