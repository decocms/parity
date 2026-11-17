/**
 * The three kinds of module, and the only seams between them:
 *
 *   source ──toCanonical──▶ canonical catalog ──prepare/apply──▶ target   (catalog phases)
 *   source ──extract assets──▶ canonical assets ──write──▶ sink           (`catalog assets`)
 *
 * A module imports `model.ts`, `modules.ts` and `engine/*` — never another module
 * (tests/boundaries.test.ts). The pair is chosen on the command line: `--from <source> --to <target>`.
 */
import type { Banner, CatalogMeta, Category, Divergence, Product, Swatch, VideoRef } from "./model.ts";

/** One module option. It is exposed as `--from-<name>` (source) or `--to-<name>` (target, sink). */
export type OptionSpec = {
  name: string;
  /** e.g. "<n>", "<list>"; omitted for a boolean flag. */
  arg?: string;
  description: string;
  default?: unknown;
  parse?: (v: string) => unknown;
};

export type Ctx = {
  run: string;
  /** `.parity/catalog/<run>/`. A module keeps its own files under `<dir>/<kind>/<name>/`. */
  dir: string;
  /** This module's own files. */
  home: string;
  yes: boolean;
  resume: boolean;
  concurrency: number;
  /** Candidate storefront origin, when given. */
  storefront?: string;
  /** This module's options, unprefixed. */
  opts: Record<string, unknown>;
};

export type Catalog = { meta: CatalogMeta; categories: Category[]; products: Product[] };

export type Source = {
  name: string;
  description: string;
  options: OptionSpec[];
  /** Read the platform into `ctx.home` (raw files only this source reads back). */
  extract(ctx: Ctx): Promise<void>;
  /** Raw files → the canonical catalog, plus every lossy decision taken on the way. */
  toCanonical(ctx: Ctx): Promise<{ catalog: Catalog; divergences: Divergence[] }>;
  assets?: {
    banners?(ctx: Ctx, paths: string[]): Promise<Banner[]>;
    videos?(ctx: Ctx): Promise<VideoRef[]>;
    swatches?(ctx: Ctx, catalog: Catalog): Promise<Swatch[]>;
  };
};

export type Id = string | number;

/**
 * One store record to converge on. `level` orders the writes (a category before its children,
 * categories before products); the engine runs a level only once the one below it succeeded.
 */
export type Entity = {
  type: string;
  key: string;
  level: number;
  /** The record's id in the store as it is now, if it exists. */
  id?: Id;
  /** Content hash of `data` without the commerce fields. */
  hash: string;
  /** Hash of price + stock alone: when only this changed, the target applies `update-commerce`. */
  commerceHash?: string;
  /** Membership-only: the record exists and only its category links may be added. */
  attach?: boolean;
  /** Keys (same type) of earlier records this one replaces; deleted once this one exists. */
  supersedes?: string[];
  data: unknown;
};

export type Action =
  | "create"
  | "update"
  | "update-commerce"
  | "attach"
  | "skip"
  | "cleanup";
export type Op = Entity & { action: Action; supersededIds: Id[] };

export type TargetSession = {
  /** A stable identity of the store written to (manifests of other stores are ignored). */
  store: string;
  /** Map the catalog onto the store as it is now. Reads only; may write target artifacts under ctx.home. */
  prepare(catalog: Catalog, divergence: (d: Divergence) => void): Promise<Entity[]>;
  /** Write one op; returns the store id. `resolve` gives ids of records at lower levels. */
  apply(op: Op, resolve: (type: string, key: string) => Id | undefined): Promise<Id>;
  remove(type: string, id: Id): Promise<void>;
  /** After a failed create: the record, if the write actually landed (never retry a POST blindly). */
  find?(op: Op): Promise<Id | undefined>;
  /** Read a loaded record back; returns how it differs from the entity (empty = matches). */
  check(entity: Entity, id: Id): Promise<string[]>;
  /** Storefront path of a product key, for the PDP status check. */
  productPath?(key: string): string;
  stats?(): string;
};

export type Target = {
  name: string;
  description: string;
  options: OptionSpec[];
  open(ctx: Ctx): TargetSession;
};

export type SinkSession = {
  /** Storefront pages worth extracting assets for (e.g. every category page). */
  pages?(): Promise<string[]>;
  banners?(banners: Banner[]): Promise<void>;
  videos?(videos: VideoRef[]): Promise<void>;
  swatches?(swatches: Swatch[]): Promise<void>;
};

export type Sink = {
  name: string;
  description: string;
  options: OptionSpec[];
  open(ctx: Ctx): SinkSession;
};
