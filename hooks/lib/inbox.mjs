// `.parity/inbox.jsonl` — tasks the owner sent in (`parity task add`, the hub, MCP).
//
// Append-only like events.jsonl, so a second writer never loses a line. The Stop
// hook delivers an item once: `.parity/inbox.cursor` holds the id of the last
// item it handed to the session. Ids are append-ordered, so "undelivered" is
// "after the cursor's line"; an unknown cursor id means "deliver everything"
// (a duplicate delivery is recoverable, a lost task is not).
//
// packages/parity/src/task/inbox.ts reads the same file for the CLI. The two are
// kept apart on purpose (the published CLI cannot import the plugin's hooks);
// tests/plugin/inbox.test.ts feeds both the same file.

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function parseInbox(text) {
  const items = [];
  let malformed = 0;
  for (const line of String(text ?? "").split("\n")) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line);
      if (!r || typeof r.id !== "string" || !r.id || typeof r.text !== "string") throw new Error("shape");
      items.push(r);
    } catch {
      malformed++;
    }
  }
  return { items, malformed };
}

export function readInbox(parityDir) {
  try {
    return parseInbox(readFileSync(join(parityDir, "inbox.jsonl"), "utf8"));
  } catch {
    return { items: [], malformed: 0 };
  }
}

export function readCursor(parityDir) {
  try {
    return readFileSync(join(parityDir, "inbox.cursor"), "utf8").trim();
  } catch {
    return "";
  }
}

export const undelivered = (items, cursor) => {
  const at = items.findIndex((i) => i.id === cursor);
  return at < 0 ? items : items.slice(at + 1);
};

export const writeCursor = (parityDir, id) => writeFileSync(join(parityDir, "inbox.cursor"), `${id}\n`);
