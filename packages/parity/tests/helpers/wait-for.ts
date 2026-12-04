import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

/**
 * Poll `pred` until it holds. There is deliberately no budget of its own: a 5 s budget inside a
 * 10 s test is a second clock that runs out first on a loaded machine and turns "slow" into
 * "failed" (#815). The test's own timeout is the bound; `capMs` only stops a failed test's poll
 * from outliving it in the worker.
 */
export async function waitFor(pred: () => boolean, capMs = 60_000): Promise<boolean> {
  const end = Date.now() + capMs;
  while (!pred() && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
  return pred();
}

/**
 * A file a shell spy writes with `echo … >> f` exists before its line is in it: `>>` creates it,
 * then `echo` writes. Existence is not the signal, a complete last line is.
 */
export const lineWritten = (file: string) => {
  try {
    return readFileSync(file, "utf8").endsWith("\n");
  } catch {
    return false;
  }
};

/** No live process has `needle` in its argv: how a test sees a detached hook helper exit. */
export const noProcessWith = (needle: string) =>
  spawnSync("pgrep", ["-f", "--", needle], { stdio: "ignore" }).status === 1;
