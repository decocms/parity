import { dirname, join, resolve } from "node:path";
import { listRuns } from "../storage/fs.ts";

/**
 * Which parity output dir standalone QA reads runs from. `run`/`e2e`/`sweep` write to
 * `./parity-output` by default, while `qa run` (and the readiness docs) put them in
 * `<dir>/parity-output`, so a run started by hand from the repo root lands next to `.parity/` and
 * is invisible to a reader that only looks inside it. Rather than guess one place, look at both and
 * take the one holding the newest run; say so when the other has runs too, so the owner can see
 * that two sets exist and pick with `--output`.
 */
export interface OutputChoice {
  output: string;
  /** The other candidate, when it also holds runs and was not chosen. */
  alsoFound?: string;
}

const newest = (output: string): string | null => {
  const ts = listRuns(output).map((r) => r.timestamp);
  return ts.length ? ts.reduce((a, b) => (Date.parse(a) >= Date.parse(b) ? a : b)) : null;
};

export function pickOutput(dir: string): OutputChoice {
  const inside = join(dir, "parity-output");
  const beside = join(dirname(resolve(dir)), "parity-output");
  const tIn = newest(inside);
  const tBeside = newest(beside);
  if (tIn === null && tBeside === null) return { output: inside };
  if (tBeside === null) return { output: inside };
  if (tIn === null) return { output: beside };
  const winner = (Date.parse(tBeside) || 0) > (Date.parse(tIn) || 0) ? beside : inside;
  return { output: winner, alsoFound: winner === beside ? inside : beside };
}
