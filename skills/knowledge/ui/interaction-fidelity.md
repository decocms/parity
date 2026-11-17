# Interaction fidelity

The behaviour a migration drops even when the resting frame matches pixel for
pixel. "The header has a crazy hover effect", "it feels different on mobile",
"the menu closes weird" — feedback that arrives after sign-off, because nothing
in the pipeline was looking at it.

## What the tool can and cannot see

`parity states` compares **declared motion** (transition longhands, animation
longhands, resolved `@keyframes` bodies) and **hover effects** (hover each
interactive element, re-read the box tree, diff against rest). Run it on every
interactive component; it is a page-closure gate.

Everything below is what `parity states` does **not** reach, and what the rest of
the capture pipeline actively erases:

- `engine/browser.ts` injects `DISABLE_ANIMATIONS_CSS` into every capture —
  `animation-duration: 0s !important`, `transition-duration: 0s`,
  `scroll-behavior: auto`. Deliberate: it kills screenshot flake. Consequence:
  no screenshot in this tool has ever seen an animation.
- `engine/carousel-stabilizer.ts` force-resets every carousel to slide 0 through
  the Swiper/Splide/slick/KeenSlider APIs before capture. Autoplay, loop and
  snap behaviour are erased, not compared.
- `engine/computed-styles.ts` — the `SECTION_STYLE_KEYS` diff behind
  `parity section --computed-styles` has `transform`, `opacity` and `z-index`,
  and **no** `transition-*` or `animation-*`.
- The scripted e2e flows (`engine/flows/`) do exercise real hover, tap, Escape
  and backdrop clicks, but only along the purchase/cart/search/login journeys.
  `checks/cart-reveal-mode.ts` is the one genuine behavioural-parity check that
  exists — it compares hover-vs-click minicart reveal per viewport.

So: for the categories below, the verification is **the porter reading the source
and reproducing it**, plus a manual pass at two viewports. Do not assume a green
score covers any of it.

## Porting rule

Behaviour is part of the component, not decoration added later. When translating
an interactive component, read the source's CSS **and** its event handlers before
writing the target, and port each row below explicitly. Most of these are
CSS-only in the source — the common failure is reimplementing them in JS in the
target, which costs both fidelity and INP.

## 1. Hover, focus, active

| Detail | What goes wrong |
|---|---|
| Hover image swap on a product card | Ported as a fade when the source is instant (`duration-0`), or as `display: none` instead of `opacity-0` — which defers the `loading="lazy"` fetch until the hover itself, so the second image arrives late |
| The swap is gated at `md:`/`lg:` | Ungated, it fires on touch: the card flickers to the alternate image on tap |
| Card lift / zoom (`-translate-y-2`, `scale-125`) | Dropped, or applied at every breakpoint |
| Mega-menu hover bridge | The source has an invisible pseudo-element spanning the gap between trigger and panel (`before:absolute before:-top-[24px] before:h-[24px]`). Without it the panel closes as the pointer crosses the gap — reads as "the menu is broken" |
| Compound hover | A link's hover colour can depend on three states at once (is this the home page, is the header scrolled, is the header itself hovered). Port the whole matrix, not the simple case |
| `focus-visible` handling | A source that suppresses mouse focus rings while keeping keyboard ones (a `not-focus-visible:outline-none` variant) loses one or the other in the port: persistent ugly outlines, or no keyboard ring at all |
| `cursor: pointer` on `<button>` | Tailwind v4 dropped it from preflight. If the source restores it explicitly, the port must too |
| `disabled:` states | A quantity stepper at min/max, a carousel arrow at the end — `disabled:opacity-40 disabled:cursor-default` is the part that gets dropped |

## 2. Transitions and animations

- **Duration and easing are measured values, not defaults.** A source that opens
  a panel with `animation: … 0.7s ease forwards` is not the same as a 300ms
  transition, and "close enough" is exactly the complaint. Read the computed
  value from the live source, do not infer it from a Tailwind default.
- **A discrete `animation` is not a `transition`.** They differ in how they
  start, whether they can be interrupted, and what happens on the reverse.
- **The deliberate absence of animation is also a parity fact.** A footer chevron
  that rotates with `transition: none` in the source must not gain a 200ms
  rotate in the target. Ported motion that was never there reads as wrong just
  as much as motion that was lost.
- **Scroll-driven animations** (`animation-timeline: view()` / `scroll()`) are
  invisible to a static capture and to a hover probe. Check them by scrolling.
- **Entrance animations paired with skeletons.** If the skeleton carries the same
  entrance class as the real content, the swap is seamless; if the port drops it
  from one of the two, the content jumps.
- **An interpolated Tailwind class emits nothing.** `duration-[${n}s]` built from
  a CMS value is a class name Tailwind never sees at build time — the animation
  silently runs at the default speed. A CMS-driven duration goes through an
  inline CSS custom property.
- **`prefers-reduced-motion`.** If the source honours it anywhere, the port must.
  And see §4 — a reduced-motion path can leave an overlay mounted forever.

## 3. Carousels and sliders

The stabilizer resets these before capture, so **nothing here is measured**.

- **Native scroll-snap is usually the whole mechanism**: `snap-x
  snap-mandatory scroll-smooth` plus `scroll-px-*` so snap positions clear the
  container padding. Drop the `scroll-px` and the last card jams against the
  viewport edge.
- **Arrow enabled/disabled state** is computed from scroll offsets
  (`scrollLeft <= threshold`, `scrollLeft + clientWidth >= scrollWidth - 1`) on
  a passive scroll listener. Ports frequently ship arrows that are never
  disabled.
- **Advance step: per page or per item?** A source that derives "items per page"
  at click time from how many items currently intersect the container gives
  responsive paging with no breakpoint config. Port it as a fixed per-item step
  and every arrow click moves one card instead of a row.
- **Autoplay** interval, and whether `infinite` means real wrap-around or merely
  suppressing the disabled attribute on the arrows.
- **Deferred images inside the carousel.** If offscreen slides render with a
  placeholder and a `media="not all"` source that JS promotes later, the
  promotion must happen **before** the programmatic scroll — a dot or arrow
  click jumps straight there and an observer would only fire after the smooth
  scroll finished.
- **Mobile relies on native touch**; arrows are often desktop-only. Do not add a
  drag-to-scroll implementation the source does not have.
- **Progress bar semantics**: a scrollbar thumb (width = visible fraction, left =
  scrolled-past fraction) is not a single 0–1 "how far" fraction.
- **Dots must not use `scrollIntoView`.** It scrolls every scrollable ancestor,
  the page included, so an autoplaying slider drags the window back to itself
  on every tick. Set the track's `scrollLeft` (or `scrollTo` on the track).

## 4. Overlays — drawer, modal, minicart, menu

The densest source of "it works but feels broken".

- **Body scroll lock must be reference-counted.** Each overlay running its own
  `previous = body.style.overflow; body.style.overflow = 'hidden'` breaks the
  instant two overlap: the second captures `'hidden'` as its "previous", so
  closing the inner one restores `'hidden'` and the page stays locked forever.
- **The lock is more than `overflow`.** `documentElement.overflow`,
  `body.overflow`, `position: fixed`, `top: -<scrollY>px`, `left`, `right`,
  `width: 100%`, plus `padding-right` compensation for the scrollbar width.
  Skip the compensation and the content box widens when the drawer opens, which
  re-wraps a two-line title and reads as the page "flicking".
- **Scope `scrollbar-gutter: stable` to the lock.** A permanent
  `html { scrollbar-gutter: stable }` reserves ~15px even where the scrollbar
  is overlay or hidden, so every page is narrower than prod at rest. Apply it
  only while a lock is active (a class the lock sets on `<html>`). daisyUI sets
  the gutter on `:root` whenever a drawer toggle is checked — a daisyUI drawer
  open with no other overlay is a gutter source too
  (`parity css-trace --selector html --filter scrollbar-gutter` finds it).
- **Focus trap and focus restore.** First focusable focused on open, Tab and
  Shift+Tab cycled inside, and the previously focused element refocused on
  close. Plus `role="dialog" aria-modal="true"` and a label.
- **Escape closes.** Cheap, and missing in ports more often than not.
- **Backdrop click closes**, and the backdrop is the right element to click.
- **Mount/unmount choreography.** A `requestAnimationFrame` between mount and
  the visible class is what makes the enter transition run instead of snapping.
  On close, `onTransitionEnd` unmounts — **with a timeout fallback**, because
  under `prefers-reduced-motion` the transition is disabled and the event never
  fires, leaving an invisible full-screen overlay that swallows every click.
- **Dismiss on viewport change.** A mobile-only drawer left open while the
  viewport crosses into desktop leaves an invisible dialog and an active scroll
  lock behind a `lg:hidden` rule.
- **Close on route change.** A modal that survives a client-side navigation is a
  ported bug.
- **Drag-to-close bottom sheets** (mobile): the gesture binds to the grabber
  strip only, not the whole panel, or drag and scroll steal each other's
  pointer; and the transform is written imperatively to `style.transform`,
  because routing pointermove through component state re-renders the list every
  frame.
- **Lazy sub-trees.** If the source only renders the cart/menu contents once
  opened, porting it as always-rendered moves that whole subtree into the
  initial hydration chunk.

## 5. Desktop vs mobile divergence

- **Hide-on-scroll header**, and its interaction with the scroll lock. Locking
  sets `position: fixed` and collapses `scrollY` to 0, firing a scroll event;
  unlocking calls `scrollTo(0, saved)`, firing a second one whose displacement
  from that 0 anchor is the entire saved offset. Result: closing the cart after
  scrolling reads as "scrolled down 1400px" and instantly hides the header. The
  suppression flag has to be read **synchronously** from the lock module, not
  from component state — the restore's scroll event fires during effect cleanup,
  before any re-render.
- **Two nested elements, two transforms.** The sticky wrapper carries the lock
  offset with no transition; the inner element carries the hide translate with
  the transition. Merging them makes the two clobber each other.
- **Header height tokens must exclude a non-sticky promo row** — it scrolls away,
  so it must not be part of a `100vh - header` calculation.
- **A "scrolled"/"folded" header state** is a data attribute or body class set by
  one listener, with everything downstream as a CSS variant. If the target's
  variant is not declared, every usage of it silently emits nothing.
- **Touch vs pointer.** Feature-detect with `matchMedia('(pointer: coarse)')`,
  not a width breakpoint, for gesture affordances.
- **Behaviour that differs by breakpoint is still behaviour.** Reproduce it at
  both, and verify at both. Layout that matches at 1440 and behaves differently
  at 390 is the most common shape of this defect.

## 6. Micro-interactions

- **Toast**: auto-dismiss duration (a reading-time heuristic proportional to
  message length is common), exit animation before removal, swipe-to-dismiss on
  coarse pointers with its own threshold, and the detail that the finger-follow
  is untransitioned while only the snap-back animates.
- **Add-to-cart feedback**: a **local** loading signal. Reusing the cart's global
  loading state makes the button spin during an unrelated shipping-simulation
  query.
- **Quantity stepper**: disabled styling at min and max, and Enter committing a
  typed value.
- **Form validation**: when the message appears (blur, submit, live), and whether
  the field keeps focus.
- **PDP image zoom**: hover-zoom vs click-to-modal vs pinch, and which one the
  source does at which viewport.
- **Range slider thumbs** are hand-restyled per engine — `::-webkit-slider-thumb`
  **and** `::-moz-range-thumb`, with `pointer-events: auto` on the thumb when the
  track is `pointer-events: none`, and the value label non-interactive so it
  cannot eat the drag.

## 7. Behaviour that is also accessibility

Easy to lose, cheap to keep, and the thing an audit flags later:

- `aria-expanded` on **every** disclosure — including hover-driven ones, which
  still report state.
- `aria-controls` pointing at the panel id.
- Labelled carousel controls (`aria-label` on prev/next and on each dot). Baking
  the labels into the primitive means no caller can forget.
- Decorative layers marked `alt="" aria-hidden` **and** `pointer-events-none` —
  a hover image that intercepts the card's own link is a broken card.
- Keyboard navigation on menus and carousels.
- Explicit `role="banner"` when a header sits somewhere that would lose the
  implicit role.

## Checklist for an interactive component

Run at **two viewports** (390 and 1440), against prod and cand side by side:

- [ ] `parity states` clean — no lost hover effect, no `missing-transition`.
- [ ] Hover states reproduced including the `md:`/`lg:` gate and the
      instant-vs-animated distinction.
- [ ] Focus-visible behaviour matches; keyboard focus ring present.
- [ ] Disabled states present at their boundaries.
- [ ] Animations: duration and easing read from the source, not defaulted; no
      animation added that the source does not have.
- [ ] Carousel: snap, snap padding, arrow disabled state, advance step, autoplay,
      deferred-image promotion order.
- [ ] Overlay: open, close by backdrop, close by Escape, focus trapped, focus
      restored, scroll locked and released (test **two** overlays stacked), no
      layout shift on open, closes on route change and on viewport change.
- [ ] Mobile gestures reproduced or deliberately absent, matching the source.
- [ ] Sticky/hide-on-scroll header verified **with an overlay open and closed**.
- [ ] `aria-expanded` / `aria-controls` / control labels present.
- [ ] `prefers-reduced-motion` path verified — including that overlays still
      unmount.

## Related

`skills/knowledge/tanstack/responsive-device.md` (why device branching belongs in
CSS), `skills/knowledge/tanstack/react-hooks-patterns.md` (signal → state for
tabs, filters, slider index), `agents/porter.md` rule 1.

Open work that would move some of this from "read the source" to "measured":
issue #201 (per-viewport component capture) and #202 (live interaction/motion
capture, pointer exercising).
