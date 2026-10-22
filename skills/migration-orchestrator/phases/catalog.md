# Phase: catalog

Loaded by explicit path from `skills/migration-orchestrator/SKILL.md`.
Not a registered skill — no always-on cost.

## When it runs

Only when the backend changes. That means `state.target.commerce` differs from what prod runs on
(VTEX → Nuvemshop, for example). When the backend stays the same, the products are already
there: say so in one line and skip the phase.

It starts right after `repo-setup` and **runs alongside porting**, not after it. The
storefront cannot render a PLP or PDP without products, and the first load of a large catalog
takes hours.

## What you do

Every write goes through `catalog-migrator`, and every other shell command through `runner`. The
playbook and the user's decisions are in `skills/catalog-migration/SKILL.md`; pass that path in
the dispatch rather than loading it here.

1. **POC.** Dispatch `catalog-migrator` with
   - `step: extract`, then `transform`, then `plan`;
   - a stratified sample scope;
   - a new run id.

   Record the run under `state.catalog.runs`.
2. **Decisions.** Show the user the plan summary and the divergence counts from the reply.
   - Ask the decisions listed in the skill. Record each one in `state.decisions` with its date.
   - Re-run transform → plan after each one.
3. **Load.** Only once the user approves that plan: dispatch `step: load` with
   `approved: true`.
   - It runs detached, so record the log path in `state.catalog.job`.
   - Go back to porting, and check the job between other work with one `runner` call.
4. **Verify.** When the job ends, dispatch `step: verify` with `--storefront <cand>`.
   - A failed verify is a blocker for every page whose parity depends on products.
   - It is not a reason to re-run with a smaller sample.
5. **Pairs.** Feed `target/<to>/redirects.json` into `state.pagePairs`: source PDP/PLP paths
   map to new ones, and `parity run` pairs steps by them.

## Done

`state.catalog.verified` is set when verify exits 0 on the full scope. Until the cutover a
delta sync (a new run, same flags) keeps the store current. Each delta run is its own rollback
unit.
