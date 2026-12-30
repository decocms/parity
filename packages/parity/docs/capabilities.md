# Capabilities: what a migration turns on and off

`<dir>/.parity/capabilities.json` is the one place that says which parts of parity apply to a
migration.

> **Status:** `run`, `e2e`, `sweep`, `check` and `readiness` obey the registry ([below](#what-off-does)).
> So does the hub's dispatch of an agent. The plugin's own dispatch does not read it yet, and the commands
> that measure one thing on request (`vitals`, `cache`, `journey`, `benchmark`) do not either.

| Capability | Checks | Flows | Agents |
| --- | --- | --- | --- |
| `purchase-journey` | `purchase-journey-flow`, `cart-reveal-mode-divergence`, `cart-interactions-flow`, `checkout-panels` | `purchase-journey`, `cart-interactions`, `checkout` | none |
| `catalog` | `search-autocomplete`, `search-results`, `search-no-results`, `pdp-gallery-related`, `pdp-breadcrumbs`, `plp-pagination`, `plp-sorting`, `plp-controls` | `plp`, `pdp` | `catalog-migrator` |
| `cms-content` | none | none | `cms-writer` |
| `login` | `login-flow` | `login`, `account-area` | none |
| `perf` | `web-vitals-mobile` | none | `perf-optimizer` |
| `browser-sweep` | `sweep-flows` | `adversarial` | `sweeper` |

Everything else is baseline and always on. The full list is `BASELINE` in
`src/scope/capabilities.ts`; a new check or agent fails the tests until it is placed. Three baseline
choices are worth knowing:
- `cache-coverage` is not `perf`: wrong caching is a correctness bug on any site.
- `datalayer-diff` covers any site; only its e-commerce events belong to `purchase-journey`.
- `search-presence` only asks whether the search input opens. The other `search-*` checks count
  products, so they are `catalog`. The `search` flow stays for the same reason.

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

## What off does

The registry is in force when there is a `capabilities.json`, or when `migration.json` records a
`siteProfile`. Without either, a run is exactly what it is outside a migration. `run` reads it from
`--plan-dir`, `e2e` and `sweep` from where `--routes` points, `qa run` from `--dir`, all of them from `./.parity` otherwise.

- **Checks** do not run. Each stays in `report.json` as `status: "skipped"` with
  `excluded: { capability, reason }`, and the terminal and HTML reports list it as excluded with the
  reason. It counts in no verdict, score, module or total. If only excluded checks are left, the run
  is `inconclusive`.
- **`datalayer-diff`** still runs when `purchase-journey` is off, without its e-commerce events:
  `excluded.part` names what was left out.
- **Flows** that only an off capability needs are not captured. The home stands in for them, so
  baseline checks still have a page. `e2e` with `perf` off also drops its Web Vitals findings.
- **Readiness** moves `login`, `checkout`, `purchase-journey`, `qa-sweep` and `perf` to `excluded`
  when their capability is off. They do not hold back go-live, and a milestone does not owe the flow.
- **Agents** of an off capability are refused by the hub's `dispatch()` before anything starts.
- **An invalid registry** makes that dispatch refuse every agent, and stops `run`, `e2e`, `sweep` and `check` (exit 2). `readiness` then shows one
  `unknown` item with the reason (exit 2).

**A flag only narrows a run.** Asking for something that is off exits 2 and names the
`parity capabilities enable` to use:

| Request | Off in `capabilities.json` | Off by default (`siteProfile`, intake) |
| --- | --- | --- |
| `--flows` with an off flow | exit 2 | the flow is dropped and printed; `e2e` exits 2 when none is left |
| `--only` with an off check, or a module with nothing left | exit 2 | excluded; exit 2 when nothing asked is left |
| `parity check <name>` | exit 2 | exit 2 |
| `--profile commerce` with `purchase-journey` or `catalog` off | exit 2 | exit 2 |

Only what someone typed is refused. `parity qa run` works out the profile, flows and modules from
`qa.json`, so an off capability narrows its run: the flows are dropped, a sweep whose `browser-sweep` is
off is skipped, and the plan (`--dry-run` too) says which and why.

The default `run`, `sweep` and `e2e` of a content site skip the store flows, except those of a capability turned
on in `capabilities.json`; its findings are filed on the board too. This holds wherever the answer `content` is
recorded. `browser-sweep` is not a store capability: turning it on brings no store flow or finding back.

A default is dropped instead of refused because the standard recipes name `plp,pdp` on every site.

A `--record` recording keeps what was off, so `parity replay` leaves out the same things. A `--golden`
run that needs a check the recording left out exits 2 and asks for a new golden.

## `parity capabilities`

```
parity capabilities [--json] --dir <target>/.parity
parity capabilities disable perf --reason "measured by another team" --dir <target>/.parity
parity capabilities enable catalog --dir <target>/.parity
parity capabilities set purchase-journey catalog login --reason "first milestone only"
```

`set` decides all of them: the named ones on, every other one off. Each write is atomic and appends
`capabilities-changed {by, from, to}` to `events.jsonl`.

## In the hub

The overview's "Capacidades da migração" section shows each capability, its state and its source, and
previews a change before saving. The preview compares with what a run does today: in a migration with
no file and no recorded `siteProfile` the first save puts every default in force, and the preview
lists those too. Endpoints in [hub.md](hub.md#what-it-can-change).
