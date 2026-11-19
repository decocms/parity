# FastStore v4: security headers and hardening

Load before a security review or pentest of a FastStore v4 storefront, or when a
header you configured never shows up in a response.

## Headers set in `discovery.config.js` never reach responses

An August note concluded that headers were "an infrastructure ticket, not doable in
the repo" (the storefront is served by WebOps, `vercel.json` is dead code). A
November pentest reversed it. In `@faststore/core` 4.11.3 `next.config.js` forwards
`redirects` and `rewrites` from the merged store config but **no `headers`**
(read in the tarball), so a `headers()` entry in `discovery.config.js` is silently
ignored.

**Method (recommended): patch core with `patch-package`**, one line
(`headers: storeConfig.headers`) in `next.config.js`, applied in `postinstall`.
**Keep the removal condition** in the patch note: remove it once a core release
forwards `headers` (check each core bump; a stale patch fails the build late). Rerun
the cart and minicart suites after patching core.

Baseline that shipped: HSTS, `nosniff`, `X-Frame-Options`, `Referrer-Policy`,
`Permissions-Policy`, COOP/CORP and a report-only CSP, **excluding `/checkout` and
the login route**. If the CMS preview needs framing, use CSP `frame-ancestors` with
an allowlist instead of DENY/SAMEORIGIN.

**Trap:** a negative-lookahead `source` such as `/((?!checkout|entrar).*)` did not
match `/` in the deployed build, so the home page had no headers until an explicit
`{ source: "/" }` entry was added. It looked like an infrastructure gap.

**Verify** with `curl -sI` on `/`, a PLP, a PDP, search and the 404.

## Hardening that was fixed in the repo

- **Client-supplied identity in BFF mutations** (product registration, account
  update, consent): the endpoints took a user id, access token and e-mail from the
  client with no session check. Replaced by a server-sealed OTP session (AES-GCM,
  30-minute lifetime embedded, e-mail normalised, bound to the session e-mail), later
  moved from the GraphQL body to an HttpOnly cookie. In core 4.11.1
  `ctx.storage.cookies.set` becomes `Set-Cookie` only on successful responses, not on
  GraphQL errors; filter that cookie out before forwarding upstream in both the HTTP
  client and the IO client; rejections return HTTP 200 with an error field because the
  FastStore client expects that.
- **`returnUrl` guard passed `/.//`**: normalisation hid the `//` from the origin
  check while returning it. Validate the **final output**, not the input.
- **A store id used to build a third-party URL was not allow-listed** (`//` and `..`
  bypassed it). Allow-list it.
- **Legacy `pub/logout`**, used by the checkout "not me" link, was rejected by the
  proxy allowlist (a 404 page). Add it.

## What is out of repo scope

Findings in the checkout UI (an injectable `publicEndpoint` parameter, a postMessage
DOM XSS) and in My Account / My Orders (an iframe of the IO `/account` app: price
rounding, mobile back button) belong to the platform vendor. Decide repo versus
platform scope **before** filing a card. Pentest payloads and report text are
intentionally not reproduced.
