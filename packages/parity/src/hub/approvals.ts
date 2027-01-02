/**
 * The Approvals screen: what waits for the owner's yes, and what was decided. A request is a parked
 * question an agent's call left (`dispatch-approval.ts`); a decision taken under the run contract is a
 * `decision` event with `delegated: true`, which nobody was asked about and the owner may still reverse.
 *
 * As everywhere in `.parity/`, WHO is what the line says: the agent runs as the same OS user (#905).
 * With sign-in, that is still what this screen shows, but a dispatch the hub runs takes a yes only with
 * the hub's seal (`approval-seal.ts`); `sealed` tells the screen which of the two the person is in.
 */
import {
  ApprovalCall,
  type Question,
  isApproval,
  isYes,
  questionRevision,
  readQuestionLines,
} from "../questions.ts";
import { readEventsOrThrow } from "./data.ts";
import { redactSecrets, secretName } from "./redact.ts";

export type ApprovalPreview =
  | { type: "command"; command: string; cwd: string; options: string | null }
  | { type: "tool"; tool: string; args: Array<[name: string, value: string]> }
  | { type: "text"; text: string };

export interface ApprovalItem {
  id: string;
  /** The risk: `deploy`, `cms-publish`, `delegated`, or null when the request did not record it. */
  action: string | null;
  /** Why it was stopped, or why the delegate decided so. */
  reason: string | null;
  status: "pending" | "approved" | "denied" | "decided";
  preview: ApprovalPreview;
  agent: string | null;
  task: string | null;
  blocks: string | null;
  askedAt: string | null;
  /** Sent back with the answer; only a pending request has one. */
  revision?: string;
  decision?: {
    by: "person" | "delegation";
    /** null = the record does not say who. */
    name: string | null;
    via: string | null;
    at: string | null;
    answer: string;
  };
  /** A session of the Sessions screen and the call in it. null = the request did not record its step. */
  step: { session: string; call: string } | null;
}
export interface ApprovalsView {
  /** Oldest pending first, then the decided ones, newest first. */
  items: ApprovalItem[];
  /** Lines of `questions.jsonl` that do not parse: a request may be in one of them. */
  torn: number;
  /**
   * True: people sign in, and only an answer given here by a signed-in admin can let an agent's call run, in a
   * dispatch the hub started. False: no person is verified, and any line in `questions.jsonl` counts as the owner's.
   */
  sealed: boolean;
}

const str = (v: unknown) => (typeof v === "string" && v ? v : null);
const clean = (v: unknown) => (str(v) ? redactSecrets(v as string) : null);
/** Redacted by its name as well: the file is the agent's to write, so the writer's redaction is not trusted. */
const shown = (name: string, v: unknown): string =>
  secretName(name) && typeof v === "string"
    ? "[redacted]"
    : redactSecrets(
        typeof v === "string"
          ? v
          : (JSON.stringify(
              v,
              (k, x) => (typeof x === "string" && secretName(k) ? "[redacted]" : x),
              2,
            ) ?? ""),
      );

function previewOf(call: ApprovalCall | null, q: Question): ApprovalPreview {
  if (!call) return { type: "text", text: clean(q.question) ?? "" };
  if (call.tool === "Bash" && typeof call.input.command === "string") {
    const { command, ...rest } = call.input;
    return {
      type: "command",
      command: shown("command", command),
      cwd: call.cwd ?? "",
      options: Object.keys(rest).length ? shown("options", rest) : null,
    };
  }
  return {
    type: "tool",
    tool: call.tool,
    args: Object.entries(call.input).map(([k, v]) => [k, shown(k, v)]),
  };
}

function ofQuestion(q: Question): ApprovalItem {
  const call = ApprovalCall.safeParse(q.approval).data ?? null;
  const open = q.status === "open";
  const by = str(q.by);
  return {
    id: q.id,
    action: call?.action ?? null,
    reason: clean(call?.reason),
    status: open ? "pending" : isYes(q.answer) ? "approved" : "denied",
    preview: previewOf(call, q),
    agent: call?.agent ?? null,
    task: call?.task ?? null,
    blocks: clean(q.blocks),
    askedAt: call?.at ?? (open ? str(q.ts) : null),
    ...(open
      ? { revision: questionRevision(q) }
      : {
          decision: {
            by: "person",
            // "user" is what the writer puts when nobody told it who.
            name: by === "user" ? null : by,
            via: str(q.via),
            at: str(q.ts),
            answer: clean(q.answer) ?? "",
          },
        }),
    step:
      call?.dispatchId && call.toolUseId
        ? { session: call.dispatchId, call: call.toolUseId }
        : null,
  };
}

/** Throws when a file cannot be read: that is not "nothing to approve". */
export function approvalsView(dir: string, o: { sealed?: boolean } = {}): ApprovalsView {
  const { questions, torn } = readQuestionLines(dir);
  const asked = questions.filter((q) => isApproval(q.id)).map(ofQuestion);
  const delegated = readEventsOrThrow(dir)
    .filter((e) => e.type === "decision" && e.delegated === true)
    .map(
      (e, i): ApprovalItem => ({
        id: `delegated-${e.seq ?? i}`,
        action: "delegated",
        reason: clean(e.why),
        status: "decided",
        preview: {
          type: "text",
          text: [e.surface, e.component, e.page].map(clean).filter(Boolean).join(" · "),
        },
        agent: null,
        task: null,
        blocks: null,
        askedAt: null,
        decision: {
          by: "delegation",
          name: clean(e.by),
          via: null,
          at: e.ts,
          answer: clean(e.decision) ?? clean(e.text) ?? "",
        },
        step: null,
      }),
    );
  const at = (i: ApprovalItem) => i.decision?.at ?? "";
  return {
    items: [
      ...asked.filter((i) => i.status === "pending"),
      ...[...asked.filter((i) => i.status !== "pending"), ...delegated].sort((a, b) =>
        at(b).localeCompare(at(a)),
      ),
    ],
    torn,
    sealed: o.sealed === true,
  };
}
