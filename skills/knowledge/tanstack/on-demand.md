# On-demand cart, account, search and drawers

The pattern behind "no API call on page load" for every per-user surface of a
TanStack + deco storefront, whatever the commerce backend. Generalised from the
VTEX cart rule in `skills/knowledge/vtex/cart.md`; measured on a FastStore v4 →
TanStack/Nuvemshop migration.

## The rule

A page load — SSR or F5 — makes **no cart call and no user call**. The edge
caches one HTML for everyone; anything per-user is fetched when the shopper
first does something that needs it (opens the minicart, adds an item, opens the
account menu, focuses search).

## Hint cookies tell the shell what to draw

The real session cookies are HttpOnly, so client code cannot read them, and
reading them server-side makes the HTML per-user. Set a readable hint cookie
next to each one, from the same server function that changes the real state:

| Hint | Written when | The shell uses it for |
|---|---|---|
| `cart_qty` | add / remove / quantity change / cart fetch | badge count without a cart call |
| `user_hint` | login / logout / session check | "Hello, …" vs "Sign in" without a user call |

**Absent means unknown, not empty/anonymous.** A first visit, a cleared cookie
and an expired hint all look the same; render the neutral state (no badge, a
generic account icon) and let the first interaction resolve it. Treating
"absent" as "0 items" shows an empty badge to a shopper whose cart is full.

Hints carry no secret: a count and a boolean-ish flag. Never put an id, email
or token in one.

## Drawers: static shell, lazy content

- The drawer frame (backdrop, panel, header, close button) is static and part of
  the page, so it opens instantly and its transition runs.
- Its content is loaded on first open via `chunk()` (a dynamic import resolved
  into state), not `React.lazy`. A `Suspense` boundary reveals its fallback on a throttle
  (~300 ms in React's scheduler), so a fast fetch still flashes a skeleton or
  holds the panel empty for a beat; `chunk()` avoids that reveal path.
- Search works the same way: the input is static, suggestions load on focus.

## Checks

- Load the home page with cookies cleared and with hint cookies set: the network
  panel shows no cart/user/session call in either case.
- Open the minicart once: exactly one cart call; open it again: none.
- Fetch a PLP's HTML anonymous and logged-in: same cache headers, same body
  apart from nonces.
