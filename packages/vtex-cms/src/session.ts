/**
 * Tell the caller exactly why the CMS is unreachable, and what to type.
 *
 * The credential is a VTEX ID session token — a JWT that lasts about a day — obtained by
 * `vtex-cms login` (see `auth.ts`). Being logged into the *wrong account* also answers 401, so a raw
 * HTTP error is close to useless here; this module names the state instead.
 *
 * Two places a session can come from, in order:
 * 1. `~/.config/vtex-cms/sessions.json`, one entry per account, written by `vtex-cms login` — with a
 *    refresh token, so an expired session renews itself without a browser (`refreshable`).
 * 2. The `vtex` toolbelt's own session (`~/.config/configstore/vtex.json`), for whoever already
 *    has it. Read-only: this package never writes another tool's files.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { type Tokens, refreshTokens } from "./auth.ts";

/**
 * The token from the environment. `PARITY_CMS_*` is what this CLI read while it lived inside parity;
 * migrations in flight still export those, so they keep working as a fallback.
 */
export function envToken(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.VTEX_CMS_TOKEN ?? env.PARITY_CMS_TOKEN;
}

export interface VtexSession {
  account: string | null;
  login: string | null;
  token: string;
  /** Epoch seconds from the token's own `exp` claim, or null when it is not a readable JWT. */
  expiresAt: number | null;
  refreshToken?: string | null;
  source: "vtex-cms" | "toolbelt";
}

export type SessionState =
  | { status: "ok"; session: VtexSession }
  | { status: "env-token" }
  | { status: "logged-out" }
  | { status: "expired"; session: VtexSession }
  /** Expired, but a refresh token can renew it with no human — `config()` does, before any request. */
  | { status: "refreshable"; session: VtexSession }
  | { status: "wrong-account"; session: VtexSession; expected: string };

function toolbeltFile(home: string): string {
  return join(home, ".config", "configstore", "vtex.json");
}

export function sessionsFile(home: string = homedir()): string {
  return join(home, ".config", "vtex-cms", "sessions.json");
}

type StoredSessions = Record<
  string,
  { token: string; refreshToken?: string | null; login?: string | null }
>;

function readStored(home: string): StoredSessions {
  try {
    const raw = JSON.parse(readFileSync(sessionsFile(home), "utf8"));
    return raw && typeof raw === "object" ? (raw as StoredSessions) : {};
  } catch {
    return {};
  }
}

/** Written 0600: it holds a refresh token, which is a long-lived credential. */
export function saveSession(account: string, tokens: Tokens, home: string = homedir()): string {
  const file = sessionsFile(home);
  const all = readStored(home);
  all[account] = { token: tokens.token, refreshToken: tokens.refreshToken, login: tokens.login };
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(all, null, 2)}\n`, { mode: 0o600 });
  return file;
}

/** The `exp` claim, without verifying the signature — this is a hint for the user, not a gate. */
function expiryOf(token: string): number | null {
  const payload = token.split(".")[1];
  if (!payload) return null;
  try {
    const json = Buffer.from(payload.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString(
      "utf8",
    );
    const exp = (JSON.parse(json) as { exp?: number }).exp;
    return typeof exp === "number" ? exp : null;
  } catch {
    return null;
  }
}

/**
 * The session for `account`: ours first, then the toolbelt's. Without an account, the toolbelt's —
 * the only store that says which account it is for without being asked.
 */
export function readVtexSession(home: string = homedir(), account?: string): VtexSession | null {
  if (account) {
    const ours = readStored(home)[account];
    if (ours?.token) {
      return {
        token: ours.token,
        account,
        login: ours.login ?? null,
        expiresAt: expiryOf(ours.token),
        refreshToken: ours.refreshToken ?? null,
        source: "vtex-cms",
      };
    }
  }
  try {
    const raw = JSON.parse(readFileSync(toolbeltFile(home), "utf8")) as Record<string, unknown>;
    const token = typeof raw.token === "string" ? raw.token : "";
    if (!token) return null;
    return {
      token,
      account: typeof raw.account === "string" ? raw.account : null,
      login: typeof raw.login === "string" ? raw.login : null,
      expiresAt: expiryOf(token),
      source: "toolbelt",
    };
  } catch {
    return null;
  }
}

/**
 * Renew an expired session from its refresh token and store the result. VTEX ID rotates the
 * refresh token on every use, so the new one is saved too — keeping the old one would make the
 * second refresh fail.
 */
export async function refreshSession(
  account: string,
  home: string = homedir(),
  fetchImpl: typeof fetch = fetch,
): Promise<VtexSession> {
  const current = readVtexSession(home, account);
  if (!current?.refreshToken) throw new Error(`No refresh token stored for ${account}.`);
  const tokens = await refreshTokens(account, current.refreshToken, fetchImpl);
  saveSession(account, { ...tokens, login: tokens.login ?? current.login }, home);
  return readVtexSession(home, account)!;
}

/**
 * `vtex content ...` fails before doing anything on some installs: the oclif user-plugin tree
 * (`~/.local/share/vtex/node_modules/@vtex/cli-plugin-content`) and the CLI itself
 * (wherever nvm put the global install) live in different roots, and the plugin's own
 * `require('vtex')` resolves upward from its own directory — where `vtex` is not a sibling. The
 * error names `@oclif/config` five times and the real cause zero times, so it reads like a corrupt
 * install rather than a path problem, and the instinct (reinstall) does not fix it.
 *
 * Returns advice to print, or `null` when the plugin loads fine or `vtex` is not on PATH at all
 * (a different failure: the toolbelt is optional here, only `vtex content` needs it).
 */
export function vtexContentPluginAdvice(
  run: (cmd: string, args: string[]) => Buffer = (cmd, args) =>
    execFileSync(cmd, args, { stdio: "pipe" }),
): string | null {
  try {
    run("vtex", ["content", "--help"]);
    return null;
  } catch (err) {
    const output = [
      (err as { stdout?: Buffer | string })?.stdout,
      (err as { stderr?: Buffer | string })?.stderr,
      err instanceof Error ? err.message : "",
    ]
      .map((v) => v?.toString() ?? "")
      .join("\n");
    if (!/Cannot find module ['"]vtex['"]/.test(output)) return null;
    return [
      "`vtex content` cannot load — the content plugin resolves `vtex` from the wrong node_modules root (breaks under nvm-managed installs).",
      '  ln -sfn "$(npm root -g)/vtex" ~/.local/share/vtex/node_modules/vtex',
    ].join("\n");
  }
}

export function sessionState(
  expectedAccount: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
  now: number = Date.now(),
): SessionState {
  if (envToken(env)) return { status: "env-token" };
  const session = readVtexSession(home, expectedAccount);
  if (!session) return { status: "logged-out" };
  if (expectedAccount && session.account && session.account !== expectedAccount) {
    return { status: "wrong-account", session, expected: expectedAccount };
  }
  if (session.expiresAt !== null && session.expiresAt * 1000 <= now) {
    return session.refreshToken
      ? { status: "refreshable", session }
      : { status: "expired", session };
  }
  return { status: "ok", session };
}

/**
 * What to type. Every branch ends in a command the human can run — an agent reading this has no
 * browser and cannot complete SSO itself, so "ask the human to run this" is the whole contract.
 */
export function sessionAdvice(state: SessionState, expectedAccount = "<account>"): string {
  switch (state.status) {
    case "logged-out":
      return [
        "Not logged into VTEX.",
        `  vtex-cms login ${expectedAccount}`,
        "  (opens a browser for SSO — a human has to complete it)",
      ].join("\n");
    case "expired":
      return [
        `VTEX session expired${state.session.login ? ` for ${state.session.login}` : ""} — it lasts about a day${state.session.source === "toolbelt" ? ", and the toolbelt's session cannot be renewed from here" : ""}.`,
        `  vtex-cms login ${expectedAccount}`,
        "  (once, in a browser — after that, sessions renew themselves)",
      ].join("\n");
    case "refreshable":
      return "";
    case "wrong-account":
      return [
        `Logged into "${state.session.account}", but this run targets "${state.expected}". Wrong-account requests answer 401, which looks like a broken token.`,
        `  vtex-cms login ${state.expected}`,
      ].join("\n");
    default:
      return "";
  }
}

/** Human-readable "logged in as X, N h left", for `doctor`. */
export function describeSession(state: SessionState): string {
  if (state.status === "env-token") return "using a token from VTEX_CMS_TOKEN";
  if (state.status === "refreshable")
    return `${state.session.login ?? "?"} on ${state.session.account ?? "?"} · expired, renews on next use`;
  if (state.status !== "ok") return "";
  const { login, account, expiresAt } = state.session;
  const left =
    expiresAt === null
      ? ""
      : ` · expires in ${Math.max(0, Math.round((expiresAt * 1000 - Date.now()) / 3_600_000))}h`;
  return `${login ?? "?"} on ${account ?? "?"}${left}`;
}
