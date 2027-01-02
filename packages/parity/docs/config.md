# Configuration reference

Both files are **gitignored by default** — they're per-user, not per-repo.

## `.parityrc.json`

Selector overrides and run defaults. Placed at the project root.

```json
{
  "cep": "01310-100",
  "selectors": {
    "categoryLink": "header a[href*='/c/']",
    "productCard": "[data-product-card] a",
    "buyButton": "button:has-text('Comprar')",
    "minicartTrigger": "[data-minicart-trigger]",
    "cepInputPdp": "input[name='shipping-zipcode']",
    "cepInputCart": "input[name='cart-zipcode']",
    "checkoutButton": "a:has-text('Finalizar compra')",
    "searchInput": "input[type='search']",
    "cartCouponInput": "input[name*='coupon']",
    "paginationNext": "a[rel='next']",
    "loadMoreButton": "button:has-text('Carregar mais')"
  },
  "search": {
    "terms": ["camisa", "promocao"]
  },
  "footer": {
    "maxLinks": 20,
    "followExternal": false
  },
  "notFound": {
    "testUrl": "/this-page-definitely-does-not-exist"
  },
  "login": { "enabled": true },
  "sweep": {
    "maxPages": 150,
    "maxDepth": 3,
    "sample": { "pdp": 10, "plp": 5 },
    "accountPaths": ["/account/wishlist"],
    "excludePaths": ["/blog"]
  },
  "checkout": {
    "enabled": true,
    "placeOrder": false,
    "address": { "postalCode": "01310-100", "street": "Av. Paulista", "number": "1000", "neighborhood": "Bela Vista", "city": "São Paulo", "state": "SP" },
    "paymentLabel": "pix"
  },
  "coupon": {
    "invalidCode": "INVALIDCOUPON123-XYZ",
    "validCode": "PARITY10"
  },
  "serverFnFloodBudget": 10,
  "serverFnPattern": "_serverFn",
  "addToCartConfirmMs": 2000,
  "overlaySelectors": ["#NewsletterPopup", "[data-newsletter-popup]"],
  "minicartPanel": "[data-qa-minicart]",
  "noise": "balanced"
}
```

> `selectors` has ~28 keys total (cart/PDP-gallery/login/pagination/search
> included) — the block above shows the common ones. Run `parity learned
> stats` or check `ParityRc` in `src/types/schema.ts` for the full list; any
> key you don't set falls back to defaults → learned-selectors → LLM
> discovery, in that order.

`sweep` and `checkout` are read by `parity sweep` only. `sweep` bounds the whole-site crawl
(`maxPages`, `maxDepth`, per-kind `sample`), names extra logged-in paths to verify
(`accountPaths`) and path prefixes never to follow (`excludePaths`, merged with the built-in
logout/api/checkout/cart excludes). `checkout` gates the VTEX checkout flow: `enabled` lets it run
(stops with Pix selected), `address` is the shipping address for the test account (postal code
falls back to `cep`), `paymentLabel` the payment option to pick. `placeOrder: true` **alone does
nothing** — the command must also get `--allow-order`, because submitting creates a real order.
Credentials never live here: `PARITY_LOGIN_EMAIL`/`PASSWORD`, and when the checkout asks,
`PARITY_CHECKOUT_NAME` / `_DOCUMENT` / `_PHONE`.

`serverFnFloodBudget` / `serverFnPattern` configure the `serverfn-hover-flood`
check (issue #54): hovering a handful of PLP product cards shouldn't fire
more than `serverFnFloodBudget` (default 10) requests matching
`serverFnPattern` (default `"_serverFn"`, TanStack Start's server-fn route
convention — override it if your framework uses a different one). The check
skips cleanly on sites where the pattern never matches (e.g. Fresh/non-SPA).
Zero matches on hover is a pass only where the listing shows the pattern is in
use: a TanStack page (default pattern only), or a matching request on page load.

`coupon.invalidCode` overrides the default code used by the `apply-invalid-coupon`
step. `coupon.validCode` is opt-in: when set, the cart-interactions flow also
runs `apply-valid-coupon` (asserts the total drops or a discount indicator
appears); when absent, that step is skipped — parity has no way to know a real
discount code on its own.

`addToCartConfirmMs` (issue #143) sets how long — in milliseconds — the
purchase-journey / `e2e` add-to-cart step polls for a success signal (URL→cart,
minicart count increase, drawer open, or a success toast) before it gives up
and reports a failure. Default `3000`. Tune it when your site's success toast
is short-lived, or when slow TTFB / popup overlays narrow the window, to avoid
a false "no signal" failure on an add-to-cart that actually worked. Also
settable per-run with `--add-to-cart-timeout <ms>` (on `parity run` and
`parity e2e`), which overrides the rc value.

`overlaySelectors` (issue #145) lists extra CSS selectors for site-specific
blocking overlays — newsletter/discount modals, region pickers, app-install
nags — that the flow runner should close before/while interacting. It's
**merged with** the built-in defaults (cookie banners, toasts, alertdialogs),
never replacing them. Before that sweep, a cookie-consent banner is accepted:
by known accept buttons (OneTrust and common "Aceitar todos" variants) or, for
a plain `<div>` banner, by a text-only button (`Continuar`, `Fechar`,
`Entendi`, `OK`) — but only when a small container
around that button mentions cookies (privacy or consent wording alone is not
enough). A label that says it accepts and closes, in Portuguese, Spanish or English (`Aceitar e fechar`,
`Aceptar y cerrar`, `Accept & close`), may be a link with no address too, and a notice that names only the
privacy policy is enough. So a "Fechar" or "Continuar" on an unrelated modal is never clicked (issue #172). You usually won't need it: unnamed overlays that
actually intercept a click are handled **structurally** (issue #146) — before
retrying a failed add-to-cart, parity checks whether the buy button is still
the topmost element at its click point (`document.elementFromPoint`) and, if
something is covering it, dismisses it least-destructive-first (Escape → a
close-like button → a backdrop click) and retries once. What was detected and
how it was dismissed is recorded in the step's `detail.overlayDismissed`, so a
report shows *why* a click was intercepted even when dismissal succeeded.
`overlaySelectors` is the explicit fast-path override for a known modal.

`minicartPanel` (issue #149) identifies the minicart drawer/panel root element
when open. It is used by `isCartUiVisible` (the fallback for reveal detection
when no product title can be found) and by `validateCartContainsTitleQuick`
(the title-scope sweep after add-to-cart). The built-in defaults cover common
`data-minicart*`, `data-testid`, and name-based class patterns — but a
`data-qa-*` or pure-Tailwind site has none of those, so the detection is
permanently blind. Override with a single selector that targets the drawer
root, e.g. `"[data-qa-minicart]"` for a DaisyUI drawer whose root carries that
test attribute. The override is tried before all hardcoded patterns.

`cartRevealTimeoutMs` sets how long — in milliseconds — the open-minicart step
polls for the drawer to become visible before giving up. Reveal is frequently
asynchronous: a CSS `allow-discrete` visibility/opacity transition, a
data-gated render (react-query cart), or a slow dev-mode click handler can keep
the panel `visibility:hidden` (often positioned off-screen) for a second or
more after the click. parity therefore **polls** `isCartRevealed` rather than
taking a single snapshot right after interacting. Default `4000` (raised to
`8000` on localhost dev servers, which are slower). Raise it for a site whose
minicart animates in slowly or waits on a cart API before rendering.

When a poll-based step (open-minicart, add-to-cart) still times out, the
failure carries **diagnostics**: elapsed time vs budget, poll count, and — the
most actionable part — a per-selector probe distinguishing "present in the DOM
but stayed hidden" from "never matched at all". `report.json`'s `diagnostics`
field on the step and the HTML report's step cell both show this, and it's
handed to the LLM recovery attempt as concrete evidence (`RecoverInput.diagnostics`)
instead of a bare "not found" — the LLM is told explicitly not to re-suggest a
selector that's already confirmed present-but-hidden.

`paginationNext` / `loadMoreButton` override the selectors the `plp` flow
uses to detect how a PLP paginates (next-page link, "load more" button, or —
when neither matches — a scroll probe for infinite scroll). The PLP
pagination check trusts whichever mode gets detected and only falls back to
fetching `?page=N` when the detected mode is a classic paginated link (or
undetected).

`plpFilterTrigger` overrides the selector the `open-filters` step presses on the
same flow. Without it (and without a learned one) the trigger is found by
accessible name — filtrar, filtros, filter(s), refinar — so it is rarely needed;
set it when the trigger carries no such text (an icon button).

`noise` sets how politely parity paces its requests to a live store — see
[Polite crawling](./cli.md#polite-crawling---noise-769). `--noise` and `PARITY_NOISE` win over it.

`lessonsHome` points at a shared lessons store, e.g. a private checkout your team uses for
migration data (relative to the `.parityrc.json` beside `.parity/`; `~` expands).
`PARITY_LESSONS_HOME` wins over it. Unset means no sharing and nothing written outside `.parity/`.
See `parity lesson promote` in the [CLI reference](./cli.md) and the contract in
[`docs/lessons.md`](../../../docs/lessons.md).

> **Credentials are NEVER read from `.parityrc.json`.** Set `PARITY_LOGIN_EMAIL` and `PARITY_LOGIN_PASSWORD` as environment variables (`.parityrc.json` is for non-secret config only).

## `.parityignore`

Noise suppression for visual diff, network filters, and console messages.

```json
{
  "ignoreRequestPatterns": ["*.gif?t=*", "**/pixel*"],
  "ignoreConsolePatterns": ["ERR_BLOCKED_BY_CLIENT"],
  "ignoreMetaKeys": ["og:image"],
  "expectedDivergences": [
    { "match": "ProductShelf", "note": "better shelf, brought over from the other storefront" }
  ]
}
```

Every key above is read by something — `ignoreRequestPatterns` by `diff/network.ts`,
`ignoreConsolePatterns` by `checks/console-errors.ts`, `ignoreMetaKeys` by `checks/meta-seo.ts`,
`expectedDivergences` by `checks/visual-regression.ts`. That is enforced by
`tests/ignore/config-keys.test.ts`, after `ignoreSelectorsVisual` and `toleratedDomDrift` spent
several releases declared-and-documented while nothing consumed them (#306): setting one bought
silence, not suppression. For keeping a rotating banner or a third-party widget out of the way, use
`expectedDivergences` below — it reclassifies the finding with your reason attached instead of
blinding the check.

### `expectedDivergences` — decided, not suppressed (#296)

For a component where the candidate is **deliberately different**, usually because a better one was
brought in from elsewhere. prod stops being the reference for it, so without this the same
difference is reported on every run, the score never reaches its target, and the reader learns to
ignore the visual module.

`match` is a case-insensitive substring, tested against the section name, the region label and the
LLM's description — one rule per decision, not three. `note` is required: an accepted divergence
with no written reason is indistinguishable from a forgotten gap.

**It reclassifies, it does not silence.** The finding is still produced and still shown, marked
`inconclusive`, which keeps it out of the score (`engine/verdict.ts`) and off the blocking path.
Suppressing the region instead would hide a real regression *inside* the improved component just as
effectively as it hides the expected difference.

An entry that also sets `check` or `id` is a different kind of rule: a user-accepted finding for
any check, written by `parity accept` (#481, see [`cli.md`](./cli.md#accepted-findings-parity-accept-481)).
Those keep their severity, leave the headline score and stay in `verdict.rawScore` — except
`critical` findings, which only an entry with an explicit `id` accepts; the visual check
ignores them and only reclassifies the unscoped (`match`-only) entries described here.

## `.parity/notify.json` — webhook notifications (#784)

Off unless the file exists and says `"enabled": true`.

```json
{ "enabled": true,
  "sinks": [{ "url": "https://hooks.example.com/…", "events": ["halt-start", "question-parked"] }] }
```

- Fired on `halt-start`, `question-parked` and `round-summary`, from the event writer itself
  (`emitEvent` and the halt writer), so every emitter is covered. The POST body is
  `{"text": "parity: <type> …", "event": {…}}`.
- `events` filters per sink. A filter that is not a non-empty array of strings is treated as
  "send everything": a broken filter never silences a sink.
- Only `https` URLs to public hosts: `http`, `localhost`, private, loopback, link-local and CGNAT
  addresses are refused, both as a literal and after DNS resolution. Redirects are not followed.
- Delivery runs in a detached child process with a 10 s timeout: the emit path never waits and
  never throws. Outcomes go to `.parity/notify.log` with the URL masked to its origin
  (`https://hooks.example.com/***`) — the path is where webhook secrets live.

## Environment variables

| Variable | Purpose |
| --- | --- |
| `PARITY_BROWSER_WS` | Reuse the Chromium `parity browser serve` started instead of launching one per command ([cli.md](./cli.md#parity-browser-serve--one-chromium-for-every-command)) |
| `ANTHROPIC_API_KEY` | Use direct Anthropic API as LLM provider |
| `OPENROUTER_API_KEY` | Use OpenRouter as LLM provider |
| `PARITY_OPENROUTER_MODEL` | Override default OpenRouter model |
| `PARITY_OPENROUTER_MODEL_HAIKU` / `_OPUS` | Override per-tier OpenRouter slugs |
| `PARITY_LOGIN_EMAIL` / `_PASSWORD` | Credentials for the `login` flow (and `parity sweep`'s account-area / checkout flows) |
| `PARITY_CHECKOUT_NAME` / `_DOCUMENT` / `_PHONE` | Profile fields for `parity sweep`'s checkout flow, only when the VTEX checkout asks for them |
| `PARITY_STUDIO_URL` / `_TOKEN` / `_ORG` | deco Studio task board (`parity studio`, `parity sweep --board studio`); default is the `bunx decocms auth login` session |
| `PARITY_NOISE` | Noise profile (`off`, `quiet`, `balanced`, `aggressive`) when `--noise` is not given; see [Polite crawling](./cli.md#polite-crawling---noise-769) |
| `PARITY_LESSONS_HOME` | Shared lessons store directory; wins over `.parityrc.json` `lessonsHome` |
| `GITHUB_STEP_SUMMARY` | (CI-set) When set, `parity pr --github` appends Markdown |
