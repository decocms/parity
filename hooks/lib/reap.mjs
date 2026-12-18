// Start `parity capacity --reap` without waiting for it. It stops servers AND removes worktrees now, and
// removing a ~1 GB `node_modules` takes seconds each: run inline it blocked the hook, and the hook's own
// timeout could kill it half-way through a worktree. The CLI writes the events itself (`--emit`) and
// keeps a 2-minute lock, so a burst of agent stops starts one run, not five.
//
// Silent when `parity` is not on PATH: every other hook that needs it is too, and an extra event here
// would be noise in a log the timeline reads by position.

import { spawn } from "node:child_process";
import { dirname } from "node:path";
import { onPath } from "./queue-ops.mjs";

export function launchReap(parityDir, bin = "parity") {
  if (!onPath(bin)) return false;
  try {
    const child = spawn(bin, ["capacity", "--reap", "--emit", "--dir", dirname(parityDir)], { detached: true, stdio: "ignore" });
    child.on("error", () => {});
    child.unref();
    return Boolean(child.pid);
  } catch {
    return false;
  }
}
