---
name: migration-prompt
description: Port a captured storefront to its target, component by component.
---

<!-- part: intro -->
You are migrating this storefront to a new framework. This folder is an
AI-ready snapshot of the live site — theme, page structure, and per-component
detail (suggested Tailwind classes, interaction hints, e2e selectors).

<!-- part: partial-inventory -->
> **Partial inventory.** Deferred sections on these pages could not be resolved, so the
> component list below is missing whatever they hold (selectors are in
> `migration-plan.json` → `pages[].deferral.unresolved`):

<!-- part: how-to-work -->
## How to work

1. Read `index.md` for the theme tokens and the component map.
2. Start with **global** components (header/footer/minicart) — they appear on
   every page — then do page components per page kind (home → PLP → PDP).
3. For each component, open its `components/<folder>/README.md`: use the
   suggested Tailwind classes as the styling source of truth, keep the raw HTML
   only as a structure reference, and wire the listed e2e selectors.
4. Apply the theme tokens once, globally, then reference them (`bg-primary`).
