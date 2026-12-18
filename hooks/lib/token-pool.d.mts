export interface Limits {
  limited: Record<string, string>;
  switches: string[];
  trips: Record<string, { n: number; at: string }>;
}
export const DEFAULT_WINDOW_MS: number;
export function poolDir(env?: Record<string, string | undefined>): string | null;
export function listLabels(dir: string): string[];
export function tokenOf(dir: string, label: string): string;
export function readLimits(dir: string): Limits;
export function markLimited(dir: string, label: string, untilMs: number): void;
export function tripAccount(dir: string, label: string, now: number): number;
export function repoint(dir: string, label: string): void;
export function parseResetMs(text: string, now: number): number | null;
export function clearLimit(dir: string, label: string): void;
