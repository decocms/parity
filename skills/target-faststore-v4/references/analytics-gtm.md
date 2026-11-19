# Analytics and GTM on FastStore v4

Read this when GTM events do not reach the container, a validation run reports
failed analytics beacons, or you are porting event tracking. For the load-policy
decision (defer vs interaction gate) see the go-live analytics reference.

## Partytown forwarding

Verified in `@faststore/core` 4.11.3 (`src/pages/_document.tsx`,
`ThirdPartyScripts/GoogleTagManager.tsx`):

- Core configures Partytown with `forward: ['dataLayer.push']` **only when**
  `analytics.gtmContainerId` in the store config is a string **and** the URL has
  no `gtm_debug=` query. Core's own GTM component emits a `type="text/partytown"`
  snippet (container runs in the worker) and a main-thread snippet that runs only
  with `gtm_debug=`, because debugging GTM inside Partytown does not work.
- Symptom: dozens of failed analytics beacons, no events in GTM, real container id.
  Cause seen: the site loaded GTM with its own loader and left core's
  `gtmContainerId` empty, so the forward gate evaluated false. A container in the
  worker then never receives the page's `dataLayer.push`. The site kept GTM on the
  main thread.
- Verify in the **built** HTML which loader and which `forward` expression ship:
  `grep -o "var partytown=[^<]*"`.
- **Unresolved:** a later build "verified with sandboxing" still showed 26 failed
  beacons in a validation run with a real container, blamed on worker isolation.
  Not reproduced or isolated. Do not cite either reading as established.
- On the 4.6 CLI a site-level `src/pages/_document.tsx` was not applied; check the
  CLI on your version before relying on one for a missing `<noscript>` iframe.

## Event plumbing that held up

- Centralise item mapping; per-hook object literals drifted (index, discount, affiliation).
- Accent-fold list names; emit optional fields only when defined.
- Guard re-render duplicates with identity refs; fire `form_start` once per mount.
- `begin_checkout` to `purchase` come from the checkout skin (the hosted checkout),
  not the storefront.
- Consent Mode gates **tags**, not `dataLayer` objects: consent gating has to live
  in application code.
- Run `yarn build` before pushing: it is stricter than local `tsc` (interfaces are
  not assignable to `Record<string, unknown>`), and the `src/*` alias always
  resolves to core's tree, so project modules need relative imports.
