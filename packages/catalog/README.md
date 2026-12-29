# `catalog`

Move a product catalog from one commerce platform to another, for example VTEX → Nuvemshop. Run it
again and it converges instead of duplicating; roll back exactly what a run created.
It also runs as `parity catalog`, which is the same command tree.

```bash
npm i -g @decocms/catalog
catalog modules                        # what is registered
catalog import --run r1 --from vtex --from-url https://www.example-store.com --from-scope all \
  --to nuvemshop --to-store <id>       # dry run: prints the plan, writes nothing
catalog load --run r1 --to nuvemshop --to-store <id> --yes
```

## Sources and targets are independent

```
source ──extract──▶ raw files ──toCanonical──▶ canonical catalog ──prepare/apply──▶ target
```

A source never knows which target it feeds, and a target never knows where the data came from. Both
speak only the canonical model (`src/model.ts`), so any registered source pairs with any registered
target: `--from <source> --to <target>`. `tests/boundaries.test.ts` fails the build when a module
imports another.

| Kind | Modules | Flags |
| --- | --- | --- |
| source | `vtex` | `--from vtex --from-*` |
| target | `nuvemshop` | `--to nuvemshop --to-*` |
| sink (assets) | `deco-tanstack` | `assets <kind> --to deco-tanstack --to-*` |

Each module's options carry its prefix (`--from-scope`, `--to-max-images`), so adding a module never
touches another's flags. `catalog <phase> --help` lists them all.

Where a rule lives:
- **Rules about the source's data model belong to the source.** VTEX models each colour as its own
  product, so grouping colours into one product with colour × size variants happens in the VTEX
  source.
- **Rules about the destination's limits belong to the target.** Nuvemshop's 3-attribute cap,
  store-unique category handles, and the image cap live in the Nuvemshop target.

### Adding a target

1. Create `src/targets/<name>/index.ts` exporting a `Target` (`src/modules.ts`). `open(ctx)` returns a
   session with these methods:
   - `prepare(catalog)` maps the canonical catalog onto the store as it is now. It returns entities
     with their existing ids, content hash, commerce hash and a dependency `level`.
   - `apply(op, resolve)` writes one record and returns its id.
   - `remove`, `check`, and optionally `find` (adopt a record a timed-out create actually made) and
     `productPath`.
2. Register it in `src/registry.ts`.

The engine owns everything else: the hash diff, the manifest, level ordering, resume, superseded
deletes, rollback and verify. `tests/engine.test.ts` shows the contract on an in-memory target.

Adding a source works the same way: `extract` writes raw files, and `toCanonical` turns them into the
catalog.

## Phases

Each phase reads the previous one's files under `.parity/catalog/<run>/` in the current directory.
Run it from the target repo and gitignore `.parity/catalog/`.

| Phase | Needs | Writes | Store |
| --- | --- | --- | --- |
| `extract` | `--from` | `source/<name>/` (raw, the source's own format; HTTP cached under `.parity/catalog/cache/` for `--from-cache-ttl` hours, default 24; `--from-refresh` re-reads now) | — |
| `transform` | `--from` | `canonical/{meta,categories}.json`, `products.jsonl`, `divergences.jsonl` | — |
| `plan` | `--to` | `target/<name>/plan.jsonl` (one op per record), `plan.json` (summary), target artifacts | reads |
| `load` | `--to` | `target/<name>/manifest.jsonl` | **writes** with `--yes` |
| `verify` | `--to` | `target/<name>/verify.json` | reads |
| `rollback` | `--to` | `deleted` rows in the manifest | **deletes** with `--yes` |
| `import` | both | all of the above | dry run without `--yes` |

Writes are guarded. `load --yes` and `rollback --yes` take a lock per target and store
(`.parity/catalog/locks/`), so two writers never race on one store; a lock held by a dead process, or
older than 6 hours, is taken over. `load --yes` also refuses to run when `--to-store` is not the store
`plan` was made for (recorded in `plan.json`), and `rollback --yes` refuses to delete in a store other
than the one the run created records in. Dry runs need neither.

`plan` gives each record one action:

| Action | When |
| --- | --- |
| `create` | the record is not in the store |
| `update` | content differs |
| `update-commerce` | only price or stock changed, so only the variants are written |
| `skip` | the store holds the id this tool last wrote, with the same hashes |
| `attach` | membership runs: add categories to a record, leave its content alone |
| `cleanup` | the record is in sync, but earlier records it supersedes are still in the store |

A record edited by anyone else is updated, never assumed in sync. Hashes live in the manifest, not
on the record.

`load` runs level by level (categories, then their children, then products). It stops when a lower
level fails, because everything above depends on it; `--resume` continues from the manifest.

Exit codes:
- `verify` exits 1 on a store/model mismatch, a non-200 PDP, or a run that loaded nothing (a check
  over zero records is not a pass).
- `transform` fails on an empty catalog instead of planning "nothing to do".

## `vtex` source

| Flag | Meaning |
| --- | --- |
| `--from-url` | storefront origin (public search API, no credentials) |
| `--from-scope brand/men/t-shirts` | one category chain, first `--from-limit` products |
| `--from-scope all` | stratified sample: `--from-per-category` per leaf (available first), capped at `--from-max-products` |
| `--from-scope collections` | each collection page (links with `--from-collection-prefix`, plus `--from-collection-paths`) becomes a root category. This is a **membership** catalog: products already in the store are only attached |
| `--from-color-spec`, `--from-size-spec` | which SKU specs hold colour and size (catalog configuration, not platform constants) |
| `--from-group-spec`, `--from-style-ref-length` | how colour-products of one model are grouped |

How the VTEX data is reshaped:
- **Colour siblings become one product.** Products are grouped by the group spec, else by the
  productReference prefix. Siblings only merge when brand, name and root category agree. A
  sibling's category is kept when a majority of siblings hold it.
- **Sold-out colours are fetched explicitly.** An availability-filtered search never returns them,
  so `extract` pulls them in.
- **A 0/0 SKU borrows a priced sibling's price**, instead of being imported as a free variant.
- **The description is rebuilt from the specs.** A description that only repeats the product name
  is dropped.
- **A cluster search needs `O=`.** Without it, `fq=productClusterIds:<id>` answers 500.

## Configuration: flags, not a config file

Every option is a CLI flag, prefixed by its module. A strict `catalog.config.json` (zod, strict at
every depth) was considered and left out: it would be a second place to set the same options, with a
schema to keep in step with every module's `options` list, for runs that are one command line anyway.
The core would also have to know each module's options, which `tests/boundaries.test.ts` forbids. If
runs ever need to be committed, wrap the command in a script. Revisit when a catalog migration has
more than one operator.

## `nuvemshop` target

Credentials and options:
- `NUVEMSHOP_ADMIN_TOKEN`, plus `--to-store <id>` or `NUVEMSHOP_STORE_ID`.
- `--to-rate` (default 4 req/s) and `--to-max-images` (default 100).

What `plan` does:
- It reads the store once, paged with `fields=id,handle`, and diffs in memory: about 220 requests
  for 44k products, instead of a GET per product.
- It writes `catalog-aliases.json` (category handles are store-unique, so a taken handle becomes
  `<parent>-<handle>`) and `redirects.json` (source paths → store paths, also the `pagePairs` for
  `parity run`).

Admin API traps:
- The auth header is `Authentication: bearer <token>`, not `Authorization`.
- List endpoints return **30 rows by default**, `/products/{id}/variants` and `/images` included.
  Paging stops on `x-total-count` or an empty page, never on a short one. Stopping early made
  updates re-POST existing variants and fail with `422 Variants cannot be repeated`.
- Images are downloaded synchronously inside the POST (~2s each). An image that is dead on the
  source CDN fails the whole POST with 422; `load` drops that image and retries.
- A POST is never retried on 5xx. `load` looks the handle up and adopts the product if it was
  actually created.
- On update, the gallery is synced by uploading first and deleting stale images only after every
  upload succeeded.

## Assets: `catalog assets <banners|videos|swatches> --from vtex --to deco-tanstack`

| Kind | Source extracts | Sink writes |
| --- | --- | --- |
| `banners` | FastStore PLP hero (`BannerSlider` above `ProductGallery`) of every non-product page of `--storefront`'s sitemap | the category-banner block (`.deco/blocks/Category%20Banner%20-%2001.json`). With `--yes --to-r2-bucket --to-r2-public-url` images are rehosted on R2; otherwise the block points at the source CDN |
| `videos` | every product whose first SKU lists `Videos`. The crawl goes by RefId prefix and splits past VTEX's 2500-offset cap; it warns when non-numeric RefIds were unreachable | `src/components/product/pdp/gallery/videoRefs.json` |
| `swatches` | the colour thumbnail (`--from-color-thumb`) and the print thumbnail (`--from-print-label`) per product colour, joined to the run's canonical catalog | `public/swatches/{c,p}/` + `src/components/product/card/swatches.json` |

`--to-out <file>` overrides where an asset is written.

## Scale

What is in today:
- the snapshot plan (one paged read of the store);
- content and commerce hashes (a price-only change writes variants only);
- a resumable, level-ordered load.

Still planned for 40k+ catalogs:
- streaming JSONL with hash-partitioned grouping (constant memory);
- price-range bisection to get past the 2500-offset cap of the search API;
- a two-pass load: skeleton first, the rest of the images after;
- an adaptive rate limiter.

## License

[PolyForm Noncommercial 1.0.0](./LICENSE). Commercial use needs a written agreement with deco: see
[Can I use this?](https://github.com/decocms/parity#can-i-use-this)
