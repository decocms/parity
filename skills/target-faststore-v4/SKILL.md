---
name: target-faststore-v4
description: Target playbook for VTEX FastStore v4 (@faststore/cli). Load when porting TO faststore-v4 from any source. Covers the 3-point invariant, gates, and hard rules.
---

# Target: VTEX FastStore v4

> A second FastStore target, `skills/target-faststore-deco-file/SKILL.md`, exists for
> clients who want the Deco CMS/Studio as their content source instead of
> the VTEX Headless CMS this skill scaffolds. The two are not a legacy/
> current pair — which one applies is a per-client discovery decision (see
> the ADR in `decocms/context`), not something to switch mid-migration.

Source of truth: `docs/ai-playbooks.md` in the target repo (ALWAYS read it first
if present — it overrides everything here). This skill fills the gap when absent.

## Bootstrapping the target repo

Scaffold by **copying the code** from **`deco-sites/storefront-faststore`** (the deco
FastStore v4 template — same model as `deco-sites/storefront-tanstack`). Clone it, copy
the tree, re-init git, set the new remote. It ships the reusable infra a port needs:
`src/components/ui/atoms` + `ui/organisms`, `src/sdk`, `src/hooks`, a real `src/i18n`
runtime (`useTranslation`), worked `src/components/sections/` patterns, `cms/faststore/`
schemas + whitelists, `scripts/` (sort-cms-whitelists, guards), `docs/` playbooks, and
`.github/` gates — so ports **compose over shared organisms/atoms instead of reinventing**.

The repo itself (does it exist? create it private?) is `repo-setup` step 0 in
`skills/migration-orchestrator/SKILL.md` — check before copying anything.

Do NOT use the bare `vtex-sites/starter.store` unless the template is unavailable — it
has none of the above (only `src/fonts` + `src/themes`), so ports come out monolithic
and can't close the 3-point invariant cleanly (there's no `cms/` tree to write into).

**Config the store**: recover the source VTEX account (the `*.vtexassets.com` subdomain
in `blocks.json`) + locale/currency (from the DOM/`manifest.json`) and set them via env
(`VTEX_STORE_ID`, `VTEX_WORKSPACE`, `CONTENT_SOURCE_PROJECT`) / `discovery.config.js`.
Replace the template's example brand theme (`src/themes/`) + assets with the store's.

**The app runs locally; only real CONTENT needs the account.** `faststore dev`
serves `http://localhost:3000` with zero account access — code renders fine. What
comes from the account is the page/global CONTENT: FastStore fetches it by
documentId at runtime (local `CMS_DATA` only maps slugs→ids; globals/home/landing
re-fetch remotely). So a build is green and the app boots with just code, but real
content requires the VTEX account.

**Content is the Content Platform (CP), not the Headless CMS** (legacy,
`faststore cms-sync`). Schema upload, local `/api/preview`, entry shapes, media:
[`references/content-platform.md`](./references/content-platform.md). A new account or
market (template defaults, locale, starter content, publish order):
[`references/new-market-checklist.md`](./references/new-market-checklist.md).

State this at the target decision: **faststore-v4 needs the client's VTEX account
for real content (CP schema upload + a `faststore` custom app on the orderForm);
the app itself runs locally either way. tanstack-deco renders standalone.**

**Gitignore build output**: `faststore build` copies `.faststore/{public,.next,
lighthouserc.js}` into the repo root. The starter's `.gitignore` misses `public/`
— add `/public/` (and confirm `/.next/`, `/.faststore`) so generated assets don't
leak into every migration commit.

## Cart / Minicart is a UI OVERRIDE, not a CMS section

The cart drawer is NOT a page section — do NOT add it to `CUSTOM_COMPONENTS` or give
it a CMS schema/whitelist. FastStore ships `.faststore/src/components/cart/CartSidebar/
CartSidebar.tsx` (built on `@faststore/ui` `CartSidebar`/`CartSidebarList`/
`CartSidebarFooter` + `useCart`/`useUI`/`useCheckoutButton`). Override it by copying
to `src/components/cart/CartSidebar/` and feeding live `useCart` data — reuse the
captured visual/structure for styling only. A standalone presentational Minicart is
fine as an interim, but wire it through the CartSidebar override, not a section.

## Checkout, cookies, login and edge routing

The checkout is the VTEX Portal's, not the app's, so most of its failures are
account configuration. On a new account diagnose `/checkout` first (loop, 404 or
empty cart). Load one reference for the symptom:

| Reference | Load it when |
|---|---|
| [`references/checkout-and-cookies.md`](./references/checkout-and-cookies.md) | `/checkout` loops or answers 404, or the cart empties after returning from checkout |
| [`references/checkout-skin.md`](./references/checkout-skin.md) | the checkout is unbranded or blank on a new account |
| [`references/edge-routing.md`](./references/edge-routing.md) | a new route, handler or asset fails only on a custom domain behind the legacy edge |
| [`references/login-vtex-id.md`](./references/login-vtex-id.md) | building sign-in, login then instant logout, or two accounts on one domain |

## The 3-point invariant (porting checklist for EVERY section)

Every section must have ALL THREE or the CMS will silently drop it:

1. **Register** in `src/components/index.tsx` — TWO things, both required:
   ```ts
   import MySection from "./sections/MySection/MySection";
   export { default as MySection } from "./sections/MySection/MySection"; // optional named export

   // REQUIRED: the DEFAULT export is the CUSTOM_COMPONENTS map. FastStore's
   // generated `.faststore/src/customizations/src/components` does a DEFAULT
   // import of it. A file with ONLY named exports fails the build:
   //   "Module '…/src/components/index' has no default export".
   const CUSTOM_COMPONENTS = { MySection /* key MUST equal the $componentKey */ };
   export default CUSTOM_COMPONENTS;
   ```
2. **CMS schema** at `cms/faststore/components/cms_component__<sectionname>.jsonc`
   - `$componentKey` = the export key from step 1 (case-sensitive)
   - `$componentTitle` = human label in the CMS
   - Use `required` for fields that are truly required for a valid render
   - **NO** `default`/`defaultValue` to hide absent content (CMS-first principle)
3. **Whitelist entry** in `cms/faststore/pages/cms_content_type__*.jsonc`
   - Sections array must be **alphabetically sorted by `$ref`**
   - Run `node scripts/sort-cms-whitelists.mjs` to fix; it auto-sorts
   - Pre-push hook validates this — a malformed whitelist blocks the push

## Hard rules (from the AGENTS.md of one FastStore v4 store)

- **Mobile-first CSS**: base = mobile, increments with `>=` breakpoints. No desktop-first.
- **Only `--fs-*` tokens**: never hex/rgb/px in components. Check `docs/tokens.md`.
- **Never `:global()` in `.module.scss`**: override atoms via className prop merge.
- **`.faststore/` is READ-ONLY**: override by copying to `src/` — never edit in-place.
- **i18n for every visible string**: no hardcoded user-facing text.
- **Icons**: Phosphor via the `Icon` atom only. No alternative icon libraries.
  ⚠️ FastStore's `icons.svg` sprite spells the delete glyph **`Thrash`** (their typo),
  not `Trash` — use `Thrash` or the icon renders blank.
- **`color-contrast`**: NEVER decide a color for contrast. Add `// TODO: verify with Design`.
- **Atoms DS-aligned**: `Button`, `Icon`, `IconButton`, `LinkButton` from `src/components/ui/atoms/`.
  Never `ButtonBase`, `IconButtonBase`, `LinkButtonBase` (removed).

**More references:** [`security-hardening`](./references/security-hardening.md) (headers, pentest fixes),
[`rendering-performance`](./references/rendering-performance.md) (empty SSR placeholders),
[`css-scss`](./references/css-scss.md) (cascade layers), [`cli-limits`](./references/cli-limits.md).

## Gates (run before signaling done)

```bash
yarn quality:guard    # blocks commit — checks CLS risks, aria-label, img dimensions
bun run check         # or: yarn lint
yarn stylelint "src/**/*.scss"
node scripts/validate-responsive-mixins.mjs
```

## CLI commands

```bash
faststore dev         # localhost:3000 (runs with no account access)
faststore build       # production build
faststore generate    # regenerate schema + TS types (run after adding sections)

# Content — modern path (Content Platform), often wrapped as a repo script:
vtex content ...      # a.k.a. `yarn cms:content` — generate + upload CP schemas
# /api/preview?contentType=…&documentId=…&versionId=…&slug=/&locale=… — preview a CP branch locally

# Content — LEGACY (Headless CMS), only for legacy flows:
faststore cms-sync    # a.k.a. `yarn cms-sync` — sync cms/ folder to Headless CMS
```

## The bench harness route

`/__parity/bench` lets `parity bench` mount a single component in isolation and
compare it without the page as a confounder. The hub adds it once, on the batch's
branch, before the first port (porting's bench step), and tells each porter its
file as `bench_route`: a porter uses it and never writes it, or parallel ports
conflict there. A repository that already has it is left alone. Contract, guard
and a reference implementation for this target:
`skills/knowledge/parity/bench-harness.md`.

## References

- `skills/target-faststore-v4/references/analytics-gtm.md` — GTM/Partytown forwarding, event plumbing, consent gating

## Knowledge references

Most of `skills/knowledge/faststore/*` is written against the **Next** target
(App Router, decofiles) and does not apply here. Two that do, because they are
about the API and the head rather than the renderer:

| Path | When |
|---|---|
| `skills/knowledge/faststore/graphql-extensions.md` | Extending the API — typeDefs that must be `.graphql`, fragments, last-wins schema merge, fail-open resolvers |
| `skills/knowledge/analytics/gtm-porting.md` | Carrying the tag container and the cookie banner across |
| `skills/knowledge/cms/props.md` | Its **shape** rules apply to a FastStore CMS schema too — the annotation table does not |
