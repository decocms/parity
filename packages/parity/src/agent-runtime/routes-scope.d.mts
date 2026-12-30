export function normalize(input: string): string;
export function inScope(pathOrUrl: string, scope: { allow: string[]; deny?: string[] }): boolean;
type Scope =
  | { state: "none" }
  | { state: "invalid"; file: string; reason: string }
  | { state: "valid"; file: string; scope: { allow: string[]; deny: string[] } };
export function readScope(stateFile: string): Scope;
export function routesReason(toolName: string, input: unknown, r: Scope): string | null;
