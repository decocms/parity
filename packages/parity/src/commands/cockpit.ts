import { resolve } from "node:path";
import chalk from "chalk";
import { startPrSweep } from "../server/cockpit.ts";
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

export async function cockpitCommand(opts: CockpitOptions): Promise<number> {
  const planDir = resolve(opts.dir);
  const output = resolve(opts.output);
  const benchDir = resolve(opts.benchDir);

  let handle: Awaited<ReturnType<typeof startHub>>;
  try {
    handle = await startHub({
      host: opts.host ?? "127.0.0.1",
      port: opts.port ? Number.parseInt(opts.port, 10) : undefined,
      migrations: [
        { id: "default", dir: planDir, output, benchDir, prodUrl: opts.prodUrl, candUrl: opts.candUrl, writes: true },
      ],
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
  console.log(chalk.dim(`  legacy ${url}legacy`));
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
