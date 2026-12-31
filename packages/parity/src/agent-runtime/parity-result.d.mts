export const GATES: Set<string>;
/** `{}` when the text has no readable PARITY_RESULT line. */
export function result(text: unknown): { ok?: boolean; signal?: string; probeGap?: string };
export function verdictOf(
  text: unknown,
): { approved: boolean; reasons: string[]; detail?: string; keys?: string[] } | undefined;
