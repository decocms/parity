import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** A `parity` that does `script` (default: nothing) in `bin`, so a hook that launches the detached sync never starts the real CLI. */
export function stubParity(bin: string, script = "exit 0") {
  writeFileSync(join(bin, "parity"), `#!/bin/sh\n${script}\n`);
  chmodSync(join(bin, "parity"), 0o755);
}

/** Kill the detached sync a test started (its lock names it; it leads its own process group). */
export function reapSync(dir: string) {
  try {
    const { pid } = JSON.parse(readFileSync(join(dir, "queue-sync.lock"), "utf8")) as { pid: number };
    if (pid > 1) process.kill(-pid, "SIGKILL");
  } catch {}
}
