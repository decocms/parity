/**
 * The command tree, built onto whatever `Command` the caller hands in. `catalog` mounts it at the
 * root; parity mounts the same tree under `parity catalog`, so the two can never drift apart.
 */

import { join } from "node:path";
import { Command } from "commander";
import { type Config, loadConfig } from "./config.ts";
import { extract } from "./extract.ts";
import { load } from "./load.ts";
import { acquireLock, recorder } from "./manifest.ts";
import { nuvemshopClient, nuvemshopTarget, resolveStore } from "./nuvemshop.ts";
import { plan } from "./plan.ts";
import { rollback, rollbackTargets } from "./rollback.ts";
import { transform } from "./transform.ts";
import { catalogRoot, runDir } from "./util.ts";
import { vtexSource } from "./vtex.ts";

export const DESCRIPTION =
  "Import a product catalog from one commerce platform into another (VTEX → Nuvemshop): extract → transform → plan → load → verify, every phase writing files under .parity/catalog/<run>/. Dry run unless --yes; writing needs --store naming the configured store; the token comes only from NUVEMSHOP_ADMIN_TOKEN. Store-specific behaviour lives in catalog.config.json.";

/** See vtex-cms: without `enablePositionalOptions` the root's `--version` shadows a subcommand's. */
export function createProgram(version: string): Command {
  return registerCommands(
    new Command("catalog").description(DESCRIPTION).version(version).enablePositionalOptions(),
  );
}

const int = (v: string) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) throw new Error(`not a non-negative integer: ${v}`);
  return n;
};

type Opts = {
  run: string;
  config?: string;
  sourceHost?: string;
  store?: string;
  yes: boolean;
  rate: number;
  scope: string;
  limit: number;
  perCategory: number;
  maxProducts: number;
  perCollection: number;
  refresh: boolean;
  maxImages: number;
  updateOnly: boolean;
  resume: boolean;
  concurrency: number;
  keepReplaced: boolean;
};

const log = (m: string) => console.error(m);

function configOf(o: Pick<Opts, "config" | "sourceHost">): Config {
  const config = loadConfig(o.config);
  if (o.sourceHost) config.source.host = o.sourceHost;
  return config;
}

function targetOf(config: Config, o: Pick<Opts, "store" | "rate">, write: boolean) {
  const { storeId, token } = resolveStore(config, { store: o.store, write });
  const client = nuvemshopClient({
    storeId,
    token,
    rate: o.rate,
    userAgent: config.source.userAgent,
  });
  return {
    target: nuvemshopTarget(client.call, storeId, config.target.locale),
    stats: client.stats,
  };
}

/** Errors become one line and exit 1; a stack trace helps nobody running a migration. */
function action(fn: (opts: Opts) => Promise<unknown> | unknown) {
  return async (opts: Opts) => {
    try {
      await fn(opts);
    } catch (e) {
      console.error(`catalog: ${e instanceof Error ? e.message : String(e)}`);
      process.exit(1);
    }
  };
}

async function runExtract(o: Opts, config: Config) {
  const source = vtexSource({
    config: config.source,
    cacheDir: join(catalogRoot(), "cache", "vtex"),
    refresh: o.refresh,
  });
  const target = o.scope === "store" ? targetOf(config, o, false).target : undefined;
  const r = await extract(runDir(o.run), source, config, o, log, target);
  console.log(
    `extract: ${r.products} source products (${r.picked} picked), ${source.requests()} requests`,
  );
}

function runTransform(o: Opts, config: Config) {
  const r = transform(runDir(o.run), { run: o.run, config, maxImages: o.maxImages });
  const kinds: Record<string, number> = {};
  for (const d of r.divergences) kinds[d.kind] = (kinds[d.kind] ?? 0) + 1;
  console.log(
    `transform: ${r.sourceProducts} source products → ${r.products.length} products, ${r.categories.length} categories; divergences ${JSON.stringify(kinds)}`,
  );
}

async function runPlan(o: Opts, config: Config) {
  const { target, stats } = targetOf(config, o, false);
  const p = await plan(runDir(o.run), target, config, {
    updateOnly: o.updateOnly || o.scope === "store",
    rate: o.rate,
  });
  console.log(
    `plan: ${JSON.stringify(p.summary)} (${stats.requests} requests) → ${join(runDir(o.run), "plan.json")}`,
  );
}

async function runLoad(o: Opts, config: Config) {
  const dir = runDir(o.run);
  const updateOnly = o.updateOnly || o.scope === "store";
  const opts = { ...o, dryRun: !o.yes, updateOnly, log };
  if (!o.yes) {
    const r = await load(dir, undefined, config, opts, () => {});
    console.log(
      `load (dry run — nothing written; pass --yes --store <id> to write): ${JSON.stringify(r.tally)}`,
    );
    return;
  }
  const { target, stats } = targetOf(config, o, true);
  const release = acquireLock(target.storeId, o.run);
  try {
    const t0 = Date.now();
    const r = await load(dir, target, config, opts, recorder(dir, o.run, target.storeId));
    console.log(
      `load: ${JSON.stringify(r.tally)} failures ${JSON.stringify(r.failures)} requests=${stats.requests} 429=${stats.r429} throttleSleeps=${stats.throttleSleeps} ${Math.round((Date.now() - t0) / 1000)}s`,
    );
    if (Object.keys(r.failures).length) process.exitCode = 1;
  } finally {
    release();
  }
}

function withCommon(cmd: Command): Command {
  return cmd
    .requiredOption(
      "--run <id>",
      "Run id: the directory under .parity/catalog/ this run reads and writes",
    )
    .option("--config <file>", "Config file (default: ./catalog.config.json when present)");
}
const withExtract = (cmd: Command) =>
  cmd
    .option("--limit <n>", "Category scope: max products", int, 300)
    .option("--per-category <n>", "Scope all: products per leaf category", int, 30)
    .option("--max-products <n>", "Scope all: total cap", int, 8000)
    .option("--per-collection <n>", "Scope collections: products per collection", int, 30)
    .option("--refresh", "Ignore cached source responses", false)
    .option("--source-host <url>", "Overrides source.host");
const withStore = (cmd: Command) =>
  cmd
    .option(
      "--store <id>",
      "Target store id; required to write, must equal NUVEMSHOP_STORE_ID / target.storeId",
    )
    .option("--rate <n>", "Target requests per second", int, 4);
const withLoad = (cmd: Command) =>
  cmd
    .option("--yes", "Actually write. Without it, load is a dry run.", false)
    .option("--resume", "Skip what this run's manifest already records as done", false)
    .option(
      "--concurrency <n>",
      "Products in flight (creates are slow: the target fetches images)",
      int,
      8,
    )
    .option(
      "--keep-replaced",
      "Do not delete per-colour products a grouped product replaces",
      false,
    )
    .option("--update-only", "Never create; only update products already in the store", false);
const SCOPE = "Category URL path (e.g. men/shirts) | all | collections | store";

export function registerCommands(cmd: Command): Command {
  return cmd
    .addCommand(
      withExtract(withCommon(new Command("extract")))
        .description(
          "Read the source catalog (public VTEX search, no auth) into source/. --scope is a category URL path, `all` (stratified sample of the whole tree), `collections`, or `store` (exactly the models already on the target store). Colour siblings of every picked model are always pulled in, sold-out ones included. Responses are cached under .parity/catalog/cache/ for source.cacheTtlHours.",
        )
        .requiredOption("--scope <scope>", SCOPE)
        .option("--store <id>", "Scope store: target store id (must equal the configured one)")
        .option("--rate <n>", "Scope store: target requests per second", int, 4)
        .action(action((o) => runExtract(o, configOf(o)))),
    )
    .addCommand(
      withCommon(new Command("transform"))
        .description(
          "Map source/ to the target model in model/: colour products grouped into one product (variants = attributes from source.variantAttributes), categories by majority of siblings, descriptions built from specs when the source one only repeats the name. Pure and offline; divergences.jsonl lists every rule that changed or dropped something.",
        )
        .option(
          "--max-images <n>",
          "Images per product (the target fetches each synchronously)",
          int,
          100,
        )
        .action(action((o) => runTransform(o, configOf(o)))),
    )
    .addCommand(
      withStore(withCommon(new Command("plan")))
        .description(
          "Compare model/ with the target store (read-only) and write plan.json: per category create/update/skip with its effective handle (store-unique, collisions prefixed), per product create/update/skip/cleanup/attach. Also writes catalog-aliases.json, redirects.json and, for collections, collections-map.json.",
        )
        .option(
          "--update-only",
          "Plan no creates: products missing from the store are `missing`",
          false,
        )
        .action(action((o) => runPlan(o, configOf(o)))),
    )
    .addCommand(
      withLoad(withStore(withCommon(new Command("load"))))
        .description(
          "Apply plan.json to the store. Dry run unless --yes, and --yes needs --store <id> equal to the configured store. Every write lands in manifest.jsonl as it happens; one load per store at a time.",
        )
        .action(action((o) => runLoad(o, configOf(o)))),
    )
    .addCommand(
      withLoad(withStore(withExtract(withCommon(new Command("import")))))
        .description("extract → transform → plan → load in one go. load is a dry run unless --yes.")
        .requiredOption("--scope <scope>", SCOPE)
        .option("--max-images <n>", "Images per product", int, 100)
        .action(
          action(async (o) => {
            const config = configOf(o);
            await runExtract(o, config);
            runTransform(o, config);
            await runPlan(o, config);
            await runLoad(o, config);
          }),
        ),
    )
    .addCommand(
      withStore(withCommon(new Command("rollback")))
        .description(
          "Delete what this run created (per its manifest) and nothing else, newest first. Updated or reused items are left alone. Lists what it would delete unless --yes; --yes needs --store.",
        )
        .option("--yes", "Actually delete", false)
        .action(
          action(async (o) => {
            const dir = runDir(o.run);
            const config = configOf(o);
            if (!o.yes) {
              const todo = rollbackTargets(dir);
              for (const r of todo) console.log(`[dry] delete ${r.type} ${r.id} ${r.key}`);
              console.log(
                `rollback (dry run): ${todo.length} items; pass --yes --store <id> to delete`,
              );
              return;
            }
            const { target } = targetOf(config, o, true);
            const release = acquireLock(target.storeId, o.run);
            try {
              const r = await rollback(dir, target, recorder(dir, o.run, target.storeId), log);
              console.log(`rollback: deleted ${r.deleted}/${r.of}`);
              if (r.deleted < r.of) process.exitCode = 1;
            } finally {
              release();
            }
          }),
        ),
    );
}
