import { networkInterfaces } from "node:os";
import { dirname, join, resolve } from "node:path";
import chalk from "chalk";
import { SUBSCRIPTION_ORG_ENV } from "../server/hub-accounts.ts";
import { isLoopback, startHub } from "../server/hub.ts";
import { DEFAULT_CONFIG, resolveSources } from "../server/hub-config.ts";
import { DEFAULT_SETTINGS_FILE, type SettingKey, createSettings } from "../server/hub-settings.ts";
import { KEY_ENV } from "../server/credential-box.ts";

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
  signInOrg?: string;
  studioUrl?: string;
  admins?: string;
  compareUrl?: string;
  subscriptionOrg?: string;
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
  // Flag or env only, never hub-settings.json: whoever can edit the settings page must not be able to
  // change who gets in, and that file drops the keys it does not know when the page saves it.
  const org = (opts.signInOrg ?? process.env.PARITY_HUB_SIGN_IN_ORG)?.trim();
  const orgs = (org ?? "").split(",").map((o) => o.trim()).filter(Boolean);
  const studioUrl = opts.studioUrl ?? process.env.PARITY_HUB_STUDIO_URL;
  const admins = (opts.admins ?? process.env.PARITY_HUB_ADMINS ?? "").split(",").map((a) => a.trim()).filter(Boolean);
  const compareUrl = opts.compareUrl ?? process.env.PARITY_HUB_COMPARE_URL;
  // Half a configuration must not start an open hub that looks protected.
  if (!org && (opts.signInOrg !== undefined || process.env.PARITY_HUB_SIGN_IN_ORG !== undefined || studioUrl || admins.length || compareUrl !== undefined)) {
    console.error(chalk.red("  ✖ sign-in with Studio needs the organization id: --sign-in-org (or PARITY_HUB_SIGN_IN_ORG)"));
    return 2;
  }
  // One, and one people sign in to: a wrong id would leave the operator refused with no reason, and a list is everybody.
  const subscriptionOrg = (opts.subscriptionOrg ?? process.env[SUBSCRIPTION_ORG_ENV])?.trim();
  if (subscriptionOrg && !orgs.includes(subscriptionOrg)) {
    console.error(chalk.red(`  ✖ --subscription-org (or ${SUBSCRIPTION_ORG_ENV}) must be one of the organizations of --sign-in-org`));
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
    machinePrices: process.env.PARITY_MACHINE_PRICES,
  };
  const settingsGiven: Partial<Record<SettingKey, "flag" | "env">> = {
    token: opts.token !== undefined ? "flag" : "env",
    adminToken: opts.adminToken !== undefined ? "flag" : "env",
    notifyUrl: opts.notifyUrl !== undefined ? "flag" : "env",
    publicUrl: opts.publicUrl !== undefined ? "flag" : "env",
    ...Object.fromEntries(Object.keys(chatGiven).map((k) => [k, "env" as const])),
  };
  // Read once and dropped: every process the hub starts inherits its environment, agents included.
  const credentialsKey = process.env[KEY_ENV];
  for (const k of [KEY_ENV, "PARITY_HUB_ADMIN_TOKEN"]) delete process.env[k];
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
      signIn: org ? { org, studioUrl, admins, stateFile: join(dirname(DEFAULT_SETTINGS_FILE), "hub-sign-in.json") } : undefined,
      compareUrl,
      subscriptionOrg,
      access: opts.trustAccess && team && aud ? { team, aud } : undefined,
      adminToken,
      localAdmin: true,
      prodUrl: opts.prod,
      candUrl: opts.cand,
      settingsFile: DEFAULT_SETTINGS_FILE,
      accountsDir: join(dirname(DEFAULT_SETTINGS_FILE), "claude-accounts"),
      localCredentialFile: join(dirname(DEFAULT_SETTINGS_FILE), "machine-token"),
      credentialsKey,
      credentialsKeyFile: join(dirname(DEFAULT_SETTINGS_FILE), "hub-credentials.key"),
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
  const shownToken = org ? undefined : (handle.token ?? token);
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
  if (org) {
    console.log(chalk.dim(`  sign-in with Studio, organization(s) ${orgs.join(", ")}; ${admins.length} admin(s) named`));
    if (handle.token) console.log(chalk.yellow("  ⚠ the hub token and the admin token open nothing while sign-in is on: MCP clients, `parity chat say` and other hubs that use them get 401."));
    console.log(compareUrl ? chalk.dim(`  compared sites at ${compareUrl}`) : chalk.yellow("  ⚠ the side by side is off: give the compared sites an address of their own with --compare-url."));
    if (orgs.length > 1) console.log(chalk.yellow("  ⚠ several organizations: the notification webhook, the deco.chat room, the hub's general chat and the default --prod/--cand are off, because each is one for the whole hub."));
    if (!admins.length) console.log(chalk.yellow("  ⚠ no admin: everyone who signs in can only read. Name them with --admins (Studio user id or email)."));
  } else console.log(chalk.dim(`  mcp    ${handle.url}/mcp  (Authorization: Bearer <token>)`));
  if (handle.adminAddress) {
    // Into a pipe or a log file it would be a secret on disk, where the agents of this machine can read it.
    if (process.stdout.isTTY) {
      const print = (at?: string) => console.log(`  admin  ${at}\n${chalk.dim(`         open it here once, within 10 minutes: that browser is then the admin, with no token to type. A new address: kill -USR2 ${process.pid}`)}`);
      print(handle.adminAddress);
      // A signal and not a key: a hub in the background that reads its terminal is stopped by the shell. Whoever
      // sends it learns nothing, the address goes to this terminal.
      process.on("SIGUSR2", () => print(handle.renewAdminAddress?.()));
    }
    else console.log(chalk.dim("  admin  no one-time address: it is printed only to a terminal (use --admin-token, or run the hub in one)"));
  }
  if (!sources.length) {
    // Launching is refused without one, and it can also come from the settings page.
    const canLaunch = org || (handle.adminAddress && process.stdout.isTTY) || createSettings({ file: DEFAULT_SETTINGS_FILE, given: {} }).get("adminToken") || adminToken;
    console.log(`  no migration yet: open the address above to start the first one${canLaunch ? "" : " (launching needs --admin-token or PARITY_HUB_ADMIN_TOKEN)"}`);
  }
  for (const s of sources) {
    console.log(chalk.dim(`  ${s.id.padEnd(8)} ${"dir" in s ? s.dir : `${s.url} (remote)`}`));
    if (org && !(s.orgId && orgs.includes(s.orgId))) {
      console.log(chalk.yellow(`  ⚠ ${s.id}: ${s.orgId ? `belongs to ${s.orgId}, which this hub does not serve` : "has no owner"}, so nobody sees it. Set "orgId" on its entry in the config file and restart.`));
    }
  }
  if (!isLoopback(host) && !org) {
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
