# From deco Fresh to deco on TanStack Start

Causes and fixes by check. Not wired yet: see `SKILL.md`.

- **`cart-reveal-mode-divergence`.** Common causes:
  1. the port swapped the `<a href>` for a `<button>`, or the opposite;
  2. the port dropped the `data-toggle` or `aria-haspopup` that opened the drawer;
  3. the port removed the hover-only handler and kept the fallback link.
- **`click-blocker-parity`** (`click-blocker:invisible`). A drawer, modal or consent section that a signal kept
  closed in the source mounts open, or without content, in the port.
- **`parity benchmark`.** Product to product is a client-side navigation on TanStack and a full page load on
  Fresh. Fresh's trackers never go idle, and its timings vary by up to 2× between separate runs.
