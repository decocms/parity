# Browser defaults that Tailwind preflight removes

A source that does not reset the user-agent stylesheet (FastStore v4, most
hand-written themes) renders with UA defaults a Tailwind target zeroes out. The
difference is small per element and everywhere at once: labels half a pixel off,
a grey flash on tap, an input that zooms the page on focus.

Measured on a FastStore v4 → TanStack/Nuvemshop migration. Compare against prod
in the SAME engine — the values below are WebKit's; Chromium's differ.

| Prod behaviour | What preflight does | Fix on the target |
|---|---|---|
| `<button>` keeps UA padding (WebKit: 2px top / 3px bottom), so button labels sit 0.5px off centre | Resets button padding to 0 | `[padding-block:revert]` on the ported buttons, not a guessed `py-*` |
| `-webkit-tap-highlight-color` is the UA default, per control | Leaves it, but ported controls are often `<div>`/`<a>` where the default differs | Set it per control to match prod; check on a real touch emulation |
| Viewport meta is only `width=device-width` | Template ships `initial-scale=1` and friends | Copy prod's meta verbatim; extra keys change zoom behaviour |
| iOS inputs use `font-size: 16px` with `transform: scale(0.8125)` → render at 13px without focus-zoom | A 13px input triggers iOS focus-zoom | Keep the 16px + scale pair, do not "simplify" to 13px |
| Theme CSS uses plain `:hover`, so hover sticks after a tap on touch | Tailwind v4 `hover:` is gated behind `@media (hover:hover)` | Site-wide: `@custom-variant hover (&:hover);` in the CSS entry |
| An element's class list names a utility (`bg-*/70`, `p-*`, `hidden`…) and the same element also matches a legacy theme rule for that property (a modal/dialog/backdrop background, a component class carried over from the source CSS), so prod's computed value is not the one the class suggests | Tailwind v4 emits utilities inside `@layer utilities`; the carried-over theme CSS in `app.css` is usually **unlayered**, and an unlayered rule beats any layered one at any specificity, whatever the order in the file. In v3 both were plain rules and source order decided. Likely: prod's class was already dead there and the port "fixed" it into a visible difference, then took follow-up cards to settle it | Do not edit from the class list. Read prod's computed value first (`getComputedStyle(el).backgroundColor` etc.) and make the candidate equal it. Remove or move the unlayered declaration only when prod's computed value is the utility's; if prod's is the legacy rule, keep it and delete the dead utility. A one-line comment saying which won in prod |

Two traps when reading prod's CSS:

- A rule gated behind `@media (hover:hover)` in prod may be framework default
  CSS that matches zero elements. Query the selector in the live DOM before
  porting it as behaviour.
- `getComputedStyle` reports the UA value, so a capture shows the padding — but
  the source CSS does not contain it. Do not hunt for it in the theme.
