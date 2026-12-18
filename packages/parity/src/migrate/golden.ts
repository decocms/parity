import { cpSync, existsSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { emitEvent } from "../events.ts";
import { CONTEXT_FILE } from "../storage/capture-store.ts";
import { writeStateAtomic } from "./state-file.ts";

/** The one place the current prod recording lives, relative to `.parity/`. */
const GOLDEN_DIR = "golden";

export interface GoldenPointer {
  path: string;
  recordedAt: string;
  prodUrl?: string;
  candUrl?: string;
  score?: number;
}

/**
 * Make `from` (a finished `parity run --record` dir) THE golden: move it to `<parityDir>/golden`,
 * drop the previous one, point `state.golden` at it, and leave one `golden-replaced` event (also for
 * the first install, with `from: null`, so the log says when a golden began to exist).
 *
 * Replace, never version: a recording is ~300 MB and a real migration piled up five of them while
 * state named one under an invented key. The owner's call is that a superseded recording is
 * re-recorded if it is ever needed, so only the event survives (its `recordedAt` stamps, plus the
 * score the replacement was made at).
 *
 * The swap is two renames, never a delete followed by a rename: the old golden goes to `golden.old`,
 * the new one takes its place, and only then is `golden.old` removed. A kill or a failure between the
 * two renames puts the old one back (and the next call finishes the recovery if even that was cut
 * short), so a project is never left with no golden or half of one.
 */
export function replaceGolden(
  parityDir: string,
  from: string,
  opts: { score?: number; rename?: typeof renameSync } = {},
): { pointer: GoldenPointer; replaced: string | null } {
  const swap = opts.rename ?? renameSync; // injectable so a test can make the second rename fail
  const src = resolve(from);
  const dest = resolve(parityDir, GOLDEN_DIR);
  const next = `${dest}.next`;
  const old = `${dest}.old`;
  if (src === dest) throw new Error(`${from} is already the golden`);
  const ctxFile = join(src, CONTEXT_FILE);
  if (!existsSync(ctxFile)) throw new Error(`${from} holds no recording (${CONTEXT_FILE} not found)`);
  const ctx = JSON.parse(readFileSync(ctxFile, "utf8")) as Partial<GoldenPointer>;
  if (typeof ctx.recordedAt !== "string") throw new Error(`${ctxFile} has no recordedAt`);

  // A previous call died between its two renames: the old golden is still in `golden.old`.
  if (!existsSync(dest) && existsSync(old)) renameSync(old, dest);
  rmSync(old, { recursive: true, force: true });

  const stateFile = join(parityDir, "migration.json");
  const state: Record<string, unknown> | null = existsSync(stateFile)
    ? JSON.parse(readFileSync(stateFile, "utf8"))
    : null;
  const prev = (state?.golden as GoldenPointer | undefined)?.recordedAt;
  let replaced: string | null = prev ?? null;
  if (!replaced && existsSync(dest)) {
    // A golden dir with no pointer (made by hand): its own context still names it.
    try {
      replaced = JSON.parse(readFileSync(join(dest, CONTEXT_FILE), "utf8")).recordedAt ?? "unknown";
    } catch {
      replaced = "unknown";
    }
  }

  rmSync(next, { recursive: true, force: true });
  try {
    renameSync(src, next);
  } catch {
    // A different filesystem: rename cannot cross it.
    cpSync(src, next, { recursive: true });
    rmSync(src, { recursive: true, force: true });
  }
  const hadDest = existsSync(dest);
  try {
    if (hadDest) swap(dest, old);
    swap(next, dest);
  } catch (err) {
    // Undo: the old golden back in place, the new recording back where it came from.
    if (!existsSync(dest) && existsSync(old)) renameSync(old, dest);
    if (existsSync(next) && !existsSync(src)) renameSync(next, src);
    throw err;
  }
  rmSync(old, { recursive: true, force: true });

  const pointer: GoldenPointer = {
    path: GOLDEN_DIR,
    recordedAt: ctx.recordedAt,
    ...(ctx.prodUrl ? { prodUrl: ctx.prodUrl } : {}),
    ...(ctx.candUrl ? { candUrl: ctx.candUrl } : {}),
    ...(opts.score !== undefined ? { score: opts.score } : {}),
  };
  if (state) {
    state.golden = pointer;
    writeStateAtomic(parityDir, state);
    emitEvent(parityDir, "state-set", { key: "golden" });
  }
  emitEvent(parityDir, "golden-replaced", { from: replaced, to: ctx.recordedAt, score: opts.score ?? null });
  return { pointer, replaced };
}
