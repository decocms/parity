import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * The default output of the measuring commands (`probe`, `gate`, `heatmap`), sized for an agent's context.
 *
 * Agents cut these outputs by hand when they were long: `head -c` (which cuts JSON in the middle and
 * drops the verdict, which came last), `tail -8` (which drops everything but the verdict), or a file
 * parsed with jq/python. So the short form leads with what they were cutting for, and the full
 * result always goes to a file whose path is printed: nobody measures a page twice to read the rest.
 */

/**
 * The first word of an answer, the same in every command (#1225). `could not judge` is never a pass: nothing was
 * compared, or what was read allows no comparison. `error` is the tool or the page that failed: measuring again
 * without fixing that says nothing.
 */
export type Answer = "same" | "different" | "could not judge" | "error";

/** Several reads as one. A difference that was seen stands, whatever else could not be read; no read is never `same`. */
export function answerOf(reads: readonly Answer[]): Answer {
  for (const a of ["different", "error", "could not judge"] as const)
    if (reads.includes(a)) return a;
  return reads.length ? "same" : "could not judge";
}

/** The first line: answer, command, exit code (a pipe hides the real one), then why. One line, whatever an error held. */
export const headline = (answer: string, what: string, exit: number, why: string): string =>
  `${answer}: ${what} · exit ${exit}${why ? ` · ${why.replace(/\s+/g, " ").trim()}` : ""}`;

/** Hard ceiling on a short output, in characters. A normal two-viewport read is well under it. */
export const SHORT_MAX = 3000;
/** Longest single line: one console message or URL must not eat the budget of every other line. */
export const LINE_MAX = 200;

export const clip = (s: string, n = LINE_MAX): string =>
  s.length > n ? `${s.slice(0, n - 1)}…` : s;

/**
 * Where the full result was written, or why it was not. Under the OS temp dir, not the migration's
 * `.parity`: a probe has no state dir, and a file per call there would be state nobody owns.
 */
export function writeFull(cmd: string, data: unknown): { path: string } | { error: string } {
  try {
    const dir = join(tmpdir(), "parity-out");
    mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "");
    const path = join(dir, `${cmd}-${stamp}-${randomBytes(3).toString("hex")}.json`);
    writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`);
    prune(dir);
    return { path };
  } catch (err) {
    return { error: (err as Error).message };
  }
}

/** Nobody owns these files, so each write drops the ones older than a day. Never a reason to lose the one just written. */
function prune(dir: string): void {
  const old = Date.now() - 24 * 60 * 60_000;
  for (const f of readdirSync(dir))
    try {
      if (statSync(join(dir, f)).mtimeMs < old) rmSync(join(dir, f));
    } catch {
      // Another call removed it first.
    }
}

/** The closing line: where the rest is, so a cut is never silent. */
export function fullLine(w: { path: string } | { error: string }, flag: string): string {
  return "path" in w
    ? `full result: ${w.path} (or ${flag})`
    : `full result NOT written (${clip(w.error, 120)}): rerun with ${flag}`;
}

/**
 * Join `lines` under `max` characters, `tail` always kept. Lines are dropped from the end (the
 * headline and the inconclusive reads come first, so they are the last to go), and the drop is
 * said with its count: an output that shrinks quietly reads as "that was everything".
 */
export function bound(
  lines: string[],
  tail: string[],
  max = SHORT_MAX,
  lineMax = LINE_MAX,
): string {
  const clipped = lines.map((l) => clip(l, lineMax));
  const size = (xs: string[]) => xs.reduce((n, x) => n + x.length + 1, 0);
  const tailSize = size(tail);
  if (size(clipped) + tailSize <= max) return [...clipped, ...tail].join("\n");
  const note = (n: number) => `… ${n} more line(s) left out: they are in the full result below`;
  let keep = clipped.length;
  while (
    keep > 0 &&
    size(clipped.slice(0, keep)) + size([note(clipped.length - keep)]) + tailSize > max
  )
    keep--;
  return [...clipped.slice(0, keep), note(clipped.length - keep), ...tail].join("\n");
}
