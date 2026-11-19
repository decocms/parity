# FastStore v4: new routes behind an edge that belongs to the old store

Load when the FastStore app is served on a domain whose edge or router still
belongs to the legacy store (A/B ratio, gradual cutover), and a new route, API
handler or asset misbehaves only on the custom host.

Each new path must be tested on the custom host for three things: the **method**
the edge lets through, whether the **Cookie header** arrives, and **where the
path is routed**. The behaviours below were measured with `curl`, from outside;
the edge's own configuration was not readable, so the explanations are inferences
from the contrast between paths. Test, do not assume.

## What was measured

| Path | Observation | Consequence |
|---|---|---|
| `/api/fs/*` | The edge allowed only GET/HEAD (403 "only cacheable requests"); the app's own host allowed POST | A POST handler works on the preview host and fails on the custom one |
| Page paths, including a logout page route | Received no `Cookie` header, so the session survived a "logout" (a GET answered 302 with no `Set-Cookie`) | Cookie-clearing and cookie-reading page routes do nothing |
| A path under the platform's already-forwarded auth prefix (`/api/vtexid/*`) | Received cookies and could expire them (302 with `Set-Cookie` on the host-only and domain variants) | The contrast above: the edge seems to forward cookies only for configured prefixes |
| `/api/plugins/*` (custom routes come only from plugins) | Routed by the platform router to the legacy portal (HTTP 400, HTML) on the custom host, while `/api/graphql`, `/api/fs/*` and `/api/vtexid/*` reached the right backend | Plugin routes are unreachable on the custom host |
| The icon sprite at the site root | Routed to the legacy store when the A/B cookie was absent, and answered HTML | Missing icons for first-time visitors only |

## Practical rules

- **Expose browser-callable handlers under a path pattern the edge forwards**
  (alias them with `rewrites`), and carry state in the request body when cookies
  are dropped.
- **Logout is a two-step redirect.** The specific logout route validates the return
  URL and answers 302 to a path under the forwarded auth prefix, which calls the
  upstream logout, expires the auth cookies (regenerate the domain variants) and
  302s back. Keep the specific route **ahead of** the catch-all prefix rewrite: with
  the order reversed the second hop answered 400.
- **Put assets under `/_next/static/`**, which always routes to the app (the icon
  sprite moved to `/_next/static/media/`).
- Re-test every one of these after the router or the A/B configuration changes.

## Verify

For each new route: a `curl` pair on the custom host with and without the auth
cookie, checking status, `Set-Cookie` and the backend headers; then the full
sequence in a browser (log in with a fresh account, log out, confirm zero auth
cookies remain). Treat a path that works on the preview host but not on the custom
host as an edge problem first, not an app bug.
