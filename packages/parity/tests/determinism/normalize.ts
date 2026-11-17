import type { ReplayResult } from "../../src/replay/replay.ts";

/**
 * What legitimately differs between two replays of the same recording, and nothing else. It is a
 * named list on purpose: anything not on it is asserted equal, and ORDER is part of what is
 * asserted, so this file must never sort.
 */
export const VARYING_KEYS = ["durationMs", "syncMs", "generatedAt"] as const;

/** Rewrites the absolute directories a replay wrote into, so two replays compare equal. */
export function normalizeReplay(r: ReplayResult, dirs: Record<string, string>): unknown {
  const swap = (s: string): string => {
    let out = s;
    for (const [label, dir] of Object.entries(dirs)) out = out.split(dir).join(`<${label}>`);
    return out;
  };
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") return swap(v);
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") {
      return Object.fromEntries(
        Object.entries(v)
          .filter(([k]) => !(VARYING_KEYS as readonly string[]).includes(k))
          .map(([k, x]) => [k, walk(x)]),
      );
    }
    return v;
  };
  const { checks, issues, verdict, unrecordedFetches, incomplete, pagePairs, outcome } = r;
  return walk({ checks, issues, verdict, unrecordedFetches, incomplete, pagePairs, outcome });
}
