#!/usr/bin/env node
// PostToolUse(*) — hands hub chat messages to the orchestrator MID-TURN.
//
// The Stop hook delivers the inbox only when a turn ends, and an autonomous
// orchestrator's turn can run for an hour: a question typed in the hub chat sat
// unread that long, which is not a conversation. A chat message
// (`kind: "message"`) needs no bookkeeping the Stop hook owns (no card, no
// task-status), so it goes out on the next tool call instead, as
// additionalContext. Tasks, comments and budgets stay with the Stop hook — they
// move the cursor and the loop decision, and those are judged at turn end.
//
// Main thread only (no `agent_type`): the orchestrator is the one who relays.
// Delivered ids go to inbox.chat-delivered so the Stop hook skips them. Fails
// open and silent: a delivery hook must never break a tool call.

import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { chatMessage } from "./lib/cards.mjs";
import { readEvents } from "./lib/halts.mjs";
import { isChat, markChatDelivered, readChatDelivered, readCursor, readInbox, undelivered } from "./lib/inbox.mjs";
import { activeMigration, emit } from "./lib/state.mjs";

const done = () => process.exit(0);

try {
  const input = JSON.parse(readFileSync(0, "utf8"));
  if (input.agent_type) done();
  const active = activeMigration(input.cwd || process.cwd());
  if (!active) done();
  const parityDir = dirname(active.file);
  const sent = readChatDelivered(parityDir);
  const chats = undelivered(readInbox(parityDir).items, readCursor(parityDir)).filter((i) => isChat(i) && !sent.has(i.id));
  if (!chats.length) done();
  // Marked before printing: a crash between the two loses the mid-turn hand-over,
  // and the message still shows in the hub; printing first could repeat it forever.
  markChatDelivered(parityDir, chats.map((i) => i.id));
  for (const i of chats) emit(parityDir, "chat-delivered", { message: i.id, to: i.to, via: "mid-turn" });
  const events = readEvents(parityDir);
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: chats.map((i) => chatMessage(i, events)).join("\n") },
    }),
  );
} catch {
  /* fail open */
}
done();
