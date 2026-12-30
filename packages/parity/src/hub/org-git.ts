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
import { createHash } from "node:crypto";
import { type ChildEnv, toolsEnv } from "../server/org-tools.ts";

/** The organization's GitHub token, or why there is none. */
export type GitAccess = { token: string } | { error: string };

/**
 * Asked at each call, never kept: a loop runs for hours, and a credential the organization replaced or removed
 * must stop being used at once. Lazy too: a request's scope is set before anyone knows if it will reach GitHub.
 */
const scope = new AsyncLocalStorage<() => GitAccess>();

export function withGitAccess<T>(access: (() => GitAccess) | undefined, f: () => T): T {
  if (!access) return f();
  return scope.run(access, f);
}

/** Whose answer a cached GitHub read is: one organization's must not be served to another. "" outside a scope. */
export function gitScopeKey(): string {
  const access = scope.getStore()?.();
  if (!access) return "";
  return "error" in access
    ? "none:"
    : `${createHash("sha256").update(access.token).digest("hex").slice(0, 16)}:`;
}

export class NoGitAccess extends Error {}

/**
 * The environment of a hub `git`/`gh` child: `base` as the caller built it, unless this is a signed-in
 * organization's migration. Then every way to the machine's logins is taken out (`toolsEnv`) and the token
 * goes in; `token: false` = the call may not carry it (git settings the agent could have planted would read it).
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
  // The machine's own `GIT_CONFIG_KEY_n` past the new count are ignored by git, but they are still its settings.
  for (const k of Object.keys(env)) if (/^GIT_CONFIG_(KEY|VALUE)_\d+$/.test(k)) delete env[k];
  for (const [k, v] of Object.entries(toolsEnv(given))) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return env;
}
