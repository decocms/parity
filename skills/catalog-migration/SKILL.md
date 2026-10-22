---
name: catalog-migration
description: Move a product catalog between commerce platforms (VTEX → Nuvemshop today) with `parity catalog`. Load when a migration changes the commerce backend, or when the user asks to import, sync or roll back a catalog.
---

# Catalog migration

A replatform that changes the backend needs the products in the new store before any page can
be compared: a PLP with no products is not a parity defect. `parity catalog` moves them. Sources
and targets are independent modules, picked with `--from <source> --to <target>`. The reference
(flags, phases, every platform trap) is `packages/catalog/README.md`; this file is the playbook.

All writes go through the `catalog-migrator` agent.

## When

- `state.target.commerce` differs from the source's backend (discovery records both).
- It runs **in parallel with porting**, not after it. The storefront needs products to render,
  and the first load of a large catalog takes hours.

## The four steps

1. **POC.** Take a stratified sample: `--from-scope all --from-per-category 20`, which gives every
   leaf category a few products, available ones first. Then extract → transform → plan.
   - Show the user the plan summary and the divergence counts.
   - Nothing is written yet.
2. **Decisions** (below). Each one changes the canonical catalog, so re-run transform → plan
   after each.
3. **Full load.**
   - Use the same flags with the full scope.
   - `load --yes` runs detached once the user has approved the plan.
   - Then `verify --storefront <cand>`.
   - Then `parity run` with the `redirects.json` pairs from `target/<to>/`.
4. **Delta sync until cutover.**
   - Re-run `import` with a new run id. Unchanged records plan `skip`, and a price/stock-only
     change plans `update-commerce`, so a nightly run costs roughly the number of changes.
   - Each run is its own rollback unit.

## Decisions that belong to the user

Never take these on your own. State the default, show what it produces on the POC, and ask.

| Decision | Flag | Why it is theirs |
| --- | --- | --- |
| Which SKU spec is the colour / the size | `--from-color-spec`, `--from-size-spec` | Catalog configuration. A wrong spec merges colours or splits sizes. |
| How colour-products group into one product | `--from-group-spec`, `--from-style-ref-length` | Changes product count, URLs and redirects. |
| Image cap per product | `--to-max-images` | Trades gallery completeness against load time. |
| Category handles renamed for store-unique handles | `target/<to>/catalog-aliases.json` | The storefront needs a resolver, or those PLP URLs change. |
| Keeping superseded per-colour products | `--keep-superseded` | Deleting is the default; keeping leaves duplicates live. |
| Rolling back | `rollback --yes` | Deletes live store data. |

Read `canonical/divergences.jsonl` together with them. Its kinds are lossy decisions the source
already took, and the user should see the counts:
- `price-from-sibling`
- `category-partial`
- `group-split`
- `images-capped`
- `options-truncated`

## Storefront assets

`parity catalog assets <banners|videos|swatches> --from <source> --to deco-tanstack` covers what
the catalog alone does not: PLP hero banners, the PDP video allowlist, PLP colour swatches. Run it
from the site repo after the catalog is loaded; it writes files to commit. `banners` needs
`--storefront` (its sitemap lists the pages).

## Adding a platform

A new target is one directory under `packages/catalog/src/targets/` plus a line in
`registry.ts`. It never touches a source, and `tests/boundaries.test.ts` enforces that. A new
source works the same way. See "Adding a target" in the README.
