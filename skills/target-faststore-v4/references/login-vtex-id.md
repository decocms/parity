# FastStore v4: login against VTEX ID, and two accounts on one domain

Load when building sign-in for a FastStore v4 storefront, when login "works" but
the shopper is logged out a moment later, or before any phase where two VTEX
accounts will share a domain.

## Same-origin login (a custom route over VTEX ID)

A custom `/login` page plus an API route (a plugin) works where an iframe cannot:
the hosted login is blocked by `X-Frame-Options: SAMEORIGIN` and third-party
cookies are dropped. Facts that each cost an incident:

- **The session token comes back in the JSON body.** VTEX ID's `validate*` calls
  return it as `authCookie`, not as `Set-Cookie`. The server must re-emit it as a
  first-party **HttpOnly** cookie.
- **The access-key flow must reuse the handshake.** Starting a new one invalidates
  the code already mailed to the shopper. The access-key screen also needs its own
  "wrong code" message, distinct from the credential sign-in error.
- **Never map an unknown upstream status to "invalid credentials".** It makes the
  client retry in a loop. A lockout arrives as a bare 401.
- **`startsWith("/")` is not an open-redirect guard**: `//host` passes. Use a
  same-site-path check, and validate the final output rather than the input (a
  `/.//` value normalises into a protocol-relative URL).
- **`Secure` cannot come from `x-forwarded-proto` on WebOps.** The platform stamps
  `http` on the internal hop. Decide by hostname: every non-local host is `Secure`,
  an unknown host fails safe to `Secure`, handle bracketed IPv6, and use socket
  encryption only as a local-dev fallback. (Early notes assumed the forwarded header
  was reliable; production reversed that.)
- **`/pvt/account` looped forever** until `enableFaststoreMyAccount: true` and
  `loginUrl` pointed at the storefront login route. The default is `false`
  (`discovery.config.default.js`), and the loop only became reachable once sign-in
  worked.

**Verify:** a real sign-in with a real access code, a wrong code, a locked
account, and `?returnUrl=//example.test` and `/.//example.test`; then check the
cookie flags in the browser on the real host, not on localhost.

## Two VTEX accounts on one domain

When the new storefront runs on one account while VTEX ID, the account area and
checkout still belong to the legacy account, the failures arrive one after
another, each hiding the next:

1. carts empty on return from checkout (cookie domain, or checkout on the other account);
2. login answers 403 (the edge in front of the custom host refuses POST and external rewrites);
3. login succeeds and the shopper is logged out immediately (the session was created
   in one account and checked in the other);
4. the handshake cookie has to move into the request body (cookies are dropped on that path);
5. the account page needs a server-side proxy that fetches the legacy page without
   changing the visitor's variant cookie.

**Rule:** before building login, account or checkout, list every service involved
(VTEX ID, MasterData apps such as wishlist and coupon, the account area, checkout)
and the account each one resolves to, and which paths the edge forwards for POST.
Mark every proxy or cookie workaround with its **removal condition**, because it
disappears or becomes a loop when the final domain is rebound. In one pilot the
workarounds were replaced by a single-account arrangement a day after they shipped,
so keep the mechanics out of shared code and in the project's own notes.

See also `edge-routing.md` (method and cookie forwarding), `checkout-and-cookies.md`
and `checkout-skin.md`.
