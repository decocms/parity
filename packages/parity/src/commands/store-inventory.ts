import { inventoryView, outcomeOf } from "../hub/inventory-step.ts";
import { type AppsView, appsView, appsViewOf, notCoveredLine } from "../migrate/app-decisions.ts";
import { type CrawlDeps, type CrawlResult, crawlInventory } from "../migrate/inventory-crawl.ts";
import {
  INVENTORY_FILE,
  type Inventory,
  type InventoryProgress,
  loadInventory,
  saveInventory,
} from "../migrate/inventory.ts";
import { resolveRoutesScope } from "../scope/routes.ts";

/**
 * `parity inventory` with no `--kind`: the store's inventory (#1066), every route grouped into templates
 * by the sections it renders, written to `<dir>/inventory.json`; with `--progress`, how much of each
 * template the plan says is migrated. The crawl is `migrate/inventory-crawl.ts`, the figures
 * `migrate/inventory.ts`.
 *
 * Exit (crawl): 0 complete, 1 partial (a bound stopped it), 2 nothing read or bad input.
 * Exit (progress): 0 measured, 2 not measured (no inventory, no plan): never a 0% or a 100%.
 */
export interface StoreInventoryFlags {
  prod?: string;
  dir?: string;
  json?: boolean;
  progress?: boolean;
  maxTime?: string;
  concurrency?: string;
  delay?: string;
  sample?: string;
  maxPages?: string;
}

export interface StoreInventoryDeps {
  crawl?: (o: Parameters<typeof crawlInventory>[0], d?: CrawlDeps) => Promise<CrawlResult>;
  log?: (s: string) => void;
}

const num = (v: string | undefined, name: string): number | undefined | { error: string } => {
  if (v === undefined) return undefined;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : { error: `${name} takes a number ≥ 0, not "${v}"` };
};

export async function storeInventoryCommand(
  flags: StoreInventoryFlags,
  deps: StoreInventoryDeps = {},
): Promise<number> {
  const log = deps.log ?? ((s: string) => console.log(s));
  const dir = flags.dir ?? ".parity";
  const fail = (message: string) => {
    log(
      flags.json ? JSON.stringify({ ok: false, exit: 2, error: message }) : `inventory: ${message}`,
    );
    return 2;
  };
  if (flags.progress) {
    const { inventory, progress, apps } = inventoryView(dir);
    const exit = progress.measured ? 0 : 2;
    if (flags.json) log(JSON.stringify({ ok: exit === 0, exit, progress, apps }));
    else log([describeProgress(progress, inventory), ...describeApps(apps)].join("\n"));
    return exit;
  }

  const prod = flags.prod ?? loadInventory(dir)?.prod;
  if (!prod) return fail("pass --prod <url> (or --kind plp|pdp for one page's anatomy)");
  const bounds: Record<string, number> = {};
  for (const [flag, key, scale] of [
    ["maxTime", "maxMs", 1000],
    ["concurrency", "concurrency", 1],
    ["delay", "delayMs", 1],
    ["sample", "sample", 1],
    ["maxPages", "maxPages", 1],
  ] as const) {
    const v = num(flags[flag], `--${flag.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`);
    if (typeof v === "object") return fail(v.error);
    if (v !== undefined) bounds[key] = v * scale;
  }
  const routes = resolveRoutesScope(dir);
  if (routes.state === "invalid") return fail(`routes.json cannot be read: ${routes.reason}`);
  const r = await (deps.crawl ?? crawlInventory)({
    prod,
    bounds,
    scope: routes.state === "valid" ? routes.scope : null,
  });
  if (!r.ok) {
    if (flags.json)
      log(JSON.stringify({ ok: false, exit: 2, error: r.error, inventory: r.inventory }));
    else {
      if (r.inventory) log(describeInventory(r.inventory));
      log(
        `inventory: ${r.error}. Nothing written: an empty inventory is not "nothing to migrate".`,
      );
    }
    return 2;
  }
  saveInventory(dir, r.inventory);
  const exit = r.inventory.partial ? 1 : 0;
  const apps = appsView(dir, r.inventory);
  if (flags.json)
    log(
      JSON.stringify({
        ok: true,
        exit,
        file: `${dir}/${INVENTORY_FILE}`,
        inventory: r.inventory,
        apps,
      }),
    );
  else log(`${describeInventory(r.inventory, apps)}\nwrote ${dir}/${INVENTORY_FILE}`);
  return exit;
}

/**
 * The apps and their decisions. A block tree nobody read is said as such: "apps: not read", never a store
 * with no apps (a VTEX IO store is mostly apps, and an empty list there would read as nothing to decide).
 */
export function describeApps(v: AppsView): string[] {
  if (v.state === "no-inventory") return [];
  const out: string[] = [];
  if (v.state === "not-read") out.push(`apps: block tree NOT READ — ${v.why}`);
  if (!v.apps.length) {
    if (v.state === "read") out.push("apps 0: the block tree was read and names no app");
    return out;
  }
  out.push(
    `apps ${v.apps.length}${v.state === "not-read" ? " (from the hosts the pages load, only)" : ""}${v.undecided.length ? `, ${v.undecided.length} undecided` : ""}:`,
  );
  for (const a of v.apps)
    out.push(
      `  ${a.id}  ${a.kind}  ${a.decision ?? "UNDECIDED"}${a.by === "suggested" ? " (suggested)" : a.by === "delegated" ? " (delegated)" : ""}  in ${a.sections.length} sections, ${a.pages.length ? `on ${a.pages.join(", ")}` : "no page"} — ${a.why}${a.how ? `; how: ${a.how}` : ""}`,
    );
  return out;
}

export function describeInventory(inv: Inventory, apps?: AppsView): string {
  const out: string[] = [];
  const o = outcomeOf(inv);
  out.push(
    `inventory of ${inv.prod}: ${o.status}${inv.platform ? ` (${inv.platform} markup)` : ""}`,
  );
  if (inv.partial)
    out.push(`  PARTIAL: ${inv.partial.reason} stopped it, ${inv.partial.left} requests left`);
  const by = (s: string) => inv.routes.filter((r) => r.found.includes(s as never)).length;
  out.push(
    `routes ${inv.routesTotal}: sitemap ${by("sitemap")} (${inv.sitemaps.read} of ${inv.sitemaps.found} sitemaps read), nav ${by("nav")}, crawl ${by("crawl")}, platform ${by("platform")}${inv.outOfScope ? ` · ${inv.outOfScope} out of the route scope` : ""}`,
  );
  out.push(
    `kinds: ${Object.entries(inv.kinds)
      .map(([k, v]) => `${k} ${v.read} read of ${v.routes}`)
      .join(" · ")}`,
  );
  out.push(`templates ${inv.templates.length}:`);
  for (const t of inv.templates)
    out.push(
      `  ${t.id}  ${t.count} read (of ${t.of.routes} ${t.kind} routes)  ${t.sections.join(" > ")}${t.viewportOnly.length ? `  [one viewport: ${t.viewportOnly.join(", ")}]` : ""}  e.g. ${t.examples.join(", ")}`,
    );
  const shared = inv.sections.filter((s) => s.repeats > 1);
  out.push(
    `sections ${inv.sections.length}${shared.length ? `; in several templates: ${shared.map((s) => `${s.id} (${s.repeats})`).join(", ")}` : ""}`,
  );
  out.push(...describeApps(apps ?? appsViewOf(inv)));
  if (inv.attention.length) {
    out.push(`to look at ${inv.attention.length} (every one: --json):`);
    const byType = new Map<string, typeof inv.attention>();
    for (const a of inv.attention) byType.set(a.type, [...(byType.get(a.type) ?? []), a]);
    for (const [type, items] of byType) {
      out.push(`  ${type} ${items.length}`);
      for (const a of items.slice(0, 3)) out.push(`    ${a.path}  ${a.detail}`);
      if (items.length > 3) out.push(`    … ${items.length - 3} more`);
    }
  }
  return out.join("\n");
}

export function describeProgress(p: InventoryProgress, inv: Inventory | null): string {
  const pct = (n: number | null) => (n === null ? "not measured" : `${n}%`);
  const out: string[] = [];
  out.push(
    `store: ${pct(p.store.pct)} migrated (${p.store.measuredTemplates} of ${p.store.templates} templates measured; ${p.store.weighting})${p.why ? ` — ${p.why}` : ""}`,
  );
  if (p.inventory?.partial)
    out.push(
      `  the inventory is PARTIAL: ${p.inventory.partial.reason}, ${p.inventory.partial.left} requests left`,
    );
  for (const t of p.templates) {
    const score = t.score
      ? ` · parity ${t.score.value ?? "inconclusive"} (${t.score.page})`
      : " · parity not measured";
    const uncovered = t.notCovered?.length ? ` · ${notCoveredLine(t.notCovered)}` : "";
    out.push(
      `  ${t.id}  ${pct(t.pct)}  ${t.migrated}/${t.sections} migrated, ${t.pending} pending${t.leftOut.length ? `, ${t.leftOut.length} left out` : ""}${score}${uncovered}${t.covered ? "" : "  OPEN: no plan page"}`,
    );
    for (const l of t.leftOut) out.push(`      left out: ${l.section} (${l.status}): ${l.reason}`);
    if (t.unplanned.length) out.push(`      no plan row: ${t.unplanned.join(", ")}`);
  }
  if (p.uncovered.length) out.push(`open: the plan covers no page of ${p.uncovered.join(", ")}`);
  if (p.stale.length) out.push(`plan rows with no section in the inventory: ${p.stale.join(", ")}`);
  if (!inv) out.push("no inventory.json: run `parity inventory --prod <url>` first");
  return out.join("\n");
}
