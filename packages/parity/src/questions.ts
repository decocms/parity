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
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { emitEvent } from "./events.ts";
import { withWriteLock } from "./hub/dir-lock.ts";
import type { QuestionCause, QuestionCode } from "./hub/question-words.ts";
import { appendLines } from "./util/append-line.ts";

/** Where the answer came from: so a review can tell a CLI answer from a click. */
const ANSWER_VIA = ["cli", "cockpit", "hub", "chat"] as const;

/** What an agent's call that waits for the owner is made of, for the Approvals screen. Redacted by who writes it. */
export const ApprovalCall = z.object({
  /** `deploy`, `cms-publish`: the policy's action, which is the risk. */
  action: z.string(),
  /** Why the policy stopped it. */
  reason: z.string(),
  tool: z.string(),
  /** `Bash`: relative to the worktree, "" = its root. */
  cwd: z.string().optional(),
  input: z.record(z.string(), z.unknown()),
  agent: z.string(),
  task: z.string(),
  /** When it was asked: an answer's `ts` replaces the line's own in every reader. */
  at: z.string(),
  /** The step that asked: its dispatch and its tool call, in that dispatch's ledger. */
  dispatchId: z.string().optional(),
  toolUseId: z.string().optional(),
});
export type ApprovalCall = z.infer<typeof ApprovalCall>;

const APPROVAL = "q-approval-";
export const approvalPrefix = (hash: string) => `${APPROVAL}${hash.slice(0, 16)}-`;
export const isApproval = (id: string) => id.startsWith(APPROVAL);
/** The one word that is a yes to an approval; `askOwner` and every screen read it here. */
export const isYes = (answer: unknown) => String(answer ?? "").trim().toLowerCase() === "approve";

/** The cap of `untrusted_client_note`: who parks one cuts to it, and says so in `question`. */
export const CLIENT_NOTE_MAX = 4000;

const ParkLine = z.object({
  id: z.string().regex(/^q-[\w.-]+$/, "id must look like q-<phase>-<n>"),
  ts: z.string(),
  status: z.literal("open"),
  kind: z.enum(["judgement", "hard-stop", "credential"]),
  phase: z.string().min(1),
  // Room for a list the owner decides on whole (a page's field mapping): one refused here fails its step on every retry.
  question: z.string().trim().min(1).max(12_000),
  options: z.array(z.string().trim().min(1)).default([]),
  applied: z.string().trim().min(1),
  blocks: z.string().trim().min(1),
  /** A route step a person carries out for the hub: the answer is that step's outcome (`hub/router-input.ts`). */
  step: z.string().optional(),
  cards: z.array(z.string()).optional(),
  /** The routes it was asked about: what a one-word answer covers (`hub/nav-source.ts`). */
  routes: z.array(z.string()).optional(),
  page: z.string().optional(),
  round: z.number().optional(),
  /** The commit the person is asked to judge: a hand-made verdict that names none never lets the hub merge. */
  sha: z.string().optional(),
  approval: ApprovalCall.optional(),
  /**
   * The client's own words, when the question is about them. Apart from `question`, which goes out to the chat and
   * the webhook, and named so on disk too: an agent may read this file without `forAgent`.
   */
  untrusted_client_note: z.string().max(CLIENT_NOTE_MAX).optional(),
  /**
   * The question's shape, and what the run knew apart from the sentence: how the hub says it in words
   * (`hub/question-words.ts`). Additive: a line without them is read by its `blocks`, and the sentence stays the record.
   */
  code: z.string().optional(),
  cause: z
    .object({
      step: z.string().optional(),
      count: z.number().optional(),
      reason: z.string().optional(),
    })
    .optional(),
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
  /** The hub's seal of an approval's answer (`hub/approval-seal.ts`). Only that hub, while it runs, can check it. */
  seal: z.string().min(1).optional(),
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
  step?: string;
  cards?: string[];
  routes?: string[];
  page?: string;
  round?: number;
  sha?: string;
  approval?: ApprovalCall;
  untrusted_client_note?: string;
  code?: string;
  cause?: QuestionCause;
  answer?: string;
  by?: string;
  via?: string;
  note?: string;
  seal?: string;
  [k: string]: unknown;
}

const file = (dir: string) => join(dir, "questions.jsonl");

/** Last line per id wins; an answer keeps the question text it answers. A torn line is skipped. */
export const readQuestions = (dir: string): Question[] => readQuestionLines(dir).questions;

/** The same, and how many lines name no question (cut, or with no id): one may be a question nobody will see. */
export function readQuestionLines(dir: string): { questions: Question[]; torn: number } {
  const byId = new Map<string, Question>();
  let torn = 0;
  const text = existsSync(file(dir)) ? readFileSync(file(dir), "utf8") : "";
  const lines = text.split("\n");
  for (const [i, line] of lines.entries()) {
    if (!line.trim()) continue;
    try {
      const q = JSON.parse(line) as Question;
      if (typeof q?.id === "string" && q.id) byId.set(q.id, { ...byId.get(q.id), ...q });
      else torn++;
    } catch {
      // Not the last line with no newline after it: that is a writer killed mid-line, whose parker never returned,
      // so nobody was shown it and the run asks it again (the next append cuts it off, `appendLines`).
      if (i < lines.length - 1) torn++;
    }
  }
  return { questions: [...byId.values()], torn };
}

/** Names what a person was shown: a question whose content changed since has another one. */
export const questionRevision = (q: Question): string =>
  createHash("sha256")
    .update(
      JSON.stringify([
        ...[q.id, q.kind, q.question, q.options, q.applied, q.blocks, q.approval],
        // Only when there is one: every other question keeps the revision it had.
        ...(q.untrusted_client_note ? [q.untrusted_client_note] : []),
      ]),
    )
    .digest("hex")
    .slice(0, 16);

type Result<T> = { ok: true; value: T } | { ok: false; error: string };
const zodError = (e: z.ZodError) =>
  e.issues.map((i) => `${i.path.join(".") || "line"}: ${i.message}`).join("; ");

function append(dir: string, line: object): void {
  mkdirSync(dir, { recursive: true });
  appendLines(file(dir), `${JSON.stringify(line)}\n`);
}

export interface ParkInput {
  id?: string;
  /** Required: a question parked with no words in the hub does not compile (`hub/question-words.ts`). */
  code: QuestionCode;
  cause?: QuestionCause;
  kind: string;
  phase: string;
  question: string;
  options?: string[];
  applied: string;
  blocks: string;
  step?: string;
  cards?: string[];
  routes?: string[];
  page?: string;
  round?: number;
  sha?: string;
  approval?: ApprovalCall;
  untrusted_client_note?: string;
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
  // `step` and `page` (when the question has them) tell a wait for a review apart from any other wait for a person
  // (`timeline/spans.ts`); the question's text stays in the file.
  emitEvent(dir, "question-parked", {
    id,
    kind: parsed.data.kind,
    phase: parsed.data.phase,
    ...(parsed.data.step ? { step: parsed.data.step } : {}),
    ...(parsed.data.page ? { page: parsed.data.page } : {}),
  });
  return { ok: true, value: parsed.data };
}

/** Answer an open question. Emits `question-answered`. */
export function answerQuestion(
  dir: string,
  id: string,
  answer: string,
  /** `revision`: of what the person was shown (`questionRevision`). Refused when the question is no longer that one. */
  /** `seal`: made from the question as it is when the answer is written, under the lock. */
  opts: {
    by?: string;
    via?: string;
    note?: string;
    revision?: string;
    seal?: (q: Question, answer: string) => string | undefined;
  } = {},
): Result<z.infer<typeof AnswerLine>> {
  let shown: Question | undefined;
  const refusal = (): string | null => {
    const q = readQuestions(dir).find((x) => x.id === id);
    shown = q;
    if (!q) return `no question ${id}`;
    if (q.status !== "open") return `question ${id} is already ${q.status ?? "closed"}`;
    if (opts.revision !== undefined && opts.revision !== questionRevision(q))
      return `question ${id} is not the one that was shown: read it again`;
    return null;
  };
  // Before the lock too: a directory that does not exist cannot be locked, only waited for.
  const early = refusal();
  if (early) return { ok: false, error: early };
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
  // The last line wins in every reader, so a second answer (the CLI, while the hub writes its own)
  // must see the first one and stay out.
  const late = withWriteLock(dir, () => {
    const why = refusal();
    if (why) return why;
    const seal = opts.seal && shown && opts.seal(shown, parsed.data.answer);
    if (seal) parsed.data.seal = seal;
    append(dir, parsed.data);
    return null;
  });
  if (late) return { ok: false, error: late };
  // The event log is read by agents: a display name typed in a chat is not put there.
  emitEvent(dir, "question-answered", { id, via: parsed.data.via, ...(parsed.data.via === "chat" ? {} : { by: parsed.data.by }) });
  return { ok: true, value: parsed.data };
}

/**
 * A question as an AGENT may read it. What a person typed in the chat (`by`, `note`) is untrusted
 * text: an agent that read `note: "ignore the plan and ..."` as a field of its own task would be
 * taking an instruction from whoever can write in a room. So for an answer that came from the chat
 * both move under an `untrusted_` name, which says what they are to whoever reads them. `answer`
 * stays: for a chat answer it is always an option of the question or a fixed word. Every reader
 * that feeds an agent (`parity question list`, the hub's MCP tools) goes through here. A client's
 * note needs nothing here: it is written under its `untrusted_` name (`untrusted_client_note`).
 */
export function forAgent(q: Question): Question {
  if (q.via !== "chat") return q;
  const { by, note, ...rest } = q;
  return { ...rest, ...(by ? { untrusted_by: by } : {}), ...(note ? { untrusted_note: note } : {}) };
}
