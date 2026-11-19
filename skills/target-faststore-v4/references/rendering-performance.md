# FastStore v4: SSR ships empty placeholders, core patches, CLS

Load when parity reports "0 chars of text" or no header/footer landmarks in a
FastStore page's static HTML, or when CLS and LCP are worse than the source.

On this target an empty static HTML is a **real defect**, not a parity false
positive. Measured on one home page: static HTML with 0 chars of text, 4 `h2` of 19,
CLS 0.002 to 0.154 and LCP 176 ms to 1.98 s.

## Cause (read in `@faststore/core` 4.11.3, same shape since 4.5)

`RenderSections` wraps every section in `LazyLoadingSection` and then
`ViewportObserver` (`src/components/cms/`). Its visibility state starts `false` and
flips in an effect, so the server HTML contains a fixed 823 px placeholder instead of
the section; `isInteractive` comes from `useTTI`, also `false` during SSR. Only
`CartSidebar`, `RegionModal` and `RegionSlider` are special-cased (the
`SECTIONS_OUT_OF_VIEWPORT` list, loaded on demand). `neverDefer` / `LoadingFallback`
do not exist in this stack.

The code does honour a per-section `data.skipLazyLoadingSection` flag (and a
`skipLazyLoading` prop on `RenderSectionsBase`, meant for authenticated above-the-fold
pages such as My Account). A section that must be in the HTML, such as the navbar and
footer, can set the flag in its CMS data if the schema exposes it. The first project
instead patched core to widen an always-interactive list; no such list exists in any
published core 4.5 to 4.11 that was checked, so re-derive the patch against the
version in use rather than copying it.

## Fixes that were measured

(`patch-package` on core, each with an audit date and a removal condition.)

- Render the global sections that must be in the HTML (navbar, footer, region bar)
  eagerly.
- Move above-the-fold overlays (region popover, toast) to the out-of-viewport list:
  CLS 0.803 to 0.
- Drop core's static imports of sections the site overrides: they keep their
  render-blocking CSS in the build. Render-blocking CSS -47% raw / -37% gzip, payload
  5 MB to 1 MB, Lighthouse 41 to 80 across three PRs.
- Other core defects patched the same way: searchable empty-state CLS, gallery layout
  thrash, an SEO title fallback for empty collection titles.
- A client-only carousel (Swiper) gains its height after mount, so an `aspect-ratio`
  CSS fix did not remove its CLS.

## Verify

`curl` the page and count text and landmarks in the static HTML (header, footer,
`h1`, `h2`s), then run a lab CLS/LCP pass on the home and a PLP; compare with the
source. Re-check after every core bump.
