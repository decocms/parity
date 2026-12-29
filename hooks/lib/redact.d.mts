export function redact(text: unknown): string;
export function brief(text: unknown, max: number): string;
/** `value` with every secret replaced, at any depth. JSON values only. */
export function redactValue(value: unknown, name?: string, secret?: boolean): unknown;
