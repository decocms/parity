import { networkInterfaces } from "node:os";
import { resolve } from "node:path";
import chalk from "chalk";
import { isLoopback, startHub } from "../server/hub.ts";

/**
 * `parity hub` — the run on a phone. See src/server/hub.ts for why this is its
 * own server and how it is authenticated; docs/hub.md for using it.
 */
export interface HubCommandOptions {
  dir: string;
  output?: string;
  host?: string;
  port?: string;
  token?: string;
  prod?: string;
  cand?: string;
}

export async function hubCommand(opts: HubCommandOptions): Promise<number> {
  const host = opts.host ?? "127.0.0.1";
  const token = opts.token ?? process.env.PARITY_HUB_TOKEN;
  let handle: Awaited<ReturnType<typeof startHub>>;
  try {
    handle = await startHub({
      dir: resolve(opts.dir),
      output: opts.output ? resolve(opts.output) : undefined,
      host,
      port: opts.port ? Number.parseInt(opts.port, 10) : undefined,
      token,
      prodUrl: opts.prod,
      candUrl: opts.cand,
    });
  } catch (err) {
    console.error(chalk.red(`  ✖ could not start the hub: ${(err as Error).message}`));
    return 2;
  }
  const q = token ? `/?token=${encodeURIComponent(token)}` : "/";
  console.log("");
  console.log(chalk.bold("  parity hub"));
  console.log(`  ${chalk.green("●")} ${handle.url}${q}`);
  if (host === "0.0.0.0" || host === "::") {
    for (const list of Object.values(networkInterfaces())) {
      for (const a of list ?? []) {
        if (a.family === "IPv4" && !a.internal)
          console.log(`  ${chalk.green("●")} http://${a.address}:${handle.port}${q}`);
      }
    }
  }
  console.log(chalk.dim(`  mcp    ${handle.url}/mcp  (Authorization: Bearer <token>)`));
  console.log(chalk.dim(`  dir    ${resolve(opts.dir)}`));
  if (!isLoopback(host)) {
    console.log(
      chalk.yellow(
        "  ⚠ plain HTTP: anyone on this network who sees the token can read the run and send it tasks.",
      ),
    );
  }
  console.log(chalk.dim("  Ctrl+C to stop.\n"));
  await new Promise<void>((done) => {
    const stop = () => void handle.close().finally(() => done());
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
  return 0;
}
