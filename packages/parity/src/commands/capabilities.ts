import chalk from "chalk";
import { CAPABILITIES, type Capability, resolveCapabilities, writeCapabilities } from "../scope/capabilities.ts";

/** Exit: 0 shown (including "no capabilities.json = defaults") · 2 a file it reads is invalid. */
export function capabilitiesShowCommand(opts: { dir: string; json?: boolean }): number {
  const r = resolveCapabilities(opts.dir);
  if (r.state === "invalid") {
    console.error(chalk.red(`  ✖ ${r.file} is invalid: ${r.reason}`));
    return 2;
  }
  const rows = (Object.keys(CAPABILITIES) as Capability[]).map((id) => ({ id, ...r.capabilities[id], ...CAPABILITIES[id] }));
  if (opts.json) {
    console.log(JSON.stringify({ state: r.state, capabilities: rows }));
    return 0;
  }
  if (r.state === "none") console.log(chalk.dim("  no capabilities.json: defaults from siteProfile and the intake"));
  for (const c of rows) {
    const flag = c.enabled ? chalk.green("on ") : chalk.yellow("off");
    console.log(`  ${flag} ${c.id.padEnd(17)} ${c.description}${chalk.dim(` · ${c.source}${c.reason ? `: ${c.reason}` : ""}`)}`);
  }
  return 0;
}

interface EditOptions {
  dir: string;
  reason?: string;
  by?: string;
}

function apply(change: Record<string, boolean>, opts: EditOptions): number {
  try {
    writeCapabilities(opts.dir, change, { by: opts.by ?? process.env.PARITY_AGENT ?? "cli", reason: opts.reason });
  } catch (e) {
    console.error(chalk.red(`  ✖ ${(e as Error).message}`));
    return 2;
  }
  return capabilitiesShowCommand({ dir: opts.dir });
}

const all = (ids: string[], on: boolean) => Object.fromEntries(ids.map((id) => [id, on]));

export const capabilitiesToggleCommand = (ids: string[], on: boolean, opts: EditOptions) => apply(all(ids, on), opts);

/** `set a b` decides every capability: the named ones on, the rest off. */
export const capabilitiesSetCommand = (ids: string[], opts: EditOptions) =>
  apply({ ...all(Object.keys(CAPABILITIES), false), ...all(ids, true) }, opts);
