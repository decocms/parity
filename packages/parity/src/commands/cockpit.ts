import { resolve } from "node:path";
import chalk from "chalk";
import { startCockpit } from "../server/cockpit.ts";

/**
 * `parity cockpit` — the migration, on a screen.
 *
 * The board, the per-page worksheet, the bench deltas and the run verdict are
 * all artifacts on disk already. What was missing was a way to look at them
 * that is not a terminal or a regenerated multi-megabyte report — which is why
 * one real session's feedback loop was fourteen manually pasted screenshot
 * pairs.
 *
 * Local, single-user, read-only. It is the dev-time instrument, not the
 * client-facing board: that one is a rendering job over `parity mcp`, and the
 * lane rules stay in `plan.ts` either way so the two cannot disagree about what
 * "done" means.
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
  const ctx = {
    planDir: resolve(opts.dir),
    output: resolve(opts.output),
    benchDir: resolve(opts.benchDir),
    prodUrl: opts.prodUrl,
    candUrl: opts.candUrl,
  };

  let handle: Awaited<ReturnType<typeof startCockpit>>;
  try {
    handle = await startCockpit(ctx, {
      port: opts.port ? Number.parseInt(opts.port, 10) : undefined,
      host: opts.host,
    });
  } catch (err) {
    console.error(chalk.red(`  ✖ could not start the cockpit: ${(err as Error).message}`));
    return 2;
  }

  console.log("");
  console.log(chalk.bold("  parity cockpit"));
  console.log(`  ${chalk.green("●")} ${handle.url}`);
  console.log(chalk.dim(`  plan   ${ctx.planDir}`));
  console.log(chalk.dim(`  runs   ${ctx.output}`));
  console.log(chalk.dim(`  bench  ${ctx.benchDir}`));
  if (opts.host && opts.host !== "127.0.0.1" && opts.host !== "localhost") {
    // Worth one loud line: it reads a client's repo and proxies arbitrary URLs
    // with frame protections stripped, with no auth in front of any of it.
    console.log(
      chalk.yellow(
        `  ⚠ bound to ${opts.host} — this server is unauthenticated, reads the repo, and proxies arbitrary URLs`,
      ),
    );
  }
  console.log(chalk.dim("  Ctrl+C to stop.\n"));

  if (opts.open !== false) {
    const { default: openUrl } = await import("open");
    await openUrl(handle.url).catch(() => undefined);
  }

  await new Promise<void>((done) => {
    const stop = () => {
      handle.close().finally(() => done());
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
  return 0;
}
