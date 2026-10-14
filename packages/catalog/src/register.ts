/**
 * The command tree, built onto whatever `Command` the caller hands in. `catalog` mounts it at the
 * root; parity mounts the same tree under `parity catalog`, so the two can never drift apart.
 */

import { join } from "node:path";
import { Command } from "commander";
import { type Config, loadConfig } from "./config.ts";
import { extract } from "./extract.ts";
import { transform } from "./transform.ts";
import { catalogRoot, runDir } from "./util.ts";
import { vtexSource } from "./vtex.ts";

export const DESCRIPTION =
  "Import a product catalog from one commerce platform into another (VTEX → Nuvemshop): extract → transform → plan → load → verify, every phase writing files under .parity/catalog/<run>/. Store-specific behaviour lives in catalog.config.json.";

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

type Common = { run: string; config?: string };

function common(cmd: Command): Command {
  return cmd
    .requiredOption(
      "--run <id>",
      "Run id: the directory under .parity/catalog/ this run reads and writes",
    )
    .option("--config <file>", "Config file (default: ./catalog.config.json when present)");
}

function configOf(o: Common & { sourceHost?: string }): Config {
  const config = loadConfig(o.config);
  if (o.sourceHost) config.source.host = o.sourceHost;
  return config;
}

/** Errors become one red line and exit 1; a stack trace helps nobody running a migration. */
function action<T>(fn: (opts: T) => Promise<unknown> | unknown) {
  return async (opts: T) => {
    try {
      await fn(opts);
    } catch (e) {
      console.error(`catalog: ${e instanceof Error ? e.message : String(e)}`);
      process.exit(1);
    }
  };
}

type ExtractOpts = Common & {
  scope: string;
  limit: number;
  perCategory: number;
  maxProducts: number;
  perCollection: number;
  refresh: boolean;
  sourceHost?: string;
};

export function registerCommands(cmd: Command): Command {
  return cmd
    .addCommand(
      common(new Command("extract"))
        .description(
          "Read the source catalog (public VTEX search, no auth) into source/. --scope is a category URL path (e.g. men/shirts), `all` (stratified sample of the whole tree) or `collections`. Colour siblings of every picked model are always pulled in, sold-out ones included. Responses are cached under .parity/catalog/cache/ for source.cacheTtlHours.",
        )
        .requiredOption("--scope <scope>", "Category URL path | all | collections")
        .option("--limit <n>", "Category scope: max products", int, 300)
        .option("--per-category <n>", "Scope all: products per leaf category", int, 30)
        .option("--max-products <n>", "Scope all: total cap", int, 8000)
        .option("--per-collection <n>", "Scope collections: products per collection", int, 30)
        .option("--refresh", "Ignore cached source responses", false)
        .option("--source-host <url>", "Overrides source.host")
        .action(
          action<ExtractOpts>(async (o) => {
            const config = configOf(o);
            const source = vtexSource({
              config: config.source,
              cacheDir: join(catalogRoot(), "cache", "vtex"),
              refresh: o.refresh,
            });
            const r = await extract(runDir(o.run), source, config, o);
            console.log(
              `extract: ${r.products} source products (${r.picked} picked) in ${source.requests()} requests → ${join(runDir(o.run), "source")}`,
            );
          }),
        ),
    )
    .addCommand(
      common(new Command("transform"))
        .description(
          "Map source/ to the target model in model/: colour products grouped into one product (variants = attributes from source.variantAttributes), categories by majority of siblings, descriptions built from specs when the source one only repeats the name. Pure and offline; divergences.jsonl lists every rule that changed or dropped something.",
        )
        .option(
          "--max-images <n>",
          "Images per product (the target fetches each synchronously)",
          int,
          100,
        )
        .action(
          action<Common & { maxImages: number }>((o) => {
            const r = transform(runDir(o.run), {
              run: o.run,
              config: configOf(o),
              maxImages: o.maxImages,
            });
            const kinds: Record<string, number> = {};
            for (const d of r.divergences) kinds[d.kind] = (kinds[d.kind] ?? 0) + 1;
            console.log(
              `transform: ${r.sourceProducts} source products → ${r.products.length} products, ${r.categories.length} categories; divergences ${JSON.stringify(kinds)}`,
            );
          }),
        ),
    );
}
