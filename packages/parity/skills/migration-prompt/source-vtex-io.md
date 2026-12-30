## Source: VTEX IO (Store Framework)
The storefront is DECLARATIVE: `store/blocks/**/*.{json,jsonc}` define block
trees keyed by block id (`store.home`, `flex-layout.row#deals`). A block's
`props` is the merchant's CMS content; its structure/behavior comes from a
VTEX app (`vtex.store-components`, `vtex.product-summary`, …) — there is no
per-block React source in this repo to copy. Rebuild each app-provided block as
a native component on the target, and carry the props across as CMS content. The
live `parity migrate` capture (`window.__RUNTIME__`) resolves the SAME block
tree with real content, so use it to fill in props the static files leave as
CMS placeholders.
