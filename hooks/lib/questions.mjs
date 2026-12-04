// `.parity/questions.jsonl` — questions the run parked instead of asking.
//
// Append-only, one JSON object per line, like events.jsonl. Append-only is the
// point: the orchestrator parks a question while the user may be answering
// another one from a second session, and a read-modify-write of a JSON array
// (or of migration.json) would lose whichever write landed first.
//
//   park:   {"id","ts","status":"open","kind","phase","question","options":[],"applied","blocks"}
//   answer: {"id","ts","status":"answered","answer","by","via"}
//
// Written only by `parity question add|answer` (packages/parity/src/questions.ts),
// which validates each line; this reader stays tolerant of older hand-written ones.
//
// The current state of an id is its LAST line. `applied` is the default the run
// went on with, or "blocked" when it could not continue past the question.
// Malformed lines are counted, never dropped silently: a question that failed to
// parse is a question nobody will ever answer.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export function parseQuestions(text) {
  const byId = new Map();
  let malformed = 0;
  for (const line of String(text ?? "").split("\n")) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line);
      if (!r || typeof r.id !== "string" || !r.id) throw new Error("no id");
      const prev = byId.get(r.id);
      // An answer keeps the question text it answers.
      byId.set(r.id, r.status === "answered" && prev ? { ...prev, ...r } : { ...r });
    } catch {
      malformed++;
    }
  }
  return { questions: [...byId.values()], malformed };
}

export const openQuestions = (parsed) => parsed.questions.filter((q) => q.status !== "answered");

export function readQuestions(parityDir) {
  const file = join(parityDir, "questions.jsonl");
  try {
    return existsSync(file)
      ? parseQuestions(readFileSync(file, "utf8"))
      : { questions: [], malformed: 0 };
  } catch {
    return { questions: [], malformed: 0 };
  }
}
