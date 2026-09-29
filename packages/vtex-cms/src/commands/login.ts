/** `login`: the toolbelt's SSO plus the store id it does not know about. */

import chalk from "chalk";
import {
  type Config,
  type ManageCaller,
  callManage,
  listEntries,
  saveTarget,
  tokenFromVtexSession,
} from "../client.ts";
import { runVtexLogin, sessionAdvice, vtexBin } from "../session.ts";
import { fail } from "./shared.ts";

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
    login?: (account: string) => number;
    call?: ManageCaller;
    home?: string;
  } = {},
): Promise<number> {
  const login =
    deps.login ??
    ((account: string) => {
      const bin = vtexBin();
      if (!bin) {
        console.error(chalk.red(sessionAdvice({ status: "no-cli" }, account)));
        return 1;
      }
      return runVtexLogin(bin, account);
    });
  const code = login(opts.account);
  if (code !== 0) return fail(new Error(`vtex login ${opts.account} exited ${code}.`));

  let store = opts.store;
  if (!store) {
    const token = tokenFromVtexSession(deps.home);
    if (!token)
      return fail(new Error("Logged in, but no session token was written. Run it again."));
    // `listEntries` is account-wide — no store in its path — which is exactly why it can answer this.
    const cfg: Config = { account: opts.account, store: "", token };
    try {
      const entries = await listEntries(cfg, {}, deps.call ?? callManage);
      const stores = [...new Set(entries.map((e) => e.storeId).filter(Boolean))];
      if (stores.length !== 1) {
        return fail(
          new Error(
            stores.length === 0
              ? `${opts.account} has no entries to read a store id from. Pass --store <id>.`
              : `${opts.account} has entries in ${stores.map((s) => `"${s}"`).join(", ")}. Pass --store <id>.`,
          ),
        );
      }
      store = stores[0]!;
    } catch (err) {
      return fail(err);
    }
  }

  const file = saveTarget({ account: opts.account, store }, deps.home);
  console.log(`${chalk.green("✓")} ${opts.account} · store ${store}`);
  console.log(
    chalk.dim(`  saved to ${file} — VTEX_CMS_ACCOUNT / VTEX_CMS_STORE still override it`),
  );
  return 0;
}
