/**
 * The hub's own `git` and `gh` calls for a migration (#909): fetch, push and `ls-remote` around a dispatch,
 * the page loop's PR and deploy lookups, the board's PR badges. Where people sign in, they run with the
 * migration's organization's GitHub credential and no login of the machine; without one they fail with the
 * reason. Outside such a scope (no sign-in, or a call that belongs to no migration) nothing changes.
 *
 * A scope and not a parameter: these calls sit three or four functions below the one that knows whose
 * migration it is (the loop, the request), and a parameter that one of them forgot to pass would quietly be
 * the machine's login again. Here the scope is set once at each entry, and every call below reads it.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { devNull, homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { type ChildEnv, toolsEnv } from "../server/org-tools.ts";

/** The organization's GitHub token, or why there is none. */
export type GitAccess = { token: string } | { error: string };

/**
 * The way to an organization's GitHub, and whose it is. `org` answers without the credential: calling the getter
 * opens it, and writes its use down.
 */
export type OrgGit = (() => GitAccess) & { org?: () => string | undefined };

/**
 * Asked at each call, never kept: a loop runs for hours, and a credential the organization replaced or removed
 * must stop being used at once. Lazy too: a request's scope is set before anyone knows if it will reach GitHub.
 */
const scope = new AsyncLocalStorage<OrgGit>();

export function withGitAccess<T>(access: OrgGit | undefined, f: () => T): T {
  if (!access) return f();
  return scope.run(access, f);
}

/**
 * Whose answer a cached GitHub read is: one organization's must not be served to another. By the organization and
 * not by its credential: a cache is read at every badge, and one without a credential is still not another one.
 * "" outside a scope; null = a scope that names no organization, whose answers are nobody else's.
 */
export function gitScopeKey(): string | null {
  const access = scope.getStore();
  if (!access) return "";
  const org = access.org?.();
  return org ? `org:${org}:` : null;
}

export class NoGitAccess extends Error {}

/**
 * The environment of a hub `git`/`gh` child: `base` as the caller built it, unless this is a signed-in
 * organization's migration. Then every way to the machine's logins is taken out (`toolsEnv`, `isolated`) and the
 * token goes in; `token: false` = the call may not carry it (git settings the agent could have planted would read it).
 * Throws `NoGitAccess` when the organization has none: the caller fails with that, never falls back.
 */
export function gitChildEnv(
  base: NodeJS.ProcessEnv,
  o: { token?: boolean } = {},
): NodeJS.ProcessEnv {
  const access = scope.getStore()?.();
  if (!access) return base;
  if ("error" in access) throw new NoGitAccess(access.error);
  const given: ChildEnv = o.token === false ? {} : { GH_TOKEN: access.token };
  const env: NodeJS.ProcessEnv = { ...base };
  for (const [k, v] of Object.entries(isolated(toolsEnv(given), base))) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return env;
}

/**
 * `toolsEnv`'s environment, with the files where the machine keeps its logins out of reach too. Variables are not
 * enough: `gh` falls back to the login in its config directory for any host GH_TOKEN does not cover, and git's
 * user and system files can name a credential helper per address, an `insteadOf` to another host, an
 * `http.extraHeader` with a token. So `gh` gets an empty directory and git neither file. What the machine needs to
 * reach the network at all (its proxy and certificate settings) and who it commits as are carried over from those
 * files, and nothing else; the proxy and certificate variables (`HTTPS_PROXY`, `SSL_CERT_FILE`, `GIT_SSL_CAINFO`)
 * are the caller's and pass as they are.
 *
 * Carried in a file of parity's own as the user's file (`GIT_CONFIG_GLOBAL`), not in `GIT_CONFIG_KEY_n`: a step's
 * `commit` runs with `PLAIN` only (dispatch-git.ts), which keeps that path and drops the variables, so the author
 * would be gone; and a variable wins over the repository's own `.git/config`, where a user file loses to it.
 *
 * What the empty directory does not hide: a `gh` login kept in the system's keychain. For github.com GH_TOKEN comes
 * first, so those calls are the organization's; a `gh` call to another host in this scope can still find the
 * machine's. No single place sees every one (the `parity` steps run `gh` themselves), so it is not refused here.
 */
export function isolated(env: ChildEnv, base: NodeJS.ProcessEnv = process.env): ChildEnv {
  const out: ChildEnv = { ...env };
  // The machine's own `GIT_CONFIG_KEY_n` past the new count are ignored by git, but they are still its settings.
  for (const k of Object.keys(base))
    if (/^GIT_CONFIG_(KEY|VALUE)_\d+$/.test(k) && !(k in env)) out[k] = undefined;
  return {
    ...out,
    GIT_CONFIG_COUNT: String(Number(env.GIT_CONFIG_COUNT) || 0),
    GIT_CONFIG_GLOBAL: keptFile(),
    GIT_CONFIG_SYSTEM: devNull,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ASKPASS: "",
    GIT_TERMINAL_PROMPT: "0",
    GH_CONFIG_DIR: emptyGhDir(),
    GH_PROMPT_DISABLED: "1",
    GH_NO_UPDATE_NOTIFIER: "1",
  };
}

/**
 * What a signed-in child keeps of the machine's git files: how to reach the network, and the commit author. None of
 * these names a program or holds a credential, except a proxy with `user:password@` in its address: that one is left
 * out, so no secret is copied (`HTTPS_PROXY`, the caller's, still passes).
 */
const KEPT =
  /^(http\.(proxy|sslcainfo|sslcapath|sslbackend|proxysslcainfo)|user\.(name|email)|init\.defaultbranch)$/;
let settings: Array<[string, string]> | undefined;
function machineSettings(): Array<[string, string]> {
  if (settings) return settings;
  // The user's and the system's files only, read with none of the variables that would add settings to them.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !/^GIT_(CONFIG|DIR$|WORK_TREE$)/.test(k)),
  );
  const r = spawnSync(
    "git",
    ["config", "--show-scope", "-z", "--get-regexp", "^(http|user|init)\\."],
    {
      cwd: tmpdir(),
      env,
      encoding: "utf8",
      timeout: 5000,
    },
  );
  const fields = (r.stdout ?? "").split("\0");
  settings = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [key = "", ...value] = (fields[i + 1] as string).split("\n");
    if (
      /^(system|global)$/.test(fields[i] as string) &&
      KEPT.test(key) &&
      // With or without a scheme: git takes `user:password@host` too.
      !(key === "http.proxy" && value.join("\n").includes("@"))
    )
      settings.push([key, value.join("\n")]);
  }
  return settings;
}

let kept: { file: string; text: string } | undefined;
/**
 * `machineSettings()` as a git config file, read once per process and written again whenever it no longer holds just
 * that: the launched session and the general chat get it as their user file too, and a `git config --global` they
 * run writes there, which no later call of the hub (another organization's included) may read. Read by the user
 * alone; written to a name of its own and renamed, because steps (and other hub processes) start children at once
 * and none may read half a file.
 */
function keptFile(): string {
  if (kept && readOr(kept.file) === kept.text) return kept.file;
  const dir = join(homedir(), ".config", "parity");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, "git-kept.gitconfig");
  // KEPT has no subsections: every key is `section.name`. A value in quotes takes only these escapes.
  const quote = (v: string) => `"${v.replace(/[\\"]/g, "\\$&").replace(/\n/g, "\\n")}"`;
  const text = machineSettings()
    .map(
      ([k, v]) =>
        `[${k.slice(0, k.indexOf("."))}]\n\t${k.slice(k.indexOf(".") + 1)} = ${quote(v)}\n`,
    )
    .join("");
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}`;
  writeFileSync(tmp, text, { mode: 0o600 });
  renameSync(tmp, file);
  kept = { file, text };
  return file;
}
const readOr = (f: string) => {
  try {
    return readFileSync(f, "utf8");
  } catch {
    return null;
  }
};

/**
 * The directory `gh` reads its settings and logins from, for these calls: one that holds none. Fixed, under the
 * user's own parity directory, so nothing is left behind per process, and no other user of a shared `/tmp` can
 * plant one first. A login written into it by hand is taken out at each call.
 */
function emptyGhDir(): string {
  const dir = join(homedir(), ".config", "parity", "gh-none");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  rmSync(join(dir, "hosts.yml"), { force: true });
  return dir;
}

/** Tests: read the machine's git files again. */
export function forgetMachineSettings() {
  settings = undefined;
  kept = undefined;
}

/**
 * Why the scope's organization cannot reach GitHub right now, or null (no scope: sign-in off, or a credential is
 * there). Asked again at each call: a credential an admin removed in the middle of a run is gone at once.
 */
export function gitAccessError(): string | null {
  const access = scope.getStore()?.();
  return access && "error" in access ? access.error : null;
}

/** Whether a call runs for a signed-in organization's migration (its own GitHub, or none at all). */
export const inGitScope = () => scope.getStore() !== undefined;

/**
 * What `gh` and git print when GitHub refuses the token they were given: revoked, expired, or with too little
 * access. Retrying cannot change that answer, a person has to. GitHub's own words only: a bare `401` can be a
 * store's page in a capture, which says nothing about this credential.
 */
export const REFUSED =
  /Bad credentials|Requires authentication|gh auth login|Invalid username or (password|token)|(Authentication failed|could not read (Username|Password)) for '?https:\/\/([^\s'/]*@)?github\.com/i;
