import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { emitEvent } from "../events.ts";

/**
 * The fixed route allow-list of a migration (`<dir>/.parity/routes.json`).
 *
 * Why a file of its own and not a key in migration.json: the orchestrator rewrites
 * migration.json whole once per dispatch cycle, which would silently drop an edit made
 * from the hub. Why opt-in: a migration that never declared a boundary keeps today's
 * behaviour; one that did gets enforcement everywhere, from this one reader.
 *
 * Paths are PRODUCTION paths — how the owner thinks about the site. A `pagePairs` entry
 * is in scope when its prod path is; the cand side follows the pair.
 */
const RoutesScopeSchema = z.object({
  allow: z.array(z.string().min(1)).min(1, "allow is empty: an empty list is never read as 'everything' or 'nothing'"),
  deny: z.array(z.string().min(1)).default([]),
  updatedBy: z.string().optional(),
  updatedAt: z.string().optional(),
});
export type RoutesScope = z.infer<typeof RoutesScopeSchema>;

const ROUTES_FILE = "routes.json";

export type RoutesResolution =
  | { state: "none" }
  | { state: "valid"; scope: RoutesScope; file: string }
  | { state: "invalid"; reason: string; file: string };

const PATTERN = /^\/[^\s?#]*$/;

/** Path of a URL or path: no origin, query, hash or trailing slash (root stays `/`). */
function normalizeScopePath(input: string): string {
  let p = input.trim();
  if (/^https?:\/\//i.test(p)) {
    try {
      p = new URL(p).pathname;
    } catch {
      return "";
    }
  }
  p = p.split(/[?#]/, 1)[0] ?? "";
  if (!p.startsWith("/")) p = `/${p}`;
  p = p.replace(/\/{2,}/g, "/");
  return p.length > 1 ? p.replace(/\/+$/, "") : p;
}

const regexCache = new Map<string, RegExp>();
function patternRegex(pattern: string): RegExp {
  let re = regexCache.get(pattern);
  if (re) return re;
  const p = normalizeScopePath(pattern);
  // `/x/**` is the subtree INCLUDING `/x` itself; `*` is one segment; a bare `/x` is exact.
  const body = p
    .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    .split("**")
    .map((seg) => seg.replace(/\*/g, "[^/]*"))
    .join("\uE000")
    .replace(/\/\uE000$/, "(?:/.*)?")
    .replace(/\uE000/g, ".*");
  re = new RegExp(`^${body}$`);
  regexCache.set(pattern, re);
  return re;
}

const matchesPattern = (pattern: string, path: string) => patternRegex(pattern).test(normalizeScopePath(path));

/** Deny beats allow. A path that does not parse is out: never guess it in. */
export function inScope(pathOrUrl: string, scope: RoutesScope): boolean {
  const p = normalizeScopePath(pathOrUrl);
  if (!p) return false;
  if (scope.deny.some((d) => matchesPattern(d, p))) return false;
  return scope.allow.some((a) => matchesPattern(a, p));
}

/**
 * The count of `dropped` is what callers print AND what makes a check say "nothing
 * compared" — never print "0 out of scope" next to a verdict that does not depend on it.
 */
export function filterInScope<T>(items: T[], scope: RoutesScope | null | undefined, pathOf: (t: T) => string) {
  if (!scope) return { kept: items, dropped: [] as T[] };
  const kept: T[] = [];
  const dropped: T[] = [];
  for (const it of items) (inScope(pathOf(it), scope) ? kept : dropped).push(it);
  return { kept, dropped };
}

/**
 * The list only fences areas off (`allow` has `/**`, `deny` carves holes). Click-driven flows can
 * then keep running: where they wander is bounded by the final-URL guard (`withRouteScope`), not
 * by dropping them. With a narrower list they cannot be bounded and only the home flow stays.
 */
export const allowsEverything = (scope: RoutesScope) => scope.allow.some((a) => normalizeScopePath(a) === "/**" || a === "/**");

/** Read-only resolution. `none` only when the file does not exist. */
export function resolveRoutesScope(dir: string): RoutesResolution {
  const file = join(dir, ROUTES_FILE);
  if (!existsSync(file)) return { state: "none" };
  try {
    const parsed = RoutesScopeSchema.safeParse(JSON.parse(readFileSync(file, "utf8")));
    if (!parsed.success) {
      return { state: "invalid", file, reason: parsed.error.issues.map((i) => i.message).join("; ") };
    }
    const bad = [...parsed.data.allow, ...parsed.data.deny].filter((p) => !PATTERN.test(p));
    if (bad.length) return { state: "invalid", file, reason: `patterns must start with "/" and carry no query: ${bad.join(", ")}` };
    return { state: "valid", scope: parsed.data, file };
  } catch (e) {
    return { state: "invalid", file, reason: `not valid JSON: ${(e as Error).message}` };
  }
}

class RoutesScopeError extends Error {
  constructor(
    readonly file: string,
    readonly reason: string,
  ) {
    super(`${file} is invalid: ${reason}. Fix it (parity routes show) or remove the file to run unscoped.`);
  }
}

/** The scope to enforce, or `null` when the migration never declared one. Throws on an invalid file. */
export function loadRoutesScope(dir: string | undefined): RoutesScope | null {
  if (!dir) return null;
  const r = resolveRoutesScope(dir);
  if (r.state === "invalid") throw new RoutesScopeError(r.file, r.reason);
  return r.state === "valid" ? r.scope : null;
}

/**
 * Where a command finds the scope: an explicit `--routes <file|dir>`, else the migration's
 * `.parity` (explicit `--dir`, else the cwd's). Returns the DIRECTORY holding routes.json.
 */
function routesDirFor(opts: { routes?: string; dir?: string } = {}): string | undefined {
  if (opts.routes) return opts.routes.endsWith(".json") ? dirname(opts.routes) : opts.routes;
  const cand = opts.dir ?? ".parity";
  return existsSync(join(cand, ROUTES_FILE)) ? cand : undefined;
}

/** The single write path (CLI and hub): validates, writes atomically, logs `routes-changed {by, from, to}`. */
export function writeRoutesScope(dir: string, next: { allow: string[]; deny?: string[] }, by: string): RoutesScope {
  const scope = RoutesScopeSchema.parse({
    allow: [...new Set(next.allow.map((s) => s.trim()).filter(Boolean))],
    deny: [...new Set((next.deny ?? []).map((s) => s.trim()).filter(Boolean))],
    updatedBy: by,
    updatedAt: new Date().toISOString(),
  });
  const bad = [...scope.allow, ...scope.deny].filter((p) => !PATTERN.test(p));
  if (bad.length) throw new Error(`patterns must start with "/" and carry no query: ${bad.join(", ")}`);
  const before = resolveRoutesScope(dir);
  const from = before.state === "valid" ? { allow: before.scope.allow, deny: before.scope.deny } : null;
  mkdirSync(dir, { recursive: true });
  const file = join(dir, ROUTES_FILE);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(scope, null, 2)}\n`);
  renameSync(tmp, file);
  emitEvent(dir, "routes-changed", { by, from, to: { allow: scope.allow, deny: scope.deny } });
  return scope;
}

export interface RoutesPreview {
  plan: { in: string[]; out: string[] };
  seen: { in: string[]; out: string[] };
}

/** What a list would keep and drop, for the hub and `parity routes show --preview`. */
export function previewRoutes(scope: RoutesScope, planPaths: string[], seenPaths: string[]): RoutesPreview {
  const split = (xs: string[]) => {
    const { kept, dropped } = filterInScope([...new Set(xs.map(normalizeScopePath))], scope, (p) => p);
    return { in: kept, out: dropped };
  };
  return { plan: split(planPaths), seen: split(seenPaths) };
}

/** For CLI entry points: the scope to enforce, or exit 2 with the reason when the file is invalid. */
export function scopeOrExit(opts: { routes?: string; dir?: string } = {}): RoutesScope | null {
  try {
    return loadRoutesScope(routesDirFor(opts));
  } catch (e) {
    if (e instanceof RoutesScopeError) {
      console.error(`\n  ✖ ${e.message}\n`);
      process.exit(2);
    }
    throw e;
  }
}

/**
 * Narrow a command's path list to the scope. Dropped paths are said out loud; an empty
 * result stops the command (exit 2) — a run that compared nothing must not look like a pass.
 */
export function scopePathsOrExit(paths: string[], scope: RoutesScope | null, what: string): string[] {
  if (!scope) return paths;
  const { kept, dropped } = filterInScope(paths, scope, (p) => p);
  if (dropped.length) console.error(`  routes scope: ${dropped.length} ${what} outside routes.json skipped`);
  if (kept.length === 0) {
    console.error(`\n  ✖ every ${what} is outside routes.json: nothing to do (this is not a pass)\n`);
    process.exit(2);
  }
  return kept;
}
