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
): { approved: boolean; reasons: string[]; detail?: string; keys?: string[] } | undefined;
