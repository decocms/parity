# FastStore v4: a new account or market

Load when cloning the template for another market or account, when a deploy of a
fresh account fails in prerender, when parity reports "regressions" that are really
the template's own market, or before publishing new sections.

## Defaults are the template's market

A deploy with no overrides declared the template's locale, currency, country,
document `lang`, postal-code field and a placeholder GTM container, so every parity
check against production reported false regressions. It recurred on three markets.

Set, **per WebOps project**: store id, workspace, currency, locale, country,
channel, GTM id, and every `NEXT_PUBLIC_*` variable. Those are inlined at build, so
a **redeploy is required**; two commits that "set the defaults" had no rebuild and
the compiled values still disagreed with the live site. Check the built output, not
the source.

- `STORE_URL`, `NEXT_PUBLIC_CHECKOUT_URL` and `LOGIN_URL` stay **empty until
  cutover**, so the preview is not indexed.
- The CP store id is not the account and not the workspace: discover it through the
  entries API.
- Before go-live, write content to the main CMS branch; afterwards use a branch and
  publish.
- Cypress needs `NEXT_PUBLIC_STORE_ID` too, or a preview build tests the wrong store.
- Remove region and country literals from components and use schema defaults; a
  region selector otherwise falls back to the first market's provinces.
- `lang` on the document comes from `storeConfig.session.locale`.
- App credentials used for server-side MasterData access need read and write scopes.

## Locale model

Localization can only be enabled with the Content Platform as content source
(`checkAndValidateLocalization` in `@faststore/cli`, read in 4.11.3).
`faststore generate-i18n` fetches the account's locales and writes the localization
section into the store config, so a repo that never ran it has none; commit its
rewrite of `discovery.config` deliberately. With localization off, `next.config` runs
single-locale mode. A bundle compiled with the template's market can look right
because runtime env and CMS content override it.

A locale-prefixed 404 on an API path (`/<locale>/api/...`) has two readings that were
not reconciled: the 404 `EmptyState` builds `/${locale}${asPath}` unconditionally
(cosmetic), versus the path being routed outside the repo. Check the route list
before debugging the edge.

## A new account's starter content can fail the prerender

Builds of two new accounts failed for weeks. Early readings blamed the GraphQL
authorization scan, a missing local config, store config. Root cause, reproduced in
isolation: the starter home entry's Newsletter section has `privacyPolicy` as Lexical
rich text, prerendering it needs a DOM implementation the static-generation worker
lacks, and the published schema lacked most components the demo entries use.

- Back up the entries, remove the Newsletter section and the unpublished components
  from the home entry, commit to the CMS main branch.
- On any new account, diff the demo entries against the published schema **before the
  first build**, replace the starter templates (pdp, search, login, 404, 500) with the
  reference market's, and republish the schema.
- Read the build log's **last phase** first (prerender, security scan, build) before
  theorising. The content fix was not confirmed on every account at the time of
  writing.

## Publish order for new sections

A preview of a CMS branch runs **production code**: new components do not exist
there and existing ones ignore the new fields. Publishing the branch before the code
is deployed exposes a broken page. Order: fix the preview build, merge, release to
main, publish the CMS branch, then republish the schema (per market: new fields do
not appear in the editor until it is). Schema publication across markets must
preserve each market's component configuration.
