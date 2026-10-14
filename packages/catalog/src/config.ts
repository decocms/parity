/**
 * `catalog.config.json`: everything that differs between one store and the next. The defaults are
 * the generic behaviour of a VTEX store with the stock "Grupo de Produtos Similares" grouping and a
 * Portuguese-language target; only `source.host` has no sensible default.
 */

import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";

const regex = z.string().refine((s) => {
  try {
    new RegExp(s);
    return true;
  } catch {
    return false;
  }
}, "not a valid regular expression");

const VariantAttribute = z.strictObject({
  /** Attribute name on the target ("Cor"). */
  name: z.string().min(1),
  /** SKU fields read in order; the first non-empty wins (a real shade before a colour family). */
  fields: z.array(z.string().min(1)).min(1),
});

const ConfigSchema = z.strictObject({
  source: z
    .strictObject({
      platform: z.literal("vtex").default("vtex"),
      /** Storefront origin whose public catalog API is read, e.g. https://www.example.com */
      host: z.url().optional(),
      /** Sent on every request so the store owner can tell who is crawling. */
      userAgent: z.string().default("parity-catalog (+https://github.com/decocms/parity)"),
      treeDepth: z.number().int().min(1).max(10).default(4),
      /** Sales channel of the "available first" filter (`isAvailablePerSalesChannel_<sc>:1`). */
      salesChannel: z.string().default("1"),
      /** On-disk cache of VTEX responses; `--refresh` ignores it. 0 = never reuse. */
      cacheTtlHours: z.number().min(0).default(24),
      /** Product spec that ties colour products of one model together. */
      groupSpec: z.string().default("Grupo de Produtos Similares"),
      /** Fallback grouping: this many leading chars of productReference are the model ("style"). */
      styleRefLength: z.number().int().min(1).default(7),
      /** Product field listing the spec names rendered into a built description. */
      specsField: z.string().default("Especificações_"),
      variantAttributes: z
        .array(VariantAttribute)
        .min(1)
        .default([
          { name: "Cor", fields: ["DESC_COR_ORIGINAL", "COR"] },
          { name: "Tamanho", fields: ["Tamanho"] },
        ]),
      /** Trailing colour code dropped from a grouped product's handle ("-040"). */
      colourSuffix: regex.default("-\\d{3}$"),
      /** A plain ALL-CAPS description shorter than this is an internal label, not copy. */
      internalLabelMaxLength: z.number().int().min(0).default(90),
      collections: z
        .strictObject({
          /** Page scanned for collection links. */
          discoveryPath: z.string().default("/"),
          /** Regex with one group: the collection path, without the leading slash. */
          linkPattern: regex.default('"/(colecao-[a-z0-9-]+)'),
          /** Collection paths not linked from the discovery page. */
          extraPaths: z.array(z.string()).default([]),
          /** Regex with one group: the product cluster id on a collection page (FastStore state). */
          clusterIdPattern: regex.default(
            '"collection":\\{[^]*?"selectedFacets":\\[\\{"key":"productclusterids","value":"(\\d+)"',
          ),
          /** Suffix stripped from a collection page <title> to get its name. */
          titleSuffix: regex.default("\\s*FastStore PLP$"),
          /** A cluster search without an `O=` order answers 500. */
          sort: z.string().default("OrderByTopSaleDESC"),
        })
        .prefault({}),
    })
    .prefault({}),
  target: z
    .strictObject({
      platform: z.literal("nuvemshop").default("nuvemshop"),
      /** Writes are refused unless `--store` equals this (or NUVEMSHOP_STORE_ID). */
      storeId: z.string().optional(),
      locale: z.string().default("pt"),
      /** Storefront origin of the target, used only by `verify`. */
      storefront: z.url().optional(),
      /** Target URL shapes; `{handle}` / `{path}` are substituted. */
      productPath: z.string().default("/produtos/{handle}"),
      categoryPath: z.string().default("/{path}"),
      plpPageSize: z.number().int().min(1).default(24),
      /** Products get the tag `<tagPrefix><run>`; adoption after a crash matches on it. */
      tagPrefix: z.string().default("import:vtex:"),
    })
    .prefault({}),
  /** Copy written into the target, in its language. */
  copy: z
    .strictObject({
      singleValue: z.string().default("Única"),
      productCode: z.string().default("Código de Produto"),
      description: z.string().default("Descrição"),
    })
    .prefault({}),
});

export type Config = z.infer<typeof ConfigSchema>;

const CONFIG_FILE = "catalog.config.json";

/** Parse a config object; throws with every offending path, never silently drops a field. */
export function parseConfig(raw: unknown): Config {
  const r = ConfigSchema.safeParse(raw ?? {});
  if (!r.success)
    throw new Error(
      `invalid catalog config:\n${r.error.issues.map((i) => `  ${i.path.join(".") || "(root)"}: ${i.message}`).join("\n")}`,
    );
  return r.data;
}

/** A missing default file means "all defaults"; a missing explicit file is an error. */
export function loadConfig(file?: string): Config {
  const path = file ?? CONFIG_FILE;
  if (!existsSync(path)) {
    if (file) throw new Error(`config file not found: ${file}`);
    return parseConfig({});
  }
  return parseConfig(JSON.parse(readFileSync(path, "utf8")));
}
