export const GATES: Set<string>;
/** `{}` when the text has no readable PARITY_RESULT line. */
export const SKIP_WHY: Set<string>;
export interface ToolSkipped {
  tool: string;
  /** Absent = the agent gave none of the known words: "not said". */
  why?:
    | "not-needed"
    | "did-not-know-how"
    | "too-slow"
    | "failed"
    | "output-unusable"
    | "wrong-tool";
  instead?: string;
  text?: string;
}
export function result(text: unknown): {
  ok?: boolean;
  signal?: string;
  probeGap?: string;
  toolsSkipped?: ToolSkipped[];
};
export function verdictOf(
  text: unknown,
):
  | {
      verdict: "approve" | "changes" | "inconclusive";
      reasons: string[];
      detail?: string;
      keys?: string[];
    }
  | undefined;
/** Whether a `review-verdict` (old ones too) says the gate could not judge: neither an approval nor a refusal. */
export function judgedNothing(e: { [k: string]: unknown }): boolean;
