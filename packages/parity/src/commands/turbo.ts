import { resolve } from "node:path";
import chalk from "chalk";
import { readTurbo, setTurbo } from "../migrate/turbo.ts";

/**
 * `parity turbo on|off|status` — the opt-in that turns `budget.maxParallel` from a ceiling into a
 * target (see src/migrate/turbo.ts). Exit 0 ok, 1 bad action or no migration.json.
 */
export interface TurboOptions {
  dir: string;
  json?: boolean;
}

export function turboCommand(action: string, opts: TurboOptions): number {
  const dir = resolve(opts.dir);
  try {
    if (action !== "on" && action !== "off" && action !== "status")
      throw new Error(`unknown action "${action}": use on, off or status`);
    const r = action === "status" ? readTurbo(dir) : setTurbo(dir, action === "on");
    if (opts.json) console.log(JSON.stringify(r));
    else
      console.log(
        `parity turbo: ${r.turbo ? chalk.green("on") : "off"}${action === "status" ? ` (from ${r.source})` : ""}`,
      );
    return 0;
  } catch (err) {
    const message = (err as Error).message;
    if (opts.json) console.log(JSON.stringify({ error: { code: "turbo", message } }));
    else console.error(chalk.red(`parity turbo: ${message}`));
    return 1;
  }
}
