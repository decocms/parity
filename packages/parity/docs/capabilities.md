# Capabilities: what a migration turns on and off

`<dir>/.parity/capabilities.json` is the one place that says which parts of parity apply to a
migration.

> **Status:** the registry, its reader and its writer exist. Checks, readiness and agent dispatch do
> not read it yet, so turning a capability off is recorded and shown but does not change a run.

| Capability | Checks | Agents |
| --- | --- | --- |
| `purchase-journey` | `purchase-journey-flow`, `cart-reveal-mode-divergence`, `cart-interactions-flow`, `checkout-panels` | none |
| `catalog` | `search-autocomplete`, `search-results`, `search-no-results`, `pdp-gallery-related`, `pdp-breadcrumbs`, `plp-pagination`, `plp-sorting`, `plp-controls` | `catalog-migrator` |
| `cms-content` | none | `cms-writer` |
| `login` | `login-flow` | none |
| `perf` | `web-vitals-mobile` | `perf-optimizer` |
| `browser-sweep` | `sweep-flows` | `sweeper` |

Everything else is baseline and always on. The full list is `BASELINE` in
`src/scope/capabilities.ts`; a new check or agent fails the tests until it is placed. Three baseline
choices are worth knowing:
- `cache-coverage` is not `perf`: wrong caching is a correctness bug on any site.
- `datalayer-diff` covers any site; only its e-commerce events belong to `purchase-journey`.
- `search-presence` only asks whether the search input opens. The other `search-*` checks count
  products, so they are `catalog`.

## Defaults

Everything starts on. Only a recorded answer turns something off:

| Record | Off by default |
| --- | --- |
| `migration.json` `siteProfile: "content"` | `purchase-journey`, `catalog`, `login` |
| `accounts.loginTest: "none"` (migration.json, else the intake) | `login` |
| intake `scope.cmsContent: false` | `cms-content` |

The intake's `scope.catalog: false` is not read. It means "do not move the catalog to another
platform", and must not silence the listing and product page checks.

## The file

```json
{ "enabled": { "perf": false }, "reasons": { "perf": "measured by another team" }, "updatedBy": "cli", "updatedAt": "…" }
```

- **It holds decisions only.** A capability it does not name keeps following the defaults, so a
  `siteProfile` recorded later still applies.
- **Invalid is an error.** Corrupt JSON or an unknown capability exits 2. It is never read as "all on".
  The same goes for a `migration.json` or `intake.json` that is corrupt or not a JSON object, and for a
  `siteProfile` other than `content`, `commerce` or `null` (not decided yet), since the defaults come
  from them.
- **Off always has a reason.** The writer refuses to turn something off without one.

## `parity capabilities`

```
parity capabilities [--json] --dir <target>/.parity
parity capabilities disable perf --reason "measured by another team" --dir <target>/.parity
parity capabilities enable catalog --dir <target>/.parity
parity capabilities set purchase-journey catalog login --reason "first milestone only"
```

`set` decides all of them: the named ones on, every other one off. Each write is atomic and appends
`capabilities-changed {by, from, to}` to `events.jsonl`.
