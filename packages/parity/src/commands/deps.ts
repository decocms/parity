import { tanstackPinDrift } from "../migrate/sources/deco-tanstack.ts";

/**
 * `parity deps --dir <target>` — are the TanStack pins at least what the installed
 * `@decocms/tanstack` is built against? Exits 0 aligned, 1 drift (prints the fix),
 * 2 cannot tell (not installed / not a deco TanStack site).
 */
export function depsCommand(opts: { dir: string; json?: boolean }): number {
  const drift = tanstackPinDrift(opts.dir);
  const fix = drift?.length
    ? `bun add ${drift.map((d) => `${d.name}@${d.builtAgainst}`).join(" ")}`
    : null;
  if (opts.json) {
    console.log(JSON.stringify({ ok: drift !== null && drift.length === 0, drift, fix }));
  } else if (drift === null) {
    console.log("cannot tell: no installed @decocms/tanstack or TanStack packages (run the install first)");
  } else if (drift.length === 0) {
    console.log("TanStack pins match @decocms/tanstack");
  } else {
    for (const d of drift) console.log(`${d.name} ${d.installed} < ${d.builtAgainst} (what @decocms/tanstack is built against)`);
    console.log(`fix: ${fix}  (same package manager as the lockfile)`);
  }
  return drift === null ? 2 : drift.length ? 1 : 0;
}
