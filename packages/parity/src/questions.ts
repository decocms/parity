/**
 * `.parity/questions.jsonl` — the one validated writer.
 *
 * The file stays what `hooks/lib/questions.mjs` reads: append-only, one JSON
 * object per line, the LAST line per id wins. Append-only is the point — a
 * second session answering one question while the run parks another must not
 * lose either write, and one JSON line is one write(), so they cannot interleave.
 *
 * Before this module the run wrote park lines with a heredoc. A heredoc writes
 * whatever the agent typed: a missing `status`, a stray quote, an id typed twice.
 * The Stop hook then counts the line as malformed or, worse, parses an
 * open question it can never match to an answer. Every writer goes through zod here.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { emitEvent } from "./events.ts";

/** Where the answer came from: so a review can tell a CLI answer from a click. */
const ANSWER_VIA = ["cli", "cockpit", "hub", "chat"] as const;

const ParkLine = z.object({
  id: z.string().regex(/^q-[\w.-]+$/, "id must look like q-<phase>-<n>"),
  ts: z.string(),
  status: z.literal("open"),
  kind: z.enum(["judgement", "hard-stop", "credential"]),
  phase: z.string().min(1),
  question: z.string().trim().min(1).max(2000),
  options: z.array(z.string().trim().min(1)).default([]),
  applied: z.string().trim().min(1),
  blocks: z.string().trim().min(1),
});

const AnswerLine = z.object({
  id: z.string().min(1),
  ts: z.string(),
  status: z.literal("answered"),
  answer: z.string().trim().min(1).max(4000),
  by: z.string().trim().min(1),
  via: z.enum(ANSWER_VIA),
  /** Untrusted context that came with the answer (a chat denial's reason). Never the answer itself. */
  note: z.string().trim().min(1).max(500).optional(),
});

export interface Question {
  id: string;
  status?: string;
  kind?: string;
  phase?: string;
  question?: string;
  options?: string[];
  applied?: string;
  blocks?: string;
  answer?: string;
  by?: string;
  via?: string;
  note?: string;
  [k: string]: unknown;
}

const file = (dir: string) => join(dir, "questions.jsonl");

/** Last line per id wins; an answer keeps the question text it answers. A torn line is skipped. */
export function readQuestions(dir: string): Question[] {
  const byId = new Map<string, Question>();
  const text = existsSync(file(dir)) ? readFileSync(file(dir), "utf8") : "";
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const q = JSON.parse(line) as Question;
      if (typeof q.id === "string" && q.id) byId.set(q.id, { ...byId.get(q.id), ...q });
    } catch {
      /* torn line — the hook counts these; a reader here just skips */
    }
  }
  return [...byId.values()];
}

type Result<T> = { ok: true; value: T } | { ok: false; error: string };
const zodError = (e: z.ZodError) =>
  e.issues.map((i) => `${i.path.join(".") || "line"}: ${i.message}`).join("; ");

function append(dir: string, line: object): void {
  mkdirSync(dir, { recursive: true });
  appendFileSync(file(dir), `${JSON.stringify(line)}\n`);
}

export interface ParkInput {
  id?: string;
  kind: string;
  phase: string;
  question: string;
  options?: string[];
  applied: string;
  blocks: string;
}

/** Park a question. Without an id, the next free `q-<phase>-<n>`. Emits `question-parked`. */
export function parkQuestion(dir: string, input: ParkInput): Result<z.infer<typeof ParkLine>> {
  const existing = readQuestions(dir);
  let id = input.id;
  if (!id) {
    let n = existing.length + 1;
    while (existing.some((q) => q.id === `q-${input.phase}-${n}`)) n++;
    id = `q-${input.phase}-${n}`;
  } else if (existing.some((q) => q.id === id)) {
    // Reusing an id would silently reopen (or overwrite) an answered question.
    return { ok: false, error: `question ${id} already exists` };
  }
  const parsed = ParkLine.safeParse({ ...input, id, ts: new Date().toISOString(), status: "open" });
  if (!parsed.success) return { ok: false, error: zodError(parsed.error) };
  append(dir, parsed.data);
  emitEvent(dir, "question-parked", { id, kind: parsed.data.kind, phase: parsed.data.phase });
  return { ok: true, value: parsed.data };
}

/** Answer an open question. Emits `question-answered`. */
export function answerQuestion(
  dir: string,
  id: string,
  answer: string,
  opts: { by?: string; via?: string; note?: string } = {},
): Result<z.infer<typeof AnswerLine>> {
  const q = readQuestions(dir).find((x) => x.id === id);
  if (!q) return { ok: false, error: `no question ${id}` };
  if (q.status !== "open")
    return { ok: false, error: `question ${id} is already ${q.status ?? "closed"}` };
  const parsed = AnswerLine.safeParse({
    id,
    ts: new Date().toISOString(),
    status: "answered",
    answer,
    by: opts.by ?? "user",
    via: opts.via ?? "cli",
    note: opts.note,
  });
  if (!parsed.success) return { ok: false, error: zodError(parsed.error) };
  append(dir, parsed.data);
  emitEvent(dir, "question-answered", { id, by: parsed.data.by, via: parsed.data.via });
  return { ok: true, value: parsed.data };
}
