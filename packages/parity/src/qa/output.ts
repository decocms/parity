import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { RawRun } from "../hub/readiness-parts.ts";
import { listRuns } from "../storage/fs.ts";

/**
 * Which parity output dir standalone QA reads runs from. `run`/`e2e`/`sweep` write to
 * `./parity-output` (relative to where they were started) by default, while the readiness docs put
 * them in `<dir>/parity-output`, so a run started by hand from the repo that holds `.parity/` lands
 * in `<dir>/../parity-output`, next to `.parity/`, and is invisible to a reader that only looks
 * inside it. Rather than guess one place, look at both and take the one holding the newest run OF
 * THIS SITE (`belongs`): a newer run of another store in the shared dir must not decide where this
 * QA's evidence is read from. Say so when the other also holds this site's runs, so the owner can
 * see that two sets exist and pick with `--output`.
 */
export interface OutputChoice {
  output: string;
  /** The other candidate, when it also holds this site's runs and was not chosen. */
  alsoFound?: string;
}

const readRaw = (p: string): RawRun | null => {
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return null;
  }
};

/** The newest timestamp among the runs in `output` that belong to the site, or null. */
function newest(output: string, belongs: (r: RawRun) => boolean): number | null {
  let best: number | null = null;
  for (const run of listRuns(output)) {
    const r = readRaw(run.reportPath);
    if (!r || !belongs(r)) continue;
    const t = Date.parse(run.timestamp) || 0;
    if (best === null || t > best) best = t;
  }
  return best;
}

export function pickOutput(dir: string, belongs: (r: RawRun) => boolean): OutputChoice {
  const inside = join(dir, "parity-output");
  const beside = join(dirname(resolve(dir)), "parity-output");
  const tIn = newest(inside, belongs);
  const tBeside = newest(beside, belongs);
  if (tBeside === null) return { output: inside };
  if (tIn === null) return { output: beside };
  const winner = tBeside > tIn ? beside : inside;
  return { output: winner, alsoFound: winner === beside ? inside : beside };
}
