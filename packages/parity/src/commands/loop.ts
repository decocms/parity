import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { MigrationEvent } from "../events.ts";
import { parseEvents, selectEvents } from "../timeline/compute.ts";

/**
 * `parity loop state` — what the autonomy Stop hook recorded in loop.json, read from the
 * SAME file the hook writes: the one next to the nearest `.parity/migration.json` walking
 * up from `--dir` (the hook resolves it the same way from its cwd). The orchestrator used to
 * read `<target.dir>/.parity/loop.json`, which is a different file whenever the migration
 * lives in a parent directory, so a drain it could not see never stopped a dispatch.
 *
 * Exit 0 not draining, 1 draining (do not dispatch), 2 no migration found or loop.json
 * unreadable (never "not draining": unreadable must not render as permission to dispatch).
 */
export interface LoopStateOptions {
  dir?: string;
  json?: boolean;
}

export function loopStateCommand(opts: LoopStateOptions = {}): number {
  let dir = resolve(opts.dir ?? ".");
  let parityDir: string | null = null;
  while (dir && dir !== dirname(dir)) {
    if (existsSync(join(dir, ".parity", "migration.json"))) {
      parityDir = join(dir, ".parity");
      break;
    }
    dir = dirname(dir);
  }
  const out = (o: Record<string, unknown>, code: number) => {
    console.log(opts.json ? JSON.stringify(o) : Object.entries(o).map(([k, v]) => `${k}: ${v}`).join("\n"));
    return code;
  };
  if (!parityDir) return out({ drainForRestart: null, error: "no .parity/migration.json above --dir" }, 2);
  const file = join(parityDir, "loop.json");
  if (!existsSync(file)) return out({ drainForRestart: false, file }, 0); // no Stop has run yet
  try {
    const l = JSON.parse(readFileSync(file, "utf8"));
    const draining = l.drainForRestart === true;
    return out({ drainForRestart: draining, drainTurns: l.drainTurns ?? 0, drainAt: l.drainAt ?? null, file }, draining ? 1 : 0);
  } catch (e) {
    return out({ drainForRestart: null, error: `loop.json unreadable: ${(e as Error).message}`, file }, 2);
  }
}

/** Rounds in a row with no new finding (and no score gain) before the loop is called stagnant. */
export const STAGNANT_ROUNDS = 2;

export interface StagnationRound {
  round: number;
  /** Findings the board had never seen, or had closed: `created + regressions` of the round's filings. */
  new: number;
  score: number | null;
  /** The scores by group, when the event carried them (`{"groups":{"visual":85,…}}`). */
  groups?: Record<string, number>;
}
export interface Stagnation {
  verdict: "moving" | "stagnant" | "inconclusive";
  reason: string;
  rounds: StagnationRound[];
}

/**
 * The stagnation gate: did the last rounds find anything new? Pure.
 *
 * `noProgress` in hooks/lib/loop.mjs is not this: it counts Stops with no progress EVENT, and a
 * round that commits a fix, re-measures and files the same cards again is full of those. This
 * asks the round-level question the triage → fix → parity loop otherwise only answers by its
 * count. "New" is a `findings-filed` card the board had no fingerprint for (or had closed), so it
 * spans every earlier round and every source. No new finding alone is a converging loop, not a
 * stuck one, so the score must also have stopped rising. A round with no filing recorded, or no
 * score, is `inconclusive`: nothing measured is never a verdict either way.
 */
export function stagnation(events: MigrationEvent[]): Stagnation {
  const filed = new Map<number, number>();
  for (const e of events) {
    const r = e.round;
    if (e.type !== "findings-filed" || typeof r !== "number" || !Number.isInteger(r)) continue;
    filed.set(r, (filed.get(r) ?? 0) + (Number(e.created) || 0) + (Number(e.regressions) || 0));
  }
  const lastScore = (r: number) =>
    selectEvents(events, { round: r })
      .filter((x) => x.type === "score")
      .at(-1);
  const groupsOf = (r: number): Pick<StagnationRound, "groups"> => {
    const g = lastScore(r)?.groups;
    return g && typeof g === "object" ? { groups: g as Record<string, number> } : {};
  };
  // `parity event score` is not stamped with a round: a round's score is the last one in its window.
  const scoreOf = (r: number) => {
    const e = lastScore(r);
    const v = typeof e?.score === "string" ? Number.parseFloat(e.score) : e?.score;
    return typeof v === "number" && Number.isFinite(v) ? v : null;
  };
  const last = Math.max(-1, ...filed.keys());
  const rounds: StagnationRound[] = [];
  for (let r = last - STAGNANT_ROUNDS + 1; r <= last; r++) {
    const found = filed.get(r);
    if (found !== undefined) rounds.push({ round: r, new: found, score: scoreOf(r), ...groupsOf(r) });
  }
  if (rounds.length < STAGNANT_ROUNDS)
    return {
      verdict: "inconclusive",
      reason: `findings-filed recorded for ${rounds.length} of the last ${STAGNANT_ROUNDS} rounds`,
      rounds,
    };
  const fresh = rounds.filter((r) => r.new > 0);
  if (fresh.length)
    return {
      verdict: "moving",
      reason: `new findings in round ${fresh.map((r) => r.round).join(", ")}`,
      rounds,
    };
  const a = rounds[0]?.score ?? null;
  const b = rounds.at(-1)?.score ?? null;
  if (a === null || b === null)
    return {
      verdict: "inconclusive",
      reason: "no new findings, but a round has no score to compare",
      rounds,
    };
  // Progress in any group is progress: the average is rounded, and one group can fall while another rises.
  const [was, is] = [rounds[0]?.groups, rounds.at(-1)?.groups];
  const rose = Object.keys(is ?? {}).filter((g) => (is?.[g] ?? 0) > (was?.[g] ?? Number.POSITIVE_INFINITY));
  if (rose.length && b <= a)
    return {
      verdict: "moving",
      reason: `no new findings, ${rose.map((g) => `${g} rose ${was?.[g]} → ${is?.[g]}`).join(", ")}`,
      rounds,
    };
  return b > a
    ? { verdict: "moving", reason: `no new findings, score rose ${a} → ${b}`, rounds }
    : {
        verdict: "stagnant",
        reason: `${STAGNANT_ROUNDS} rounds without a new finding and the score did not rise (${a} → ${b})`,
        rounds,
      };
}

/** `parity loop stagnation` — exit 0 moving, 1 stagnant, 2 cannot judge. */
export function loopStagnationCommand(opts: { dir: string; json?: boolean }): number {
  const file = join(resolve(opts.dir), "events.jsonl");
  const { events } = existsSync(file) ? parseEvents(readFileSync(file, "utf8")) : { events: [] };
  const s = stagnation(events);
  if (opts.json) console.log(JSON.stringify(s));
  else {
    console.log(`${s.verdict}: ${s.reason}`);
    for (const r of s.rounds)
      console.log(`  round ${r.round}: ${r.new} new, score ${r.score ?? "n/a"}`);
  }
  return s.verdict === "stagnant" ? 1 : s.verdict === "moving" ? 0 : 2;
}
