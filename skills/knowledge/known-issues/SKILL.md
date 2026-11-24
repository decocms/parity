---
name: knowledge-known-issues
description: Cumulative checklist of problems already hit in Fresh/Deno to TanStack Start migrations (and the @decocms/start 7.x package split), by subject. Each entry carries a "fix no framework" status -- fixed, partial, no fix, or does-not-apply -- verified against decocms/blocks history rather than against the description of the problem. Load the reference for the symptom you are seeing, or walk all of them as a pre-go-live validation pass.
---

# Migration known issues

Cumulative record of what has already gone wrong migrating Fresh/Deno
storefronts to TanStack Start. Two ways to use it:

- **Diagnosing:** you have a symptom — open the one reference that covers it.
- **Validating:** before go-live, walk every reference and confirm each symptom
  is *absent* on the migrated store. That was this document's original purpose.

Every entry carries a **Fix in the framework** status, verified against real repo
history rather than against the description of the problem:

| Status | Meaning |
|---|---|
| ✅ Fixed | A PR/commit/regression test in `decocms/blocks` resolves it; the row cites it |
| 🟡 Partial | Partly fixed upstream, with a residual case still needing attention on the site |
| ❌ No fix in the framework | `decocms/blocks` *could* change and it still would not help — site-side authoring, or something the framework cannot reach |
| ➖ | The question does not apply to `decocms/blocks` at all. Carries its own qualifier: **Wrong repo** (the fix belongs to another repo), **By design** (working as intended), **Platform config**, **Resolved historically** |

**❌ and ➖ are not the same verdict**, and the difference decides who gets the
work. ❌ means this is yours to fix on the site. ➖ means you are looking at the
wrong tracker — or at something that is not broken. Nine rows use ➖; reading
them as ❌ sends someone to patch a site for a problem that lives elsewhere.

## Reading the references

**File paths in the references are relative to `decocms/blocks`** unless they
say otherwise — `packages/blocks/src/…`, `.agents/skills/…`,
`MIGRATION_TOOLING_PLAN.md` and friends. They were written inside that repo,
where they were unambiguous; here they are not, and they do not resolve
against this one. The same goes for prose saying "deste repo": it means
`decocms/blocks`.

## References

| Reference | Subject |
|---|---|
| [`references/async-ssr-hydration.md`](./references/async-ssr-hydration.md) | Async / SSR / hydration |
| [`references/cache.md`](./references/cache.md) | Cache |
| [`references/package-split-7x.md`](./references/package-split-7x.md) | The `@decocms/start` 7.x package split |
| [`references/migrate-script-tooling.md`](./references/migrate-script-tooling.md) | Build and tooling for the migration script |
| [`references/css-tailwind.md`](./references/css-tailwind.md) | CSS / Tailwind |
| [`references/vtex-commerce.md`](./references/vtex-commerce.md) | VTEX / commerce |
| [`references/matchers-ab-testing.md`](./references/matchers-ab-testing.md) | Matchers / A-B testing |
| [`references/htmx-islands.md`](./references/htmx-islands.md) | HTMX / Islands |
| [`references/cms-studio-decofile.md`](./references/cms-studio-decofile.md) | CMS / Studio / decofile |
| [`references/deploy-ci-secrets.md`](./references/deploy-ci-secrets.md) | Deploy / CI / secrets |
| [`references/dependency-pins.md`](./references/dependency-pins.md) | Dependency pins on v8 (`@decocms/*` floating vs TanStack pinned): green build, 500 on every page |
| [`references/seo.md`](./references/seo.md) | SEO |
| [`references/native-app-companion.md`](./references/native-app-companion.md) | Companion native app — only relevant if the store has a React Native app |
| [`references/worker-memory-kv.md`](./references/worker-memory-kv.md) | Cloudflare Worker memory / offloading to KV |

## Adding to this

Found something new on a migration? Add it to the reference for its subject —
not to a memory, not only to a PR. This is the single source of truth for
"have we seen this before".

Before stamping something **no fix**, check the history first:
`git log --all --oneline -i --grep="<keyword>"` in `decocms/blocks`. Several
entries here turned out to have been fixed after they were reported.

**Do not add a catch-all.** If a finding fits none of the references, that
means a subject is missing — add the reference, not a junk drawer. The numbered
flat list this file replaced reached 45 entries and repeated its own numbering
twice, which is what an append-only list does given enough time.

## Where this came from

This credits the original document as a whole, not any one reference — it
ended up inside the worker-memory section when the file was split, where it
read as that section's provenance.

*Sources: `.agents/skills/deco-to-tanstack-migration/references/*`, `.agents/skills/decocms-v6-to-v7-upgrade/`, `.cursor/skills/deco-server-functions-invoke/`, `MIGRATION_TOOLING_PLAN.md`, `.cursor/rules/migration-tooling-policy.mdc`, regression tests with documented history, `git log` of `decocms/blocks` itself (PRs and commits cited by number/SHA), the assistant's persistent memory (VTEX/Studio/crypto-key/wrangler/renderJson/NativeWind/images), and the `deco-kv-memory-offload` skill (worker memory / KV offload).*
