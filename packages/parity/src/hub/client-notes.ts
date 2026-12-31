/**
 * The `client-notes` phase (`skills/migration-orchestrator/phases/reconcile.md`, "client-notes"): the comments the
 * client left on the page cards of the Studio board, read back with `parity plan notes --json` and handed to the
 * owner. It replaces the by-hand todo the run router gave a person for the phase.
 *
 * What holds:
 *   - Skipped, with why, when the board is not Studio (`board` of the contract), or when no page of the plan has a
 *     card: there is nothing to read, and no read is tried.
 *   - Studio refusing the read (no login, an expired one, an error) is one question for the step, never a pass and
 *     never one per page. Its "skip" answer skips the phase.
 *   - Each note is a proposal, never applied: `as-is` and `upgrade` are the owner's, and a delegation in the run
 *     contract covers the agent's own judgement calls, not a third party's request. Code cannot tell a request from
 *     a remark without a model, so every new note parks one `judgement` question, and the owner classifies it. The
 *     plan row is left as it is.
 *   - Once per note: a note whose question exists, answered or not, is never asked again (`CLIENT_NOTE` + its id).
 *   - Nothing is posted on the client's board. The end says so (`posted: false`), so nobody reads the client as
 *     acknowledged: their card shows no reply until a person writes one.
 *   - The note is client content. It goes into the local question and nowhere else: not into the end's reason, an
 *     event, a feedback record, nor the webhook the hub notifies (`notify.ts` sends a fixed line for these).
 */
import { join, resolve } from "node:path";
import { z } from "zod";
import { STUDIO_LOGIN_HINT } from "../board/studio.ts";
import { emitEvent } from "../events.ts";
import { loadPlan } from "../migrate/plan.ts";
import { type Question, parkQuestion, readQuestions } from "../questions.ts";
import { contractGate, contractView } from "./contract.ts";
import { readJson } from "./data.ts";
import type { Json } from "./page-loop-record.ts";
import type { PageLoopDeps } from "./page-loop.ts";

/** A note's question `blocks`: the prefix and the Studio comment id. Opaque, so it can be shown anywhere. */
export const CLIENT_NOTE = "client-notes: note ";
const ASK_STUDIO = "client-notes: studio";
/** A comment is a sentence or a paragraph; a wall of text is cut, and the owner reads the rest on the card. */
const NOTE_CHARS = 1500;
const NOT_POSTED =
  "nothing was posted on the client's board: the acknowledgement was not posted, and their card shows no reply";

const Notes = z.object({
  notes: z.array(
    z.object({
      path: z.string(),
      boardItemId: z.string(),
      commentId: z.string().min(1),
      body: z.string(),
      createdAt: z.string().optional(),
    }),
  ),
});

export interface ClientNotesDeps {
  /** `parity <args>` as its own process (`parityProcess`); a script in tests. */
  parity: PageLoopDeps["parity"];
}

export type ClientNotesOutcome =
  | { status: "skipped"; reason: string }
  | {
      status: "read";
      reason: string;
      /** Cards read, notes open on them, and the ids of the questions this visit parked. */
      cards: number;
      notes: number;
      asked: string[];
      /** Notes asked about by an earlier visit, not asked again. */
      known: number;
      posted: false;
    }
  | { status: "waiting"; reason: string; questionId: string }
  | { status: "failed"; reason: string };

export async function runClientNotes(
  o: { dir: string; signal?: AbortSignal },
  deps: ClientNotesDeps,
): Promise<ClientNotesOutcome> {
  const dir = resolve(o.dir);
  const signal = o.signal ?? new AbortController().signal;
  const end = (out: ClientNotesOutcome): ClientNotesOutcome => {
    emitEvent(dir, "client-notes-end", out);
    return out;
  };
  const failed = (reason: string) => end({ status: "failed", reason });
  const gate = contractGate(dir);
  if (gate) return failed(`the client notes were not read: ${gate}`);
  const state = readJson<Json>(join(dir, "migration.json"));
  if (!state) return failed(`cannot read ${join(dir, "migration.json")}`);
  const board =
    contractView(dir).items.find((i) => i.item === "board")?.value ?? state.board?.destination;
  if (board !== "studio")
    return end({
      status: "skipped",
      reason: `the board is ${board ?? "none"}, not studio: the client has no card to comment on`,
    });
  const plan = loadPlan(dir);
  if (!plan) return failed(`no migration-plan.json in ${dir}`);
  const cards = plan.pages.filter((p) => p.boardItemId).length;
  if (!cards)
    return end({
      status: "skipped",
      reason: "no page of the plan has a card on the Studio board yet: there is no note to read",
    });

  const questions = readQuestions(dir);
  const studio = questions.filter((q) => q.blocks === ASK_STUDIO).at(-1);
  if (studio?.status === "open")
    return end({ status: "waiting", reason: "Studio refused the read", questionId: studio.id });
  const r = await deps.parity(["plan", "notes", "--dir", dir, "--json"], signal);
  if (r.exit !== 0) {
    // Only stderr: it says why Studio refused, and holds no note.
    const why = ((r.err ?? "").trim().split("\n").at(-1) ?? "").slice(0, 300) || `exit ${r.exit}`;
    if (studio?.status === "answered" && /^\s*skip\b/i.test(studio.answer ?? ""))
      return end({
        status: "skipped",
        reason: `${studio.id} was answered "skip": the notes are not read (Studio: ${why})`,
      });
    const q = parkQuestion(dir, {
      kind: "hard-stop",
      phase: "client-notes",
      question: `Studio refused to read the client's notes on the page cards: ${why}. On the hub's machine, ${STUDIO_LOGIN_HINT}, then answer "retry"; or answer "skip" to leave the notes unread in this run.`,
      options: ["retry", "skip"],
      applied: "blocked",
      blocks: ASK_STUDIO,
    });
    if (!q.ok) return failed(`the question could not be parked: ${q.error}`);
    return end({
      status: "waiting",
      reason: `Studio refused the read: ${why}`,
      questionId: q.value.id,
    });
  }
  let notes: z.infer<typeof Notes>["notes"];
  try {
    notes = Notes.parse(JSON.parse(r.out)).notes;
  } catch {
    // A read that cannot be parsed is not "no notes": it would read as a client with nothing to say.
    return failed("`parity plan notes --json` printed nothing this step can read as notes");
  }

  const asked: string[] = [];
  const seen = (id: string) => questions.some((q: Question) => q.blocks === `${CLIENT_NOTE}${id}`);
  const fresh = notes.filter((n) => !seen(n.commentId));
  for (const n of fresh) {
    const body = n.body.trim();
    const q = parkQuestion(dir, {
      kind: "judgement",
      phase: "client-notes",
      page: n.path,
      question: `The client commented on the card of ${n.path}${n.createdAt ? ` (${n.createdAt})` : ""}:\n\n«${body.length > NOTE_CHARS ? `${body.slice(0, NOTE_CHARS)}…` : body}»\n\nA note is a proposal: the run changed nothing for it. If it asks for a change, the decision is yours (\`parity plan set-reference <component> --url <site>\`, \`parity plan set-status <component> upgrade\` or \`as-is\`). Nothing was posted on the card: reply to the client there yourself. Answer "keep" (measure against production as now), "upgrade" or "as-is" once applied, or "noted" for a remark that asks for nothing.`,
      options: ["keep", "upgrade", "as-is", "noted"],
      applied: "kept measuring against prod; nothing posted on the card",
      blocks: `${CLIENT_NOTE}${n.commentId}`,
    });
    if (!q.ok)
      return failed(`the question for a note on ${n.path} could not be parked: ${q.error}`);
    asked.push(q.value.id);
  }
  const known = notes.length - fresh.length;
  return end({
    status: "read",
    reason: `${cards} card(s) read: ${
      notes.length
        ? `${notes.length} open note(s), ${asked.length} parked for the owner, ${known} asked before`
        : "no open note from the client"
    }; ${NOT_POSTED}`,
    cards,
    notes: notes.length,
    asked,
    known,
    posted: false,
  });
}
