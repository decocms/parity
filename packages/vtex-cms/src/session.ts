/**
 * Tell the caller exactly why the CMS is unreachable, and what to type.
 *
 * The credential is the `vtex` toolbelt session, and it is a JWT that expires in about a day. An
 * agent running a migration the next morning gets a 401 that reads like a broken endpoint. Worse,
 * being logged into the *wrong account* also answers 401 — so a raw HTTP error is close to
 * useless here.
 *
 * None of this can be fixed by the agent on its own: `vtex login` opens a browser for SSO. The
 * only useful thing to do is name the state precisely and hand the human one command — which is
 * `vtex-cms login`, wrapping the toolbelt this package installs, so nobody has to install it first.
 */

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { envToken } from "./client.ts";

export interface VtexSession {
  account: string | null;
  login: string | null;
  token: string;
  /** Epoch seconds from the token's own `exp` claim, or null when it is not a readable JWT. */
  expiresAt: number | null;
}

export type SessionState =
  | { status: "ok"; session: VtexSession }
  | { status: "env-token" }
  | { status: "no-cli" }
  | { status: "logged-out" }
  | { status: "expired"; session: VtexSession }
  | { status: "wrong-account"; session: VtexSession; expected: string };

function sessionFile(home: string): string {
  return join(home, ".config", "configstore", "vtex.json");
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

export function readVtexSession(home: string = homedir()): VtexSession | null {
  try {
    const raw = JSON.parse(readFileSync(sessionFile(home), "utf8")) as Record<string, unknown>;
    const token = typeof raw.token === "string" ? raw.token : "";
    if (!token) return null;
    return {
      token,
      account: typeof raw.account === "string" ? raw.account : null,
      login: typeof raw.login === "string" ? raw.login : null,
      expiresAt: expiryOf(token),
    };
  } catch {
    return null;
  }
}

/** `vtex` on PATH. Without it there is no way to obtain a token at all. */
export function vtexCliInstalled(env: NodeJS.ProcessEnv = process.env): boolean {
  const dirs = (env.PATH ?? "").split(delimiter).filter(Boolean);
  return dirs.some((dir) => existsSync(join(dir, "vtex")));
}

/**
 * The toolbelt to run: the one installed as this package's dependency, else whatever `vtex` is on
 * PATH. The dependency comes first so `login` works on a machine that never ran `npm i -g vtex` —
 * and so a stale global install cannot shadow the version this package was tested against.
 */
export function vtexBin(env: NodeJS.ProcessEnv = process.env): string | null {
  try {
    const pkg = createRequire(import.meta.url).resolve("vtex/package.json");
    const bin = join(dirname(pkg), "bin", "run");
    if (existsSync(bin)) return bin;
  } catch {
    // not installed as a dependency — fall through to PATH
  }
  return vtexCliInstalled(env) ? "vtex" : null;
}

/** Runs `vtex login <account>` with the terminal attached — SSO opens a browser. Exit code out. */
export function runVtexLogin(bin: string, account: string): number {
  return spawnSync(bin, ["login", account], { stdio: "inherit" }).status ?? 1;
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
 * (a different, already-covered failure — see `vtexCliInstalled`).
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
  cli: string | null = vtexBin(env),
): SessionState {
  if (envToken(env)) return { status: "env-token" };
  const session = readVtexSession(home);
  if (!session) return cli ? { status: "logged-out" } : { status: "no-cli" };
  if (session.expiresAt !== null && session.expiresAt * 1000 <= now) {
    return { status: "expired", session };
  }
  if (expectedAccount && session.account && session.account !== expectedAccount) {
    return { status: "wrong-account", session, expected: expectedAccount };
  }
  return { status: "ok", session };
}

/**
 * What to type. Every branch ends in a command the human can run — an agent reading this has no
 * browser and cannot complete SSO itself, so "ask the human to run this" is the whole contract.
 */
export function sessionAdvice(state: SessionState, expectedAccount = "<account>"): string {
  switch (state.status) {
    case "no-cli":
      return [
        "The VTEX toolbelt ships with vtex-cms but could not be found — the install is incomplete.",
        "  npm i -g @decocms/vtex-cms",
        `  vtex-cms login ${expectedAccount}`,
      ].join("\n");
    case "logged-out":
      return [
        "Not logged into VTEX.",
        `  vtex-cms login ${expectedAccount}`,
        "  (opens a browser for SSO — a human has to complete it)",
      ].join("\n");
    case "expired":
      return [
        `VTEX session expired${state.session.login ? ` for ${state.session.login}` : ""} — the toolbelt token lasts about a day.`,
        `  vtex-cms login ${expectedAccount}`,
      ].join("\n");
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
  if (state.status !== "ok") return "";
  const { login, account, expiresAt } = state.session;
  const left =
    expiresAt === null
      ? ""
      : ` · expires in ${Math.max(0, Math.round((expiresAt * 1000 - Date.now()) / 3_600_000))}h`;
  return `${login ?? "?"} on ${account ?? "?"}${left}`;
}
