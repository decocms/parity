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

/** The recording's context.json when `dir` holds a usable one, else null. */
function recordedContext(dir: string): Partial<GoldenPointer> | null {
  try {
    const c = JSON.parse(readFileSync(join(dir, CONTEXT_FILE), "utf8")) as Partial<GoldenPointer>;
    return typeof c.recordedAt === "string" ? c : null;
  } catch {
    return null;
  }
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
 * The swap is two renames, never a delete followed by a rename: the new recording is staged in
 * `golden.next`, the old golden goes to `golden.old`, the new one takes its place, and only then is
 * `golden.old` removed. A failure between the renames puts the old one back. A KILL there leaves
 * `golden.old` and `golden.next` and no `golden`, and the new recording lives only in `golden.next`
 * (the original directory was moved into it), so the next call recovers BEFORE it looks at the
 * source: with no usable source and a usable `golden.next` it finishes the interrupted replace; with a
 * usable source it drops the stale `golden.next` (an older, abandoned attempt) and restores `golden.old`.
 * A source that is `golden.next` or `golden.old` is refused: it is the call's own staging area.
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
  if (src === next || src === old)
    throw new Error(`${from} is the staging area of a golden replace, not a recording to adopt`);

  // Recover before validating the source: an interrupted call may have moved it into `next`.
  const srcCtx = recordedContext(src);
  const finishing = !srcCtx && recordedContext(next) !== null; // the source is gone, `next` is it
  if (!srcCtx && !finishing) throw new Error(`${from} holds no recording (${CONTEXT_FILE} not found)`);
  const source = finishing ? next : src;
  const ctx = (finishing ? recordedContext(next) : srcCtx) as Partial<GoldenPointer>;
  if (!finishing) {
    // A stale staging dir from an abandoned attempt; the caller handed us a fresh source.
    if (!existsSync(dest) && existsSync(old)) renameSync(old, dest);
  }
  if (existsSync(dest)) rmSync(old, { recursive: true, force: true }); // a leftover of a finished swap

  const stateFile = join(parityDir, "migration.json");
  const state: Record<string, unknown> | null = existsSync(stateFile)
    ? JSON.parse(readFileSync(stateFile, "utf8"))
    : null;
  const prevDir = existsSync(dest) ? dest : existsSync(old) ? old : null;
  const pointed = (state?.golden as GoldenPointer | undefined)?.recordedAt;
  const replaced: string | null =
    pointed ?? (prevDir ? (recordedContext(prevDir)?.recordedAt ?? "unknown") : null);

  if (source === src) {
    rmSync(next, { recursive: true, force: true });
    try {
      renameSync(src, next);
    } catch {
      // A different filesystem: rename cannot cross it. Copy beside `next` and rename into place, so
      // `next` is only ever a COMPLETE recording, then drop the original.
      const part = `${next}.part`;
      rmSync(part, { recursive: true, force: true });
      cpSync(src, part, { recursive: true });
      renameSync(part, next);
      rmSync(src, { recursive: true, force: true });
    }
  }
  const hadDest = existsSync(dest);
  try {
    if (hadDest) swap(dest, old);
    swap(next, dest);
  } catch (err) {
    // Undo, never throwing over the real error: the old golden back in place, the new recording back
    // where it came from. If it cannot go back (another filesystem), `next` is its only copy: keep it.
    try {
      if (!existsSync(dest) && existsSync(old)) renameSync(old, dest);
    } catch {
      /* the original error is the one to report */
    }
    let kept = false;
    if (existsSync(next)) {
      if (source === src && !existsSync(src)) {
        try {
          renameSync(next, src);
        } catch {
          kept = true;
        }
      } else kept = true;
    }
    if (!kept) throw err;
    throw new Error(`${(err as Error).message} (the new recording is kept at ${next})`, { cause: err });
  }
  rmSync(old, { recursive: true, force: true });

  const pointer: GoldenPointer = {
    path: GOLDEN_DIR,
    recordedAt: ctx.recordedAt as string,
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
