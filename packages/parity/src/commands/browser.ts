import chalk from "chalk";
import { chromium } from "playwright";
import { CHROMIUM_ARGS } from "../engine/browser.ts";

/**
 * `parity browser serve` — start ONE headless Chromium that every `parity` command on this
 * machine reuses through `PARITY_BROWSER_WS` (see `launchBrowser`), instead of each command
 * paying for its own browser root, cold start and idle helper processes.
 *
 * Isolation stays per command: a connected client gets its own contexts, and closing its
 * `Browser` disconnects it and drops only its contexts. The endpoint binds to loopback with an
 * unguessable path (Playwright's default), so it is a capability, not an open port.
 */
export async function browserServeCommand(): Promise<number> {
  const server = await chromium.launchServer({ headless: true, args: CHROMIUM_ARGS });
  const ws = server.wsEndpoint();
  console.log(chalk.bold("  parity browser serve"));
  console.log(`  export PARITY_BROWSER_WS=${ws}`);
  console.log(
    chalk.dim("  Commands that set it reuse this browser and fall back to their own if it dies."),
  );
  console.log(chalk.dim("  Ctrl+C / SIGTERM stops it.\n"));

  const stop = () => {
    server
      .close()
      .catch(() => undefined)
      .finally(() => process.exit(0));
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  await new Promise<never>(() => {});
  return 0;
}
