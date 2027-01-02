import { cpSync, existsSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { emitEvent } from "../events.ts";
import { CONTEXT_FILE } from "../storage/capture-store.ts";
import type { PageCapture } from "../types/schema.ts";
import { writeStateAtomic } from "./state-file.ts";

/** The one place the current prod recording lives, relative to `.parity/`. */
const GOLDEN_DIR = "golden";

export interface GoldenPointer {
  path: string;
  recordedAt: string;
  prodUrl?: string;
  candUrl?: string;
  score?: number;
  /** Pages it holds production of; absent on a pointer from before it was written, or a recording that cannot say. */
  pages?: string[];
  /**
   * What the hub read, on one `page`, of an A/B test before it recorded: `parity ab-detect`'s verdict, or `pinned` by
   * `.parityrc.json`. `cookie`: the name of the one that pinned a variant; a test without it = the recording varies.
   */
  ab?: { verdict: "ab-detected" | "possible" | "none" | "inconclusive" | "pinned"; page: string; cookie?: string };
  /**
   * When this recording took the place of another one; absent on the first. A page's reading taken before it was
   * measured against the old recording (`beforeRecording` in `page-score.ts`), and says so until it is measured again.
   */
  replacedAt?: string;
}

type RecordedPage = Pick<PageCapture, "url" | "viewport" | "status" | "pass" | "pairKey" | "htmlSnapshotFailed">;

/** The pages `--golden` can answer for: production loaded, at every viewport. Null = recorded before passes were. */
export function goldenPages(ctx: { prodPages?: RecordedPage[]; viewports?: string[] }): string[] | null {
  const visual = (ctx.prodPages ?? []).filter((p) => p.pass === "visual");
  if (!visual.length) return null;
  const keyOf = (p: RecordedPage) => p.pairKey ?? new URL(p.url).pathname;
  const good = visual.filter((p) => p.status > 0 && p.status < 400 && !p.htmlSnapshotFailed);
  return [...new Set(good.map(keyOf))].filter((k) =>
    (ctx.viewports ?? []).every((v) => good.some((p) => keyOf(p) === k && p.viewport === v)),
  );
}

/** `state.golden.replacedAt` in epoch ms: when the recording in use replaced another one. Null = it is the first. */
export function goldenReplacedAtMs(
  state: { golden?: { replacedAt?: unknown } } | null | undefined,
): number | null {
  const at =
    typeof state?.golden?.replacedAt === "string"
      ? Date.parse(state.golden.replacedAt)
      : Number.NaN;
  return Number.isFinite(at) ? at : null;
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
/**
 * A replace killed between its two renames left `golden.old` and `golden.next` and no `golden`: every reader then
 * sees no recording, measures live production, and the golden step records it again. Finish it when the new one is
 * whole, else put the old one back. Called by the run's lease holder when it starts; the next `replaceGolden` would
 * recover too, but only once something calls it.
 */
export function recoverGolden(parityDir: string): "finished" | "restored" | null {
  const dest = resolve(parityDir, GOLDEN_DIR);
  if (existsSync(dest)) return null;
  try {
    // A source that holds nothing is what makes `replaceGolden` finish from `golden.next`.
    if (recordedContext(`${dest}.next`)) {
      replaceGolden(parityDir, `${dest}.gone`);
      return "finished";
    }
    if (recordedContext(`${dest}.old`)) {
      renameSync(`${dest}.old`, dest);
      return "restored";
    }
  } catch {}
  return null;
}

export function replaceGolden(
  parityDir: string,
  from: string,
  opts: { score?: number; ab?: GoldenPointer["ab"]; rename?: typeof renameSync } = {},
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

  const pages = goldenPages(ctx as Parameters<typeof goldenPages>[0]);
  const pointer: GoldenPointer = {
    path: GOLDEN_DIR,
    recordedAt: ctx.recordedAt as string,
    ...(ctx.prodUrl ? { prodUrl: ctx.prodUrl } : {}),
    // Production recorded against itself has no candidate, and `candidateOf` would read this one as it.
    ...(ctx.candUrl && ctx.candUrl !== ctx.prodUrl ? { candUrl: ctx.candUrl } : {}),
    ...(opts.score !== undefined ? { score: opts.score } : {}),
    ...(pages ? { pages } : {}),
    ...(opts.ab ? { ab: opts.ab } : {}),
    ...(replaced !== null ? { replacedAt: new Date().toISOString() } : {}),
  };
  if (state) {
    state.golden = pointer;
    writeStateAtomic(parityDir, state);
    emitEvent(parityDir, "state-set", { key: "golden" });
  }
  emitEvent(parityDir, "golden-replaced", { from: replaced, to: ctx.recordedAt, score: opts.score ?? null });
  return { pointer, replaced };
}
