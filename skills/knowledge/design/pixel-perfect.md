# Pixel-perfect from a design file

Rules learned making a hand-coded HTML + Tailwind page equal to its Figma frame (0 real error
pixels; the only differing pixels were antialiased edges). Each rule below was a real defect found by
the judge, not a guess. Read it when a candidate must match a design node, not when a design is only
a loose reference.

## The method

1. Render the frame (`parity design render <node> --scale 2`) and the candidate at the same size
   and the same device pixel ratio. Different ratios differ on every edge by construction.
2. Judge with `parity design diff --frame <node> --cand <url>` (or `parity plan audit` on a
   component with a design node). Exit 0 identical, 1 differs, 2 inconclusive. The judge is
   edge-tolerant: it accepts a pixel that is a blend of its neighbours (the same outline drawn by
   two rasterisers) and fails a moved element, a wrong colour, a missing glyph.
3. Read `approve.png` (design | candidate | heatmap, red = real, yellow = accepted edge). Fix the
   biggest red region, re-run. Do not tune by eye: the heatmap names the element.
4. Before and after: record the real-error count and percentage per round. A round that does not
   lower it was a guess. Rounds that moved a text or image by a fraction of a pixel look like
   nothing in a screenshot and are the bulk of the work.
5. A `differs` you cannot explain: shift each element by 1-2 device px and see whether the error
   drops (`src/design/shift.ts`). If a shift explains it, the element is in the wrong place.
6. Control test for the judge itself: break the candidate on purpose (text 1px lower, a colour a
   few units off, a photo 1px aside, an icon missing). All four must come back red.

## Values: use what Figma draws

- `parity design inspect <node>` shows the resolved tree. Prefer it over a property read: a colour
  bound to a variable can have a stale cached paint, and a text can be drawn at a size different
  from its stored size property when the size is baked into the saved glyphs. Take the drawn value.
- A border can be per side (a strip with a border only at the bottom). Do not write `border`.
- U+2028 (shift+enter) inside a text is a line break: emit `<br>`.
- A hidden layer is not drawn and must not be coded.

## Fonts

- A font family name in a design file is not a guarantee of the font in production: the same
  name can be a different cut (a condensed face about 10% narrower), and one file can hold several
  fonts under one name (the font digest tells them apart). Ask for the file the designer uses.
- When it is not available, `parity design assets --only fonts` rebuilds a usable font from the
  glyph outlines saved in the file (advance, cap height, kerning pairs). Text width then matches.
  That font is a SUBSET: it holds only the characters the design's text uses, so any other copy
  (CMS content, a new price) falls back to another face. It is a measuring aid, not a font to ship:
  production uses the licensed font files.

## Figma roundings, reproduced in CSS

- Text with leading trim: `text-box: trim-both cap alphabetic`, and a block height of
  `round(nearest, 1cap, 1px)` (plus `1lh` per extra line). Figma rounds the text box.
- Auto-width text: the width is the `ceil` of the line width. A short script after layout can set it.
- An INSIDE border takes no space: `box-shadow: inset 0 0 0 Npx`.
- Grey text: `-webkit-font-smoothing: antialiased`.

## Chrome roundings, undone with transform

- Chrome rounds fractional positions (centring 31px in 40px gives 4.5) and places text only in
  steps of half a CSS px, even with a transform. Measure the offset, then nudge with a transform
  utility (`translateY(-0.5px)`); it is a measured correction, not a style.

## Images

- A fractional `background-position` is rounded, so never let the browser resample. Deliver each
  image already at its exact size and position at 2x (`parity design assets --only images` bakes
  them), as an image CDN would.
- Figma's filter: area average when shrinking, nearest neighbour when enlarging, in ONE pass.
  Shrinking and then offsetting blurs; that alone made most photos wrong.
- Icons inside instances have no node id: render with `--layer <name>`.

## What not to do

- Do not accept a global threshold ("under 1% is fine"). A page can be 99% right and have its
  price in the wrong colour. The judge counts real errors, and the count is the gate.
- Do not compare a design link or a screenshot of a wrong-sized viewport: size mismatch beyond
  2 device px is `inconclusive`, which is not a pass.
