import { existsSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import chalk from "chalk";
import { startPrSweep } from "../server/cockpit.ts";
import { DEFAULT_CONFIG, loadHubConfig, slug } from "../server/hub-config.ts";
import type { LocalSource, RemoteSource } from "../server/hub-migration.ts";
import { startHub } from "../server/hub.ts";

/**
 * `parity cockpit` — the migration, on a screen, with the controls.
 *
 * It is `parity hub`'s server and React app with the writes switched on (plan
 * decisions, headless tasks, settings, PRs) and bound to loopback only. One UI
 * for both commands: the hub is the same screens, remote and read-only. See
 * src/server/hub.ts for the split and docs/cockpit.md for the screens.
 *
 * The lane rules stay in `plan.ts` either way, so no screen can disagree with
 * the CLI about what "done" means.
 */
export interface CockpitOptions {
  dir: string;
  output: string;
  benchDir: string;
  prodUrl?: string;
  candUrl?: string;
  port?: string;
  host?: string;
  open?: boolean;
}

/**
 * This cockpit's migration, with writes, plus the other migrations `parity hub` lists from
 * `config` (`~/.config/parity/hub.json`), read-only: writes only ever reach the plan the cockpit
 * was started on. Alone, its own is THE migration (`default`, served unscoped); among others it
 * takes its repo's name, or `<name>-local` when an entry already has that id.
 */
export function cockpitSources(
  own: LocalSource,
  config = DEFAULT_CONFIG,
): Array<LocalSource | RemoteSource> {
  let others: Array<LocalSource | RemoteSource> = [];
  // hub.json belongs to `parity hub`; the extras it lists are a read-only convenience here. A
  // broken or half-edited file must not take down the one migration this cockpit can write to.
  try {
    if (existsSync(config)) others = loadHubConfig(config).filter((s) => !("dir" in s) || resolve(s.dir) !== own.dir);
  } catch (err) {
    console.warn(chalk.yellow(`  ⚠ ignoring ${config}: ${(err as Error).message}`));
  }
  // Ids must be unique or startHub refuses to start at all: a copy-pasted entry keeps its first.
  const seen = new Set<string>();
  others = others.filter((s) => {
    if (!seen.has(s.id)) return seen.add(s.id);
    console.warn(chalk.yellow(`  ⚠ ${config}: id "${s.id}" appears twice; keeping the first`));
    return false;
  });
  if (!others.length) return [{ ...own, id: "default", writes: true }];
  // Slugged like `parity hub --dir`: the id is a path segment (`/m/<id>/`) the hub matches
  // undecoded, so a repo dir with a space or an accent would 404 on its own migration.
  const label = slug(basename(own.dir) === ".parity" ? basename(dirname(own.dir)) : basename(own.dir));
  let id = label;
  for (let n = 1; seen.has(id); n++) id = n === 1 ? `${label}-local` : `${label}-local-${n}`;
  return [{ ...own, id, writes: true }, ...others];
}

export async function cockpitCommand(opts: CockpitOptions): Promise<number> {
  const planDir = resolve(opts.dir);
  const output = resolve(opts.output);
  const benchDir = resolve(opts.benchDir);

  let handle: Awaited<ReturnType<typeof startHub>>;
  let sources: Array<LocalSource | RemoteSource>;
  try {
    sources = cockpitSources({
      id: "default",
      dir: planDir,
      output,
      benchDir,
      prodUrl: opts.prodUrl,
      candUrl: opts.candUrl,
    });
    handle = await startHub({
      host: opts.host ?? "127.0.0.1",
      port: opts.port ? Number.parseInt(opts.port, 10) : undefined,
      migrations: sources,
      configPath: DEFAULT_CONFIG,
    });
  } catch (err) {
    console.error(chalk.red(`  ✖ could not start the cockpit: ${(err as Error).message}`));
    return 2;
  }
  const stopSweep = startPrSweep(planDir);
  const url = `${handle.url}/`;

  console.log("");
  console.log(chalk.bold("  parity cockpit"));
  console.log(`  ${chalk.green("●")} ${url}`);
  console.log(chalk.dim(`  plan   ${planDir}`));
  console.log(chalk.dim(`  runs   ${output}`));
  console.log(chalk.dim(`  bench  ${benchDir}`));
  const extra = sources.length - 1;
  if (extra) console.log(chalk.dim(`  +${extra} read-only from ${DEFAULT_CONFIG}`));
  console.log(chalk.dim(`  legacy ${url}${extra ? `m/${sources[0]?.id}/` : ""}legacy`));
  console.log(chalk.dim("  Ctrl+C to stop.\n"));

  if (opts.open !== false) {
    const { default: openUrl } = await import("open");
    await openUrl(url).catch(() => undefined);
  }

  await new Promise<void>((done) => {
    const stop = () => {
      stopSweep();
      handle.close().finally(() => done());
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
  return 0;
}
