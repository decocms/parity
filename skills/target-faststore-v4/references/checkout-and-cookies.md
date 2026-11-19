# FastStore v4: checkout and cookies

The checkout page is **not** part of the Next app: it is the VTEX Portal
checkout, served from the account's own host. Everything here is about the seam
between the two. Do the diagnosis below as the first step of the checkout phase
on any new account; two of the three causes are account configuration, not code.

Facts below were measured on `@faststore/core` 4.x (4.7 to 4.11) and read back
in the 4.11.3 sources where a file is cited; paths are relative to that package.

## Diagnose by what `/checkout` answers

| What you see | Cause | Section |
|---|---|---|
| The page reloads dozens of times after "buy" (Cypress reports more than 20 redirects, headless tools lose the execution context); `/checkout` is a 200 whose `__NEXT_DATA__` has no orderForm payload | The checkout URL resolves to the app itself | 1 |
| 404 "Loja nao encontrada" on `/checkout` and `/files/*` while Catalog, GraphQL and Admin answer | The Portal default site was cloned with a `siteName` | 2 |
| Checkout opens but the cart is empty after coming back to the store | One of three causes | 3 |
| Checkout opens blank or unbranded | The skin lives in the account's Portal files | `checkout-skin.md` |

## 1. The checkout URL must never resolve to the app's own `/checkout`

On `*.vtex.app` previews every path is served by the FastStore Next app, so
`${storeUrl}/checkout` is the app itself. The real checkout lives on the
account's `myvtex.com` / `vtexcommercestable` host.

A second, subtler cause: `discovery.config.js` read a plain `CHECKOUT_URL`, but
that file also runs in the browser bundle, where Next inlines only
`NEXT_PUBLIC_*`. The variable was `undefined` in the browser, so the fallback
fired even though WebOps had it set (`redirectToCheckout` in
`src/sdk/cart/redirectToCheckout.ts` reads `storeConfig.checkoutUrl` client-side).

**Fix:** read `NEXT_PUBLIC_CHECKOUT_URL`, set it per account in WebOps (it is
inlined at build, so rebuild), and delete the unprefixed variable.
**Verify** with a `cy.request` header check, not by navigating: the response
headers (`x-powered-by`, `x-vtex-janus-router-backend-app`) must show the Portal
backend, not Next. A navigation test hangs exactly when the bug is present.

## 2. A new account answers "Loja nao encontrada"

The Portal "default" site record had been cloned from the IO account with
`siteName` set to the IO store's name, so Portal routing excludes the FastStore
endpoints. License Manager and legacy-CMS bindings are red herrings: hours were
spent there on two accounts.

**Fix:** `PUT /api/portal/pvt/sites/default` with `siteName: ""` (admin
credentials), then read it back. Recovery showed within about 20 seconds and was
independent of deleting any binding. Reproduced on two accounts.
**Verify:** status of `/checkout` and `/files/checkout6-custom.css`: 404 "Loja
nao encontrada" is this; 200 is fine; a redirect loop is section 1.

## 3. The cart empties after returning from checkout

The same symptom has three distinct causes. Check them in this order.

1. **Wrong account in the checkout URL.** Read the host of `NEXT_PUBLIC_CHECKOUT_URL`.
2. **The store host is not a registered binding of the account.** VTEX sets the
   `checkout.vtex.com` orderForm cookie on its own default domain when
   `X-Forwarded-Host` is not a registered binding, and the store host cannot read it.
   On return, `validateCart` finds no cookie, creates a new empty orderForm and,
   with `shouldSplitItem`, drops the optimistic items. Measured by sending the same
   checkout call with three forwarded-host values: the registered binding got
   cookies on that domain; two unregistered production hosts got cookies on the
   account's default commerce domain.
3. **Several `Set-Cookie` headers collapsed into one** by `Headers.entries()`.
   That is a framework defect, already fixed: see `knowledge/known-issues`
   (`async-ssr-hydration.md`).

What core does and does not do for cause 2, as of 4.11.3:

- `redirectToCheckout` appends `orderFormId` to the checkout URL only when the
  host contains `.vtex.app` or `localhost`. On a production domain the cart id
  is not carried across.
- `normalizeSetCookieDomain` (`src/pages/api/graphql.ts`) makes returned cookies
  host-only only when the forwarded host ends in `localhost`, `.vtex.app` or
  `.localhost` (`src/utils/trustedForwardedHost.ts:9-13`). On any other host the
  VTEX `Domain` attribute stays.

**The real fix is registering the production host as a binding of the account
before cutover.** Until then, a bridge was needed: a `patch-package` patch on
core that treats the production host as safe for host-only cookies and carries
the `orderFormId` in the query string across the boundary. It is explicitly
temporary, tied to the core version (re-derive it from the two functions above
instead of copying it), and the first attempt did not work: deploy it to a
preview and prove the cart survives before trusting it. Write its removal
condition (the binding is registered) next to the patch.

**One-curl check for cause 2:** send the checkout call with the production host
in `X-Forwarded-Host` and read the cookie `Domain` in the response; it must be
the production domain.
**Verify end to end** on the final host: add to cart, go to checkout, return,
reload.

On the TanStack target the nearest equivalent is the checkout proxy
(`rewriteCookieDomain`, default on, in `@decocms/apps-vtex`); what VTEX answers
for an unregistered host through that proxy was not verified.
