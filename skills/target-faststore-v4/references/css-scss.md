# FastStore v4: SCSS cascade layers

Load when a style override or a show/hide helper silently does nothing on a
FastStore component. (The Tailwind v4 ordering issue is a different problem: see
`knowledge/known-issues`, `css-tailwind.md`.)

Rule from the CSS cascade: an **unlayered** rule beats any `@layer` rule at any
specificity, and a later layer beats an earlier one. Two incidents, same cause:

1. Global visibility helpers (`.display-mobile`, `.hidden-mobile`) lived in
   `@layer base` while a card set `display: flex` in `@layer components`; the
   "hidden" copy still rendered (three cards became two plus one with a gap).
   Fix: move the media queries into the component module.
2. A padding override in `@layer components` lost to the Input atom's own rule
   because the atom declares no layer. Fix options: remove the layer from the
   override, raise specificity, or edit the atom. **Prefer the atom**: atoms are the
   source of truth.

For porters: before overriding an atom, read whether it uses layers; never put
show/hide helpers in a layer lower than the components they must beat. Verify with
the computed style in the browser, not by reading the SCSS.
