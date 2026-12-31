export const GATES: Set<string>;
/** `{}` when the text has no readable PARITY_RESULT line. */
export function result(text: unknown): { ok?: boolean; signal?: string; probeGap?: string };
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
