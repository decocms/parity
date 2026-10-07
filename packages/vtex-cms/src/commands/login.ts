/** `login` and `whoami`: getting a session, and knowing whether you still have one. */

import { homedir } from "node:os";
import chalk from "chalk";
import { type Tokens, oauthLogin } from "../auth.ts";
import {
  type Config,
  type ManageCaller,
  callManage,
  listEntries,
  listStores,
  resolveTarget,
  saveTarget,
  savedTargetFile,
} from "../client.ts";
import { describeSession, saveSession, sessionAdvice, sessionState } from "../session.ts";
import { fail, openInBrowser } from "./shared.ts";

/**
 * The account's one store, or an error naming the choices. Asks the stores endpoint the Admin's
 * store picker reads; only when that is unavailable does it fall back to inferring from entries —
 * which cannot see a store that has no content yet, the exact state of a fresh migration target.
 */
async function discoverStore(cfg: Config, call: ManageCaller): Promise<string> {
  const named = await listStores(cfg, call).catch(() => null);
  if (named) {
    if (named.length === 1) return named[0]!.id;
    throw new Error(
      named.length === 0
        ? `${cfg.account} has no stores. Pass --store <id>.`
        : `${cfg.account} has ${named.length} stores: ${named.map((s) => `"${s.id}"${s.name ? ` (${s.name})` : ""}`).join(", ")}. Pass --store <id>.`,
    );
  }
  // `listEntries` is account-wide — no store in its path — which is why it can answer this at all.
  const entries = await listEntries(cfg, {}, call);
  const stores = [...new Set(entries.map((e) => e.storeId).filter(Boolean))];
  if (stores.length === 1) return stores[0]!;
  throw new Error(
    stores.length === 0
      ? `${cfg.account} has no entries to read a store id from. Pass --store <id>.`
      : `${cfg.account} has entries in ${stores.map((s) => `"${s}"`).join(", ")}. Pass --store <id>.`,
  );
}

/**
 * `vtex login` plus the one thing it does not know: the store id. Every other command needs both,
 * and the store is the one people get wrong — it is not the account, and a wrong one answers
 * `200 []` instead of an error (#324).
 *
 * So without `--store`, read it off the account's own entries (the same account-wide read `doctor`
 * trusts) and only accept an unambiguous answer. Zero entries is not "no store", it is "cannot
 * tell"; several is a choice for the human.
 */
export async function loginCommand(
  opts: { account: string; store?: string },
  deps: {
    login?: (account: string) => Promise<Tokens>;
    call?: ManageCaller;
    home?: string;
  } = {},
): Promise<number> {
  const login =
    deps.login ??
    ((account: string) =>
      oauthLogin(account, {
        open: openInBrowser,
        // Printed as well as opened: over SSH, or when the browser opens on another screen, the URL
        // is the only way in.
        onUrl: (url) => console.log(chalk.dim(`  opening ${url}`)),
      }));
  let tokens: Tokens;
  try {
    tokens = await login(opts.account);
  } catch (err) {
    return fail(err);
  }
  const sessionFile = saveSession(opts.account, tokens, deps.home);

  let store = opts.store;
  if (!store) {
    const cfg: Config = { account: opts.account, store: "", token: tokens.token };
    try {
      store = await discoverStore(cfg, deps.call ?? callManage);
    } catch (err) {
      console.log(chalk.dim(`  session saved to ${sessionFile}`));
      return fail(err);
    }
  }

  const file = saveTarget({ account: opts.account, store }, deps.home);
  console.log(`${chalk.green("✓")} ${tokens.login ?? "?"} on ${opts.account} · store ${store}`);
  console.log(
    chalk.dim(
      `  saved to ${file} — VTEX_CMS_ACCOUNT / VTEX_CMS_STORE still override it${tokens.refreshToken ? "; the session renews itself" : ""}`,
    ),
  );
  return 0;
}

/** Which knob a target value came from — so "wrong store" can be traced to the thing that set it. */
function sourceOf(
  field: "ACCOUNT" | "STORE",
  value: string | undefined,
  env: NodeJS.ProcessEnv,
  home: string,
): string | null {
  if (env[`VTEX_CMS_${field}`]) return `VTEX_CMS_${field}`;
  if (env[`PARITY_CMS_${field}`]) return `PARITY_CMS_${field} (deprecated name)`;
  return value ? savedTargetFile(home) : null;
}

/**
 * Who the next command will act as, without making a request.
 *
 * The question an agent actually has before a write is "do I need a human?" — and the answer is
 * local: the target is set or it is not, the token has an `exp` or it is gone. `doctor` answers
 * the network half. Exit 1 whenever the next command would refuse, so this can gate a script.
 */
export function whoamiCommand(
  opts: { json?: boolean },
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
  now: number = Date.now(),
): number {
  const { account, store } = resolveTarget(env, home);
  const state = sessionState(account, env, home, now);
  // `refreshable` is ready: the next command renews it before its first request.
  const live =
    state.status === "ok" || state.status === "env-token" || state.status === "refreshable";
  const ready = Boolean(account && store) && live;
  const advice = !account
    ? "No account. Run `vtex-cms login <account>`."
    : !store
      ? `No store id for ${account}. Run \`vtex-cms login ${account}\`, or set VTEX_CMS_STORE.`
      : sessionAdvice(state, account) || null;
  const result = {
    ready,
    account: account ?? null,
    store: store ?? null,
    accountFrom: sourceOf("ACCOUNT", account, env, home),
    storeFrom: sourceOf("STORE", store, env, home),
    session: state.status,
    login: "session" in state ? state.session.login : null,
    expiresAt:
      "session" in state && state.session.expiresAt
        ? new Date(state.session.expiresAt * 1000).toISOString()
        : null,
    advice,
  };
  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
    return ready ? 0 : 1;
  }
  const mark = (ok: boolean) => (ok ? chalk.green("✓") : chalk.red("✗"));
  console.log(
    `${mark(Boolean(account))} account ${account ?? "—"} ${chalk.dim(result.accountFrom ?? "")}`,
  );
  console.log(
    `${mark(Boolean(store))} store   ${store ?? "—"} ${chalk.dim(result.storeFrom ?? "")}`,
  );
  const session = describeSession(state);
  console.log(`${mark(live)} session ${session || state.status}`);
  if (advice) console.log(chalk.yellow(advice));
  return ready ? 0 : 1;
}
