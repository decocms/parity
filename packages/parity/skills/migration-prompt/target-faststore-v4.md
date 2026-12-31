## Target: VTEX FastStore (v4)

Generate the migrated storefront as a FastStore v4 project. Do NOT hand-roll the
scaffold — use the official CLI, then fill in sections from the components below.

### Setup (once)
- Requirements + project setup: https://developers.vtex.com/docs/guides/faststore/getting-started-requirements
- Project structure overview: https://developers.vtex.com/docs/guides/faststore/project-structure-overview
- `yarn install` then `yarn dev` → dev store at http://localhost:3000

### CLI (@faststore/cli)
- `faststore dev` — local dev server (localhost:3000)
- `faststore build` — production build
- `faststore generate` — regenerate schema + TS types after changes
- `faststore cms-sync` — sync the `cms/` folder with the Headless CMS

### Styling — IMPORTANT: FastStore does NOT use Tailwind
FastStore v4 styles with **SCSS design tokens + `data-fs-*` attributes**, not
utility classes. The Tailwind classes in each component README are a convenience
approximation — treat the **raw computed styles in manifest.json as the source
of truth** for exact values. Package split: `@faststore/components` (structure/
behavior, unstyled) · `@faststore/ui` (styles + design tokens) · `@faststore/core`
(sections/pages).

- **Theme** → a starter `custom-theme.scss` was generated in this snapshot from
  the extracted brand tokens. Drop it in `src/themes/` and refine. Token map used:

  | Extracted | FastStore global token |
  | --- | --- |
  | primary | `--fs-color-primary-bkg` |
  | secondary | `--fs-color-accent-0` |
  | text | `--fs-color-text` |
  | background | `--fs-color-body-bkg` |
  | font (body/title) | `--fs-text-face-body` / `--fs-text-face-title` |
  | radius | `--fs-border-radius-medium` |
  | shadow | `--fs-shadow` |
  | breakpoints | `--fs-grid-breakpoint-phone|tablet|notebook|desktop` |

  Do NOT override `--fs-spacing-*`/`--fs-text-size-*` (structural scale).
  Global tokens: https://developers.vtex.com/docs/guides/faststore/global-tokens-overview
- **Per-component styling** → override via each component's `data-fs-*` attribute
  in SCSS (e.g. `[data-fs-product-shelf]`), not utility classes.
  Styling a component: https://developers.vtex.com/docs/guides/faststore/using-themes-components

### Icons — Phosphor
FastStore ships Phosphor icons via the `<Icon>` component (`data-fs-icon`, `weight`
prop: thin|light|regular|bold). Map each entry in this snapshot's **icon inventory**
to a Phosphor icon id; add any missing ones as custom icons.
- Iconography: https://developers.vtex.com/docs/guides/faststore/reference-icons
- Adding custom icons: https://developers.vtex.com/docs/guides/faststore/atoms-icon

### Brand assets
- Logo + favicon (and apple-touch-icon / OG image) were downloaded to `assets/`
  in this snapshot — drop them into the FastStore project's `public/` and wire the
  logo into the Navbar/Header section.

### Where components go — section structure
Each detected component → a FastStore section:
- `src/components/sections/<SectionName>/<SectionName>.tsx` (the React section)
- register it in `src/components/index.tsx`, whose DEFAULT export is the components map
- its CMS schema in `cms/faststore/components/cms_component__<sectionname>.jsonc`, and its
  entry in the page content type's whitelist, `cms/faststore/pages/cms_content_type__*.jsonc`
- **Global components** (header/footer/minicart) render on every page;
  **page components** (home/PLP/PDP) go into the matching page content type.
- Schemas reach the Admin through the Content Platform (`vtex content …`, often `yarn cms:content`);
  `faststore cms-sync` is the legacy Headless CMS path.
- Splitting a legacy CMS structure into components/content-types is supported by
  `vtex content split-components` and `vtex content split-content-types`.
- Creating a section: https://developers.vtex.com/docs/guides/faststore/building-sections-creating-a-new-section
- Headless CMS model: https://developers.vtex.com/docs/guides/faststore/headless-cms-overview
- Creating sections: https://developers.vtex.com/docs/guides/faststore/creating-a-new-section-and-content-type

### e2e
Use the suggested selectors (per component, mapped to known commerce keys) to
seed Playwright/Cypress smoke tests on the migrated store.
