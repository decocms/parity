import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { LocalSource, RemoteSource } from "./hub-migration.ts";

/**
 * Which migrations a hub serves, from `--dir` flags and/or `~/.config/parity/hub.json`:
 *
 *   [{ "id": "acme", "name": "Acme", "dir": "/work/acme/target/.parity", "candUrl": "http://localhost:4311" },
 *    { "id": "sandbox-2", "name": "Store B (sandbox)", "url": "https://hub.example.net", "token": "…" }]
 *
 * A remote's `token` is a credential for ANOTHER hub; it lives in this file (mode 0600 is the
 * user's job) and is only ever sent to that hub by the server.
 *
 * `orgId` on an entry is its owner, for a hub where people sign in (docs/hub.md).
 */
export const DEFAULT_CONFIG = join(homedir(), ".config", "parity", "hub.json");

/** Whose migration `dir` is where people sign in (`orgId`, when an owner is recorded); null = no sign-in, as far as this machine says. */
export function signedInOwner(dir: string, config = DEFAULT_CONFIG): { orgId?: string } | null {
  const real = (p: string) => (existsSync(p) ? realpathSync(p) : p);
  // An unreadable file throws: whose migration this is cannot be told, and the operator's account is not the guess.
  const entry = (existsSync(config) ? loadHubConfig(config) : []).find((m) => "dir" in m && real(m.dir) === real(dir));
  if (!entry?.orgId && !process.env.PARITY_HUB_SIGN_IN_ORG?.trim()) return null;
  return { orgId: entry?.orgId };
}

export const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40) || "migration";

export function loadHubConfig(file: string): Array<LocalSource | RemoteSource> {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    throw new Error(`cannot read ${file}: ${(e as Error).message}`);
  }
  if (!Array.isArray(raw)) throw new Error(`${file} must be a JSON array of migrations`);
  return raw.map((e, i) => {
    const o = (e ?? {}) as Record<string, unknown>;
    const str = (k: string) => (typeof o[k] === "string" && o[k] ? (o[k] as string) : undefined);
    const id = str("id");
    if (!id) throw new Error(`${file}: entry ${i} has no "id"`);
    const common = { ...(o.archived === true ? { archived: true } : {}), ...(str("orgId") ? { orgId: str("orgId") } : {}) };
    if (str("url")) return { id, name: str("name"), url: str("url") as string, token: str("token"), ...common };
    if (!str("dir")) throw new Error(`${file}: "${id}" needs a "dir" (local) or a "url" (remote hub)`);
    return {
      id,
      name: str("name"),
      dir: resolve(str("dir") as string),
      output: str("output"),
      prodUrl: str("prodUrl"),
      candUrl: str("candUrl"),
      ...common,
    };
  });
}

/**
 * `--dir` values, each `path` or `name=path`. One bare path is THE migration (`default`, served
 * unscoped); several get ids from the name, else from the repo directory above `.parity`.
 */
export function sourcesFromDirs(dirs: string[]): LocalSource[] {
  const only = dirs.length === 1;
  const seen = new Set<string>();
  return dirs.map((d) => {
    const eq = d.indexOf("=");
    const named = eq > 0 && !d.slice(0, eq).includes("/");
    const dir = resolve(named ? d.slice(eq + 1) : d);
    const label = named ? d.slice(0, eq) : basename(dir) === ".parity" ? basename(dirname(dir)) : basename(dir);
    let id = only && !named ? "default" : slug(label);
    for (let n = 2; seen.has(id); n++) id = `${slug(label)}-${n}`;
    seen.add(id);
    return { id, name: named || !only ? label : undefined, dir };
  });
}

/** Explicit `--config`, else the default file when no `--dir` was given, plus every `--dir`. */
export function resolveSources(opts: { dirs: string[]; config?: string }): Array<LocalSource | RemoteSource> {
  const out: Array<LocalSource | RemoteSource> = [];
  const file = opts.config ?? (opts.dirs.length === 0 && existsSync(DEFAULT_CONFIG) ? DEFAULT_CONFIG : undefined);
  if (file) out.push(...loadHubConfig(file));
  // Nothing asked for: the current directory's `.parity` when there is one. A first hub has neither, and
  // starts empty: its first migration comes from the form. An empty `--config` is that same answer.
  const here = !opts.dirs.length && !out.length && !opts.config && existsSync(".parity") ? [".parity"] : opts.dirs;
  out.push(...sourcesFromDirs(here));
  // Mixing sources must not leave a lone "default" among others.
  if (out.length > 1) return out.map((s) => (s.id === "default" ? { ...s, id: "main" } : s));
  return out;
}
