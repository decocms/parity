import type { Limits } from "./token-pool.mjs";

export interface AccountWindow {
  days: number[];
  from: string;
  to: string;
  tz: string;
}
export interface AccountMeta {
  type: string;
  parked: boolean;
  window?: AccountWindow;
  roles: string[];
  models: string[];
  source?: "login" | "token" | "apiKey" | "import";
  addedAt?: string;
  /** Only an imported (short-lived) credential has one. */
  expiresAt?: string;
  /** Share (1-99) of the 5h / weekly allowance this account may spend; absent = 100. */
  cap5h?: number;
  capWeek?: number;
  /** What its owner pays for it a month, in R$: for the screen's estimate only, it decides nothing. */
  brlMonth?: number;
}
export interface Allowance {
  fiveHour: number;
  week: number;
}
export interface PoolMeta {
  version: 1;
  marginPct: number;
  allowances: Record<string, Allowance | null>;
  accounts: Record<string, AccountMeta>;
}
export interface Estimate {
  estimated: true;
  used5h: number;
  usedWeek: number;
  allowance: Allowance | null;
  pct5h: number | null;
  pctWeek: number | null;
  etaMs: number | null;
  basis: "no-allowance" | "limited" | "over-allowance" | "no-recent-use" | "recent-rate";
}
export type UsageRows = Record<string, Array<{ ts: number; tokens: number }>>;
export type Selection =
  | { to: string; switched: boolean }
  | { wait: number; earliestAt: string; reasons: Record<string, string | null> }
  | { none: true; reasons: Record<string, string | null> };

export const PLANS: string[];
export const TIERS: string[];
export const ORCHESTRATOR: string;
export const SOURCES: string[];
export const CAP_RECHECK_MS: number;
export function hasCaps(meta: PoolMeta | null): boolean;
export function credentialEnv(token: string): Record<string, string | undefined>;
export const DEFAULT_ALLOWANCES: Record<string, Allowance | null>;
export const LABEL_RE: RegExp;
export function metaFile(dir: string): string;
export function hasMeta(dir: string | null | undefined): boolean;
export function normalizeWindow(w: unknown): AccountWindow | null;
export function normalizeMeta(raw: unknown): PoolMeta;
export function readMeta(dir: string): PoolMeta;
export function writeMeta(dir: string, meta: PoolMeta): void;
export function allowanceFor(meta: PoolMeta | null, type: string): Allowance | null;
export function inWindow(window: AccountWindow | undefined | null, now: number): boolean;
export function nextOpen(window: AccountWindow | undefined | null, from: number): number | null;
export function tierOf(model: unknown): string | null;
export function allowedFor(account: AccountMeta, request?: { role?: string; model?: string }): "role" | "model" | null;
export function usageByAccount(lines: unknown[], now: number): { by: UsageRows; unattributed: number };
export function estimate(o: { type: string; meta: PoolMeta | null; rows?: Array<{ ts: number; tokens: number }>; limitedUntil?: number; now: number }): Estimate;
export function whyNot(o: { label: string; meta: PoolMeta | null; limits: Limits; now: number; request?: { role?: string; model?: string }; rows?: Array<{ ts: number; tokens: number }>; live?: LiveShare | null }): string | null;
/** What Anthropic said at the last check: the share (0-1) of each window the whole account has used. */
export interface LiveShare {
  h5: { pct: number; resetAt: string | null } | null;
  d7: { pct: number; resetAt: string | null } | null;
}
export function backAt(o: { label: string; reason: string | null; meta: PoolMeta | null; limits: Limits; now: number; live?: LiveShare | null }): number;
export function selectAccount(o: {
  labels: string[];
  limits: Limits;
  current: string | null | undefined;
  now: number;
  meta?: PoolMeta | null;
  request?: { role?: string; model?: string };
  usageRows?: UsageRows;
  switches?: string[];
  keepCurrent?: boolean;
}): Selection;
export function validLabel(label: unknown): boolean;
export function validToken(t: unknown): boolean;
export function writeToken(dir: string, label: string, token: string): void;
export function tokenFileExists(dir: string, label: string): boolean;
export function activeLabel(dir: string): string | null;
export function removeToken(dir: string, label: string, next?: string): void;
export const FIVE_HOURS_MS: number;
export const WEEK_MS: number;
