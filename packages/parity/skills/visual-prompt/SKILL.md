---
name: visual-prompt
description: Fix the visual differences the heatmap engine measured.
---

<!-- part: method -->
Visual differences between two versions of a storefront, measured by the heatmap engine (`parity heatmap`): a zero-tolerance pixel diff of full-page screenshots, with the pixels prod cannot reproduce across two of its own captures masked out, and each differing region named from the box tree — element, property, px.

<!-- part: goal -->
Prod is always correct. Every difference in cand is a regression to fix, unless explicitly intentional in the migration.

<!-- part: request -->
## What I need from you

Each finding above is a measurement: the element, the property that differs, and both values. Work from those, not from the screenshots.

1. **Fix the property.** `rect.offsetY: 572px → 590px` means something above that element is 18px taller in cand — find the first element on the page whose box differs and fix that; everything below it is the same shift. `font-size`, `color`, `padding`… name the longhand: find the rule that sets it in cand and match prod.
2. **`unattributed`** means the pixels differ but no box-tree delta explains them — check computed styles and the CSS source for the element under that region (`parity section --all --selector <sel>`).
3. **`image-source`** means both sides serve images from different hosts; recompression alone moves pixels, so that region cannot reach zero until both use the same provider. Say so instead of chasing it.
4. **Not compared** pages have no verdict. Re-run them (`parity heatmap --prod <url> --cand <url>`) before calling them clean.
5. **Missing sections** → usually not registered in `registerSections()` in `src/setup.ts`, or the CMS key does not resolve in cand.

Group findings that share a root cause (the same shift on several pages is one fix), and re-verify each fix with `parity heatmap` on the page it touched.

Important: **only change cand**. Prod is the source of truth — never ask to modify prod.
