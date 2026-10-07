# CSS / Tailwind


No row in this category has (or can have) a fix in the framework — they are behaviours of
Tailwind v4/DaisyUI upstream, or authoring errors in the site's theme/CSS conversion.

| Symptom | Root cause | Fix in the framework | How to validate |
|---|---|---|---|
| DaisyUI colors swapped (base-100 inverted, invented accent) | The theme conversion maps semantic slots wrong — already leaked into 3 migrations before being caught | ❌ No fix in the framework — authoring error in the site's theme conversion. `.agents/skills/deco-to-tanstack-migration/references/css-styling.md:278-306` | Compare the value of each DaisyUI slot (`--p`, `--s`, `--a`, `--b1`...) against the original theme, not just visually |
| Page renders dark in a browser/headless with a dark preference, even with a "fixed" theme | The DaisyUI v5 default plugin bundles a second dark theme via `prefers-color-scheme` | ❌ No fix in the framework — upstream DaisyUI v5 plugin behaviour | Force `prefers-color-scheme: dark` in the test and compare the compiled CSS for a duplicated `--color-accent` |
| Wide banner cropped into an illegible sliver | A single `DEFAULT_ASPECT_RATIO` does not serve a near-square banner and a 1920×150 banner at the same time | ❌ No fix in the framework — site component constant | Test the largest and the smallest banner aspect ratio of the real site |
| Padding/margin does not apply in the expected order on medium screens | `md:px-6` (shorthand→`padding-inline`) vs `sm:pl-0` (longhand→`padding-inline-start`) are different CSS properties in Tailwind v4 | ❌ No fix in the framework — upstream Tailwind v4 cascade behaviour | Test intermediate breakpoints visually, not just mobile/desktop |
| SVG icons with a theme color turn black | `oklch(var(--x))` is invalid when `--x` holds a hex, not a triplet | ❌ No fix in the framework — authoring error in the site's theme tokens | Inspect the computed CSS of any themed icon |
| Unstyled page, console full of "unknown utility class" | The site's custom `theme.extend.colors`/`fontFamily` was not migrated to the `app.css` scaffold | ❌ No fix in the framework — migration gap in the site's `app.css` | Diff the original `tailwind.config` against the new `app.css` |
| A `@layer components` class does not apply via `@apply` | Tailwind v4 no longer supports that pattern | ❌ No fix in the framework — upstream Tailwind v4 limitation | Grep for `@apply` inside `@layer components` |
