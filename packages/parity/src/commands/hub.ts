import { networkInterfaces } from "node:os";
import { dirname, join, resolve } from "node:path";
import chalk from "chalk";
import { isLoopback, startHub } from "../server/hub.ts";
import { DEFAULT_CONFIG, resolveSources } from "../server/hub-config.ts";
import { DEFAULT_SETTINGS_FILE, type SettingKey } from "../server/hub-settings.ts";

/**
 * `parity hub` — the run on a phone. See src/server/hub.ts for why this is its
 * own server and how it is authenticated; docs/hub.md for using it.
 */
export interface HubCommandOptions {
  /** One or more `--dir` (`path` or `name=path`). */
  dir: string[];
  config?: string;
  output?: string;
  host?: string;
  port?: string;
  token?: string;
  prod?: string;
  cand?: string;
  adminToken?: string;
  launchRoot?: string;
  trustAccess?: boolean;
  accessTeam?: string;
  accessAud?: string;
  notifyUrl?: string;
  publicUrl?: string;
  includeArchived?: boolean;
}

export async function hubCommand(opts: HubCommandOptions): Promise<number> {
  const host = opts.host ?? "127.0.0.1";
  const token = opts.token ?? process.env.PARITY_HUB_TOKEN;
  const team = opts.accessTeam ?? process.env.PARITY_ACCESS_TEAM;
  const aud = opts.accessAud ?? process.env.PARITY_ACCESS_AUD;
  if (opts.trustAccess && (!team || !aud)) {
    console.error(chalk.red("  ✖ --trust-access needs --access-team and --access-aud (or PARITY_ACCESS_TEAM / PARITY_ACCESS_AUD)"));
    return 2;
  }
  // What the process is GIVEN wins over hub-settings.json, and the settings page says which it was.
  const adminToken = opts.adminToken ?? process.env.PARITY_HUB_ADMIN_TOKEN;
  const notifyUrl = opts.notifyUrl ?? process.env.PARITY_HUB_NOTIFY_URL;
  const publicUrl = opts.publicUrl ?? process.env.PARITY_HUB_PUBLIC_URL;
  const chatGiven = {
    chatUrl: process.env.PARITY_HUB_CHAT_URL,
    chatRoom: process.env.PARITY_HUB_CHAT_ROOM,
    chatBotId: process.env.PARITY_HUB_CHAT_BOT_ID,
    chatBotToken: process.env.PARITY_HUB_CHAT_BOT_TOKEN,
    chatSigningSecret: process.env.PARITY_HUB_CHAT_SIGNING_SECRET,
  };
  const settingsGiven: Partial<Record<SettingKey, "flag" | "env">> = {
    token: opts.token !== undefined ? "flag" : "env",
    adminToken: opts.adminToken !== undefined ? "flag" : "env",
    notifyUrl: opts.notifyUrl !== undefined ? "flag" : "env",
    publicUrl: opts.publicUrl !== undefined ? "flag" : "env",
    ...Object.fromEntries(Object.keys(chatGiven).map((k) => [k, "env" as const])),
  };
  let handle: Awaited<ReturnType<typeof startHub>>;
  let sources: ReturnType<typeof resolveSources>;
  try {
    sources = resolveSources({ dirs: opts.dir, config: opts.config });
    // One migration keeps the flat shape (`--prod` / `--cand` / `--output` apply to it); several are
    // scoped and carry their own URLs in the config.
    const first = sources[0];
    const migrations =
      sources.length === 1 && first && "dir" in first
        ? [
            {
              ...first,
              prodUrl: opts.prod,
              candUrl: opts.cand,
              output: opts.output ? resolve(opts.output) : undefined,
            },
          ]
        : sources;
    handle = await startHub({
      migrations,
      host,
      port: opts.port ? Number.parseInt(opts.port, 10) : undefined,
      token,
      access: opts.trustAccess && team && aud ? { team, aud } : undefined,
      adminToken,
      prodUrl: opts.prod,
      candUrl: opts.cand,
      settingsFile: DEFAULT_SETTINGS_FILE,
      accountsDir: join(dirname(DEFAULT_SETTINGS_FILE), "claude-accounts"),
      localCredentialFile: join(dirname(DEFAULT_SETTINGS_FILE), "machine-token"),
      settingsGiven,
      launchRoot: opts.launchRoot,
      configPath: opts.config ?? DEFAULT_CONFIG,
      notifyUrl,
      publicUrl,
      ...chatGiven,
      includeArchived: opts.includeArchived,
    });
  } catch (err) {
    console.error(chalk.red(`  ✖ could not start the hub: ${(err as Error).message}`));
    return 2;
  }
  const shownToken = handle.token ?? token;
  const q = shownToken ? `/?token=${encodeURIComponent(shownToken)}` : "/";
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
  for (const s of sources) {
    console.log(chalk.dim(`  ${s.id.padEnd(8)} ${"dir" in s ? s.dir : `${s.url} (remote)`}`));
  }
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
