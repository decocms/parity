/**
 * An action that needs the owner: asked through the parked questions the hub, the chat and the CLI
 * already answer, and read back by the next dispatch that tries the same action.
 *
 * No answer is never a yes. A yes covers ONE run of the exact call it was asked for, on that branch
 * and in that directory: it is spent by the `approval-resolved` event, written before the call is
 * allowed. A no stands.
 *
 * WHO answered is told only with `approvals` (`approval-seal.ts`): the hub's, when it runs the dispatch
 * with sign-in on. Then a yes is a seal the hub made for a signed-in person, checked and spent in the
 * hub's memory, and the line and the `approval-resolved` event are only the record of it.
 *
 * Without it nobody can tell. `questions.jsonl` and `events.jsonl` are plain files of the OS user the
 * agent runs as, and the hub without sign-in takes an answer from anybody it lets in. The policy refuses
 * the commands that say they answer; a script that does it is not seen, and its "approve" (or a removed
 * `approval-resolved` line) is taken as the owner's.
 */
import { createHash } from "node:crypto";
import { redact, redactValue } from "../agent-runtime/redact.mjs";
import { emitEvent } from "../events.ts";
import { approvalPrefix, isYes, parkQuestion, readQuestions } from "../questions.ts";
import { type ApprovalVerifier, approvalContent } from "./approval-seal.ts";
import { readEvents } from "./data.ts";
import type { Verdict } from "./dispatch-policy.ts";

/** What fits in a question with room for the text around it. */
const SHOWN = 1500;

export interface ApprovalRequest {
  verdict: Verdict;
  tool: string;
  /** For `Bash`: where it runs, relative to the worktree ("" = its root). */
  cwd?: string;
  input: Record<string, unknown>;
  agent: string;
  /** The task's branch, or its worktree. */
  task: string;
  phase?: string;
  /** What stands still until the answer: a card, a page. */
  blocks: string;
  /** The step that asks, so that the screen can open it. */
  dispatchId?: string;
  toolUseId?: string;
}

export type ApprovalAnswer =
  | { state: "approved"; id: string; by: string }
  | { state: "denied"; id: string; by: string; answer: string }
  | { state: "parked"; id: string }
  | { state: "refused"; reason: string };

export function askOwner(
  dir: string,
  r: ApprovalRequest,
  approvals?: ApprovalVerifier,
): ApprovalAnswer {
  // Before anything is parked: a question whose yes could never be taken here would only be noise.
  if (approvals?.closed) return { state: "refused", reason: approvals.closed };
  const bash = r.tool === "Bash";
  if (bash && r.cwd === undefined)
    return { state: "refused", reason: "the directory it runs in is not known" };
  const cwd = bash ? r.cwd : undefined;
  // In Bash, `description` and `timeout` are the model's own words about a command: they change on a
  // retry, and so does a default that is spelled out. In any other tool they are arguments.
  const input = bash
    ? Object.fromEntries(
        Object.entries(r.input).filter(
          ([k, v]) => k !== "description" && k !== "timeout" && v !== false,
        ),
      )
    : r.input;
  const hash = createHash("sha256")
    .update(JSON.stringify([r.task, r.tool, input, ...(cwd ? [cwd] : [])]))
    .digest("hex");
  const prefix = approvalPrefix(hash);
  const asked = readQuestions(dir).filter((q) => q.id.startsWith(prefix));
  const last = asked.at(-1);
  if (last?.status === "open") return { state: "parked", id: last.id };
  if (last) {
    const by = String(last.by ?? "unknown");
    const answer = String(last.answer ?? "").trim();
    // A no is taken from anybody: forging one only stops the agent that forged it.
    if (!isYes(answer)) return { state: "denied", id: last.id, by, answer };
    if (approvals) {
      const content = approvalContent({
        task: r.task,
        tool: r.tool,
        cwd,
        input: redactValue(input),
      });
      const sealed = approvals.redeem(last.seal, { dir, id: last.id, content });
      if (sealed.ok) {
        // The record, not the authority: removing it spends nothing back.
        emitEvent(dir, "approval-resolved", {
          id: last.id,
          kind: r.verdict.action,
          decision: "approve",
          agent: r.agent,
          dispatchId: r.dispatchId,
          sealed: true,
        });
        return { state: "approved", id: last.id, by: sealed.by };
      }
      // Not a person's yes, or one already used: said in the log, and asked again below.
      emitEvent(dir, "approval-refused", {
        id: last.id,
        why: sealed.why,
        agent: r.agent,
        dispatchId: r.dispatchId,
      });
    } else {
      const spent = readEvents(dir).some((e) => e.type === "approval-resolved" && e.id === last.id);
      if (!spent)
        return emitEvent(dir, "approval-resolved", {
          id: last.id,
          kind: r.verdict.action,
          decision: "approve",
          agent: r.agent,
          dispatchId: r.dispatchId,
        })
          ? { state: "approved", id: last.id, by }
          : { state: "refused", reason: "the approval could not be recorded as used" };
    }
  }
  const { command, ...rest } = input;
  const shown = redact(
    bash
      ? `${command ?? ""}${Object.keys(rest).length ? `\n${JSON.stringify(rest)}` : ""}`
      : JSON.stringify(input),
  );
  // The owner must see all of what a yes would run.
  if (shown.length > SHOWN)
    return {
      state: "refused",
      reason: `the call is ${shown.length} characters, too long to show to the owner whole. Split it.`,
    };
  const q = parkQuestion(dir, {
    code: "approval",
    id: `${prefix}${asked.length + 1}`,
    kind: "hard-stop",
    phase: r.phase ?? "dispatch",
    question: `${r.agent} wants to run a ${r.verdict.action} on ${r.task}: ${r.verdict.reason.slice(0, 250)}\n\n${r.tool}${cwd ? ` in ${JSON.stringify(cwd)}` : ""}: ${shown}\n\n"approve" covers one run of exactly this.`,
    options: ["approve", "deny"],
    applied: "blocked",
    blocks: r.blocks,
    approval: {
      action: r.verdict.action,
      reason: redact(r.verdict.reason),
      tool: r.tool,
      cwd,
      input: redactValue(input) as Record<string, unknown>,
      agent: r.agent,
      task: r.task,
      at: new Date().toISOString(),
      dispatchId: r.dispatchId,
      toolUseId: r.toolUseId,
    },
  });
  return q.ok ? { state: "parked", id: q.value.id } : { state: "refused", reason: q.error };
}
