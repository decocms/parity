# VTEX commerce backend

Causes and fixes by check. Not wired yet: see `SKILL.md`.

- **`sweep-flows`, an account page redirects to login with an active session.** Check that the route's loader or
  middleware reads the session cookie (`VtexIdclientAutCookie`) on the server and not only on the client.
- **`sweep-flows`, logout does not end the session.** Clear the session cookie on the server (VTEX ID logout)
  and invalidate the client's user cache.
- **`sweep-flows`, negative cart total after an invalid quantity.** Clamp the quantity (min 1) in the handler
  before calling the `orderForm`.
- **`sweep-flows`, empty cart after back and forward.** Rehydrate the cart from the `orderForm` or its cookie on
  mount, not only on the add event.
- **`--accept-prod-quirks` (`run`, `journey`).** It exists for a VTEX session quirk: prod's cart is empty after a
  navigation although the add worked (issue #12).
- **Checkout.** `sweep`'s checkout drives VTEX's own checkout-ui. On another checkout it ends inconclusive, and
  only a person's attestation closes that readiness item.
