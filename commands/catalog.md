---
description: "Move a product catalog between commerce platforms — POC plan, full load, delta sync or storefront assets"
---

# /parity:catalog

Move a product catalog between commerce platforms: a POC plan, the full load, a delta sync, or
storefront assets. Sources and targets are independent modules (`--from <source> --to <target>`);
`parity catalog modules` lists them.

Load `skills/catalog-migration/SKILL.md` first: it says which decisions are the user's. Every
command goes through the `catalog-migrator` agent, which stops after a dry run until the plan is
approved. Never run `load --yes` or `rollback --yes` from here directly.

Arguments:
- `--from <source>` / `--to <target>` — e.g. `vtex` → `nuvemshop` (required)
- `--from-url <url>` — the source storefront (vtex)
- `--from-scope <path|all|collections>` — what to move; start with `all --from-per-category 20`
- `--to-store <id>` — the target store (or `NUVEMSHOP_STORE_ID`); credentials come from the environment
- `--run <id>` — reuse it to resume or re-plan; a new one for a delta sync
- `--storefront <url>` — the candidate, for `verify` and `assets`
- `assets <banners|videos|swatches> --to deco-tanstack` — storefront assets instead of the catalog

Reference: `packages/catalog/README.md`.
