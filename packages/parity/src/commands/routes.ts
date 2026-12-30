import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import chalk from "chalk";
import { type RoutesPreview, type RoutesScope, previewRoutes, resolveRoutesScope, writeRoutesScope } from "../scope/routes.ts";
import { collectTouchedRoutes } from "./plan-audit.ts";

/**
 * What the hub and `routes show --preview` display: the plan's pages and every route a run,
 * sweep or card already touched, split by what the list keeps. The preview is what lets an
 * owner see a pattern's reach BEFORE saving it.
 */
export function routesPreviewFor(dir: string, scope: RoutesScope): RoutesPreview {
  let planPaths: string[] = [];
  try {
    const plan = JSON.parse(readFileSync(join(dir, "migration-plan.json"), "utf8")) as { pages?: { path?: string }[] };
    planPaths = (plan.pages ?? []).flatMap((p) => (typeof p.path === "string" ? [p.path] : []));
  } catch {
    /* no plan yet: the plan side of the preview is empty, not an error */
  }
  const t = collectTouchedRoutes(dir);
  return previewRoutes(scope, planPaths, [...t.events, ...t.sweeps, ...t.cards]);
}

/** The allow-list as the hub shows it (`GET /api/routes`, ROUTES_SCOPE). `state: invalid` carries the reason, never a scope. */
export function routesScopeView(dir: string) {
  const r = resolveRoutesScope(dir);
  return {
    state: r.state,
    ...(r.state === "valid" ? { scope: r.scope, preview: routesPreviewFor(dir, r.scope) } : {}),
    ...(r.state === "invalid" ? { reason: r.reason } : {}),
  };
}

const by = () => process.env.PARITY_AGENT || "cli";
const list = (s?: string) => (s ?? "").split(",").map((x) => x.trim()).filter(Boolean);

export interface RoutesShowOptions {
  dir: string;
  json?: boolean;
  preview?: boolean;
}

/** Exit: 0 shown (including "no routes.json = unscoped") · 2 the file is invalid. */
export function routesShowCommand(opts: RoutesShowOptions): number {
  const r = resolveRoutesScope(opts.dir);
  if (r.state === "invalid") {
    console.error(chalk.red(`  ✖ ${r.file} is invalid: ${r.reason}`));
    return 2;
  }
  const preview = r.state === "valid" && opts.preview ? routesPreviewFor(opts.dir, r.scope) : undefined;
  if (opts.json) {
    console.log(JSON.stringify({ state: r.state, ...(r.state === "valid" ? { scope: r.scope } : {}), ...(preview ? { preview } : {}) }));
    return 0;
  }
  if (r.state === "none") {
    console.log(`  no ${join(opts.dir, "routes.json")} — unscoped: every command, check and agent looks at the whole site.`);
    return 0;
  }
  console.log(chalk.bold(`  routes scope (${r.file})`));
  console.log(`  allow: ${r.scope.allow.join(", ")}`);
  console.log(`  deny:  ${r.scope.deny.join(", ") || "—"}`);
  if (r.scope.updatedBy) console.log(chalk.dim(`  updated by ${r.scope.updatedBy}${r.scope.updatedAt ? ` at ${r.scope.updatedAt}` : ""}`));
  if (preview) {
    for (const k of ["plan", "seen"] as const) {
      console.log(`  ${k}: ${preview[k].in.length} in · ${preview[k].out.length} out`);
      for (const p of preview[k].out.slice(0, 20)) console.log(chalk.dim(`    out  ${p}`));
    }
  }
  return 0;
}

export interface RoutesEditOptions {
  dir: string;
  allow?: string;
  deny?: string;
  pattern?: string;
  asDeny?: boolean;
  by?: string;
}

function current(dir: string) {
  const r = resolveRoutesScope(dir);
  if (r.state === "invalid") throw new Error(`${r.file} is invalid: ${r.reason}`);
  return r.state === "valid" ? { allow: r.scope.allow, deny: r.scope.deny } : { allow: [] as string[], deny: [] as string[] };
}

function apply(opts: RoutesEditOptions, next: () => { allow: string[]; deny: string[] }): number {
  try {
    const scope = writeRoutesScope(opts.dir, next(), opts.by ?? by());
    console.log(`  allow: ${scope.allow.join(", ")}\n  deny:  ${scope.deny.join(", ") || "—"}`);
    return 0;
  } catch (e) {
    console.error(chalk.red(`  ✖ ${(e as Error).message}`));
    return 2;
  }
}

/** `routes set --allow a,b [--deny c]` replaces both lists. An empty --allow is refused, never stored. */
export const routesSetCommand = (opts: RoutesEditOptions) =>
  apply(opts, () => ({ allow: list(opts.allow), deny: list(opts.deny) }));

export const routesAddCommand = (opts: RoutesEditOptions) =>
  apply(opts, () => {
    const c = current(opts.dir);
    const p = opts.pattern ?? "";
    return opts.asDeny ? { allow: c.allow, deny: [...c.deny, p] } : { allow: [...c.allow, p], deny: c.deny };
  });

export const routesRemoveCommand = (opts: RoutesEditOptions) =>
  apply(opts, () => {
    const c = current(opts.dir);
    const p = opts.pattern ?? "";
    if (!existsSync(join(opts.dir, "routes.json"))) throw new Error("there is no routes.json to remove from");
    if (![...c.allow, ...c.deny].includes(p)) throw new Error(`${p} is not in the list`);
    return { allow: c.allow.filter((x) => x !== p), deny: c.deny.filter((x) => x !== p) };
  });
