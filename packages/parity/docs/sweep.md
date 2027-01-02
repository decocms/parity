# `parity sweep` — the monthly QA sweep

The pre-go-live and monthly question is not "does the purchase journey pass?" (that is
`parity e2e` / `parity journey`) but "is there anything broken on this store, including the
parts a happy-path test never touches?" — and the answer has to land where the team works, as
tasks with enough detail to be picked up without re-investigating.

`parity sweep` does that for ONE live site. Reference for flags is in [`cli.md`](./cli.md#parity-sweep--monthly-qa-sweep-of-one-site); this page is the operating guide.

## One QA, two modes

There is one QA in parity: findings in the `Issue` shape, the `sweeper` agent to confirm and
extend them, the `card-reviewer` gate, and cards on the deco Studio board with evidence and a
regression spec. It runs in two modes:

| Mode | Findings come from | Filed with | Who fixes |
| --- | --- | --- | --- |
| **Monthly sweep** (`/parity:sweep`) | `parity sweep` + `sweeper` on the live store | `parity sweep file` (adds the summary card and the month trend) | the board's Super Agent |
| **Migration** (`/parity:migrate`) | the `triager`, a failed pixel gate, and a final sweep of the candidate before go-live | `parity qa file` (no summary card); the final sweep uses `parity sweep file` | the plugin's `fixer` behind its gates, or — orchestrator-only mode — the board's Super Agent |

`parity qa file --issues <file.json> --url <site> [--repo owner/name] [--min-severity S] [--json] [--yes] [--site commerce|content] [--dir .parity --round N --source S]`
files any `Issue[]` (or `{issues}`) through the same core as `sweep file`: `card-review.json` next
to the file applies, duplicates are grouped (findings sharing a `rootCause` are one card across
checks and sources), a finding with no evidence file on disk and no `verify` command (or citing
evidence not on disk) is held as `unproven` with its reason, evidence is uploaded, regression specs are embedded,
and a finding with an open card updates it instead of opening another. On a content site that somebody answered for (`--site content`, or the answer in `qa.json` / `migration.json` / `.parityrc.json`) store-only findings are not filed, each listed with its reason (see [Content sites](#content-sites-no-store-flows-no-store-cards)). The dry run also prints a
`warning:` per card whose summary is under 3 words, only a check id, bare jargon or over ~90 chars
(`warnings` in `--json`); filing is never blocked. Dry run unless `--yes`;
`--json` includes each card's body, which is what `card-reviewer` reads. The migration's final
sweep leaves the site with its `tests/qa` suite and the first sweep the monthly trend compares
against.

## What runs, in order

| Part | What | Needs |
| --- | --- | --- |
| Flows | `homepage, plp, pdp, purchase-journey, search, cart-interactions, spa-navigation` — the `e2e` set | nothing |
| `login` → `account-area` | log in, then visit `/account`, `/account/orders`, `/account/profile`, `/account/addresses`, `/minha-conta…` + `sweep.accountPaths`; reload keeps the session; logout ends it | an account (see below); `login.enabled` not `false` |
| `adversarial` | ~20 break-it probes (below) | nothing; cart probes need a seedable cart |
| `checkout` | VTEX checkout: email → profile → address → shipping → **Pix selected, stop**; `--allow-order` + `checkout.placeOrder` submit | `checkout.enabled`, credentials, `checkout.address` |
| Crawl | bounded BFS from home + sitemap, per-page checks (status, console, images, SEO) | nothing |
| Checks | every parity check in single-site mode + `sweep-flows` | nothing |
| Menu | every header/nav link (after hydration) on desktop, plus what the mobile drawer adds; each opened in a real page (max 40), screenshotted, product cards read. Facts only: 4xx/5xx or error screen → high; "not found" page served 200 (soft 404) → high; listing with filters/sort but no product → high (low and `inconclusive` when no menu page has a recognised product link: the store may use a product URL parity does not know); redirect to home → medium. Whether the page is the RIGHT one for its label ("Ofertas" shows discounts, "Vestidos" shows dresses) is judged by the `sweeper` agent from `<run>/menu-links.json` | nothing; the judgement needs the agent |
| Drawers | open minicart, search and menu on the home (desktop, real scrollbars, own browser); a scroll lock that widens the page → `overlay-layout-shift` (medium) with the `scrollbar-gutter: stable` fix. Same measurement as `parity overlay` | Linux — macOS draws overlay scrollbars, so locally every drawer reads inconclusive |
| Accessibility | axe-core WCAG 2.0/2.1 A+AA on the home, the first menu listing with products and its first product; one issue per rule across pages (critical → high, serious → medium, else low) with axe's rule link and example selectors | nothing |
| Floors | milestones every sweep must reach: add to cart, choose a variant, search with results, reach checkout (+ select Pix with `checkout`, logged-in area with `account-area`). One not reached → "não alcançado" in the terminal and on the summary card — a run that never filled a cart reports no cart bugs, which is not a clean cart | nothing |
| Regression suite | `--specs <repo checkout>`: installs the repo's own Chromium build, then runs the store's `tests/qa` Playwright suite (`-c tests/qa/playwright.config.ts`, `BASE_URL=--url`). A test that fails again → `regression-spec` high; a test that never reached the site (browser missing, launch crash, unresolved import) → one inconclusive "setup" line, never a regression; a suite that ran nothing (missing install, all skipped, crash) → inconclusive, never a pass | an installed checkout with `@playwright/test` |
| Trend | `new / recurring / resolved` vs the newest earlier sweep of the same host | a previous sweep in `--output` |
| Board | cards on the deco Studio task board | `bunx decocms auth login` + `PARITY_STUDIO_ORG`, or `PARITY_STUDIO_URL` + `_TOKEN` |

### Adversarial probes

| Probe | Bug when |
| --- | --- |
| `search-xss` (`<img onerror=alert>`), `search-long` (500 chars), `search-unicode`, `search-whitespace` | 5xx / error page / runtime error; XSS: the payload executes or lands unescaped in the DOM (critical) |
| `plp-page-overflow` (`?page=9999`), `plp-page-negative`, `plp-page-nan`, `pdp-sku-invalid`, `pdp-nonexistent`, `path-null-byte`, `checkout-direct` | 5xx / error page / runtime error; overflow + invalid SKU also fail on a blank 200 |
| `cart-qty-zero`, `cart-qty-negative`, `cart-qty-huge` | runtime error, negative total (critical), quantity ≤ 0 accepted |
| `double-click-add-to-cart` | runtime error / error page |
| `cart-survives-back-forward` | cart empty after history navigation |
| `newsletter-invalid-email` | success message for an invalid address (low) |
| `cep-invalid` | runtime error |

Adding a probe = adding an object to `PROBES` in `src/engine/flows/adversarial.ts`. It returns a
`ProbeOutcome` (`ok` / `bug` + severity + reproduction / `inconclusive`); nothing else to register.

### Video: how animations get validated

A screenshot cannot show a drawer that jumps instead of sliding, a carousel that stutters or a
modal that never fades in. In sweep mode the flows' browser context records every page
(`<run>/videos/<flow>-<viewport>-<n>.webm`, Playwright `recordVideo`) and the animation freeze
the comparison commands apply is **off** (`keepMotion`), so the recording shows the store's real
motion. Each finding from a sweep flow carries its flow's video as `video` evidence; on the card
it is listed under *Evidência* (a link when `--artifacts-url` is set).

Reviewing motion is the `sweeper` agent's job (and a person's): extract frames around the moment
(`ffmpeg -ss <t> -t 2 -i adversarial-desktop-1.webm -vf fps=10 frames/%03d.png` — Playwright
ships ffmpeg under `~/Library/Caches/ms-playwright/ffmpeg-*/`) and look for the transition
skipping, content shifting under the overlay, or the end state never arriving. The crawl is not
recorded; `parity states` remains the deterministic prod-vs-cand motion diff.

### Runtime errors: baseline, not finding

Real stores throw on every page load (the first store this ran against threw
`readCookieClient is not defined` and React #418 everywhere). `audit-console` reports those once
per page. A probe therefore records what the site throws on a benign visit (home, a plain search)
as its **baseline** and only flags runtime errors it caused — otherwise every probe on such a
store is a false "bug".

### Three verdicts, on purpose

`inconclusive` means the probe could not run — the input was not found, the page never settled,
the store has no such page. It is **not** a site bug and is never filed as one. It is counted and
listed ("não verificado") in the terminal, in `report.json` (`flowChecks[sweep-flows].summary`)
and on the summary card, because a sweep that could not look at the checkout must say so. A sweep
where every probe was inconclusive is a `warn`, not a pass.

This is the answer to selector discovery being imperfect on real stores: a miss reads as a miss.
When the "não verificado" list names the same probe across several sites, that is a default
selector to add, not a bug to file.

## Content sites: no store flows, no store cards

Store versus content is resolved once, the way `parity run` and `parity e2e` resolve it (see
[`cli.md`](./cli.md#site-profile---profile-commerce-vs-content)): `--profile`, then `qa.json`
`site`, then `.parity/migration.json` `siteProfile`, then `.parityrc.json` `profile`, and only
when nobody answered, detection on the home (no commerce backend or storefront platform signal =
`content`). The decision and its source are printed (`site kind: …`) and written to `report.json`
as `siteKind` (additive). Detection never overrides an answer. A home that cannot be read (no
answer, a timeout, or a non-2xx such as a 403/503 WAF page, which has no storefront markup and
would otherwise read as content) is treated as a store: nothing skipped. A cron job can pin the
kind with `parity sweep schedule --profile`.

On `content`, answered or detected:

- the default flow list loses the store flows (`plp`, `pdp`, `purchase-journey`, `search`,
  `cart-interactions`, `login`, `account-area`, `checkout`), **each with its reason**: printed as
  `pulado: <flow>` (not under `--json`, whose stdout is one JSON line), and written to
  `report.json` as `flowsSkipped[]` (additive). An explicit `--flows` runs exactly what it names;
- with or without `--flows`, the adversarial flow drops its store probes (`STORE_PROBES`: cart,
  PLP paging, PDP, `pdp-nonexistent`, `checkout-direct`, CEP), listed in `flowsSkipped[]` as
  `adversarial/<probe>`; the menu audit stops calling a listing with no product links an "empty
  category" (broken links, soft 404s and redirects to the home are still reported) and the minicart
  drawer is not probed, listed as `menu-links/empty-category` and `overlays/minicart`.

**Only an answered `content` keeps store cards off the board.** `parity sweep file` (and `parity
qa file`) then leave out every finding of a store-only check: the `e2e` module's checks except
`search-*` (search holds on a portal), `spa-navigation-flow`, `serverfn-*` and `datalayer-diff`,
plus `plp-pagination`; the sweep findings of the `account-area` and `checkout` flows and of the
adversarial store probes; the menu's empty category and the minicart drawer. The list is derived
from `MODULES.e2e` (`src/checks/modules.ts`), `STORE_FLOWS` and `STORE_PROBES`, not kept by hand.
Each one left out is printed as `not filed <id> — <reason>`, listed in `--json` as
`storeFindingsSkipped[]`, and on the summary card under "Fora do escopo". A store keeps every
finding, and so does a **detected** `content`: on such a run the store flows never ran, so the
only store findings left are the ones that contradict the detection (an explicit `--flows`, the
sweeper's own findings), exactly the broken add-to-cart card of a headless store misread as
content. They are filed, with a note (`siteKindNote` in `--json`) saying how to leave them out.

The filing uses the kind the run recorded (`siteKind`), unless `sweep file --profile` says
otherwise or a higher-precedence answer (`qa.json`, `migration.json`, `.parityrc.json`) is
readable where the filing runs. `qa file` has no report: it filters only on an answer (`--site`,
or those files in `--dir`); with no answer nothing is filtered.

## A sweep that did not finish says so

Every part of a sweep has an end, and one that ran it out is written down, never read as clean:

- the watchdog (`--timeout`) cuts the run: `report.json` gets `interrupted: "<reason>"`
  (additive). Not `partial`: the flows that finished before the cut keep their results, so a
  checkout that failed before the cut keeps failing instead of handing the verdict to an older run;
- a flow hits its own deadline: its capture holds one failed `flow-timeout` step;
- a probe that runs after the report (menu links, drawers, accessibility) runs out its deadline
  (3, 10 and 4 minutes), throws, or is skipped because the watchdog already cut the run: it is
  named in `probesUnfinished: [{ probe, why: "timeout" | "error" | "skipped" }]` (additive), and
  the sweep moves on, so the command returns instead of hanging with its report on disk. A probe
  abandoned at its deadline is not cancelled; its browser goes with the process on exit.
- filing on the board (`--board`): each call to Studio is bounded (2 minutes, body included).

What reads these:

- the exit code: an unfinished sweep (a watchdog cut, a flow sealed by `flow-timeout`, a probe
  without a result) with nothing to fail on exits **2** ("could not judge"),
  never 0; `parity e2e` does the same when its watchdog fires. A failing exit stands;
- the board's summary card lists `run interrompido` and each `sonda sem resultado` as unverified;
- the trend does not count last sweep's findings of an unfinished probe as resolved, and a sweep
  whose watchdog cut it or whose flow timed out counts nothing as resolved (`trend.incomplete`
  says why, additive; `resolved` is 0);
- `parity readiness` in a migration: with no open sweep card, `qa-sweep` is `unknown` on an
  unfinished sweep (an empty queue means nothing was filed, not that nothing broke);
- standalone `parity readiness`: with no medium-or-up finding, `qa-sweep` is `unknown`, naming what
  did not finish. A finding still fails it: what an unfinished sweep found is real. A flow that
  times out on every sweep of a site keeps `qa-sweep` unknown until it is fixed or dropped from
  `--flows`: nothing ran it, so nothing can say it is clean.

## Setup per site

Everything non-secret lives in `.parityrc.json` (committed to the store repo):

```jsonc
{
  "cep": "01310-100",
  "login": { "enabled": true },
  "coupon": { "validCode": "QA10", "invalidCode": "NAO-EXISTE" },
  "sweep": { "maxPages": 150, "sample": { "pdp": 10, "plp": 5 }, "accountPaths": ["/account/wishlist"] },
  "checkout": {
    "enabled": true,
    "placeOrder": false,
    "address": { "postalCode": "01310-100", "street": "Av. Paulista", "number": "1000", "neighborhood": "Bela Vista", "city": "São Paulo", "state": "SP" }
  }
}
```

Secrets only in the environment:

| Variable | Used by |
| --- | --- |
| `PARITY_LOGIN_EMAIL`, `PARITY_LOGIN_PASSWORD` | login, account-area, checkout (identification); optional, see "Login accounts and modes" |
| `PARITY_CHECKOUT_NAME`, `PARITY_CHECKOUT_DOCUMENT`, `PARITY_CHECKOUT_PHONE` | checkout profile step, only when the VTEX checkout asks |
| `PARITY_STUDIO_URL`, `PARITY_STUDIO_TOKEN`, `PARITY_STUDIO_ORG` | the board (or the `decocms auth login` session). `_URL` wins over `_ORG`; parity warns on stderr when they name different orgs |
| `PARITY_STUDIO_PROJECT` | the Studio project (`vir_…`, from the project URL) the cards belong to. Without it cards land on the org board and the project's Board tab stays empty |

**Use a dedicated test account** (e.g. a `teste+<store>@…` mailbox) with a saved address. The
sweep logs in with it monthly, fills the checkout with it and, with `--allow-order`, places Pix
orders in its name. Never point it at a real customer.

## Placing the Pix order

`checkout.placeOrder: true` in the config AND `--allow-order` on the command are both required.
Submitting creates a real order in the account's OMS: unpaid Pix, it expires, but it is there with
the test account's data every month, and someone in the operation will see it. Agree on that with
the store before turning it on; keep the default (stop with Pix selected, screenshot) otherwise.

## Cards on the board

- One card per finding at or above `--min-severity` (default `medium`), status `triage`. The same
  defect on several pages (a template-wide 404, a missing canonical, page weight) is one card with
  no page in the title and the affected pages listed in the body.
- Title: `[QA] [<page>] <check>: <summary>`, without the `(×N)` count — the dedup key. `<page>`
  is always a path, whichever way the check spelled it (`/men::desktop`, `desktop:https://…/men`,
  an absolute URL).
- The dry run renders the Library image URLs the filing will embed (without uploading), so a
  card's length is checked as it will really be filed.
- `[capture-timeout]` / `[browser-disconnected]` console lines are parity's capture giving up, not
  the site: they are `inconclusive` and never become cards. Body ≤ 1200 chars: severity,
  category, absolute URL, viewport, expected/actual, numbered reproduction, screenshots, fix hint,
  run id. Screenshots and videos are uploaded to the org Library (`PUT_PRESIGNED_URL`,
  `_fs/org/parity-sweep/<host>/<runId>/…`) and render inline for org members; `--artifacts-url`
  is the fallback when the endpoint names no org.
- Already open → description refreshed + comment `[parity] ainda reproduz no sweep <mês>`.
  `done`/`merged` → new card `… (regressão <mês>)`. `archived` is a decision (not applicable,
  as-is, won't do), so the finding is **skipped**, not re-filed.
- A filed card ends with a hidden marker (`<!-- parity-sweep fp=… host=… -->`): the fingerprint of
  host + defect (measurements blanked) + page. The next sweep finds its card by fingerprint first,
  so a title that moved (a CLS value, a count) updates the card instead of opening a duplicate,
  and a same-titled card of another host is never taken for this site's earlier card. Cards filed
  before the marker still match by title.
- One summary card per host-month: `[QA] Sweep <host> <YYYY-MM>` — totals, crawl coverage,
  flows, trend, cards opened, "não verificado".
- Refused when `triage` has an automation (each card would start an agent run) unless
  `--allow-automation`. Dry run without `--yes`.

Run → review → file is three steps on purpose (review = the `sweeper`, then the `card-reviewer`):

```sh
parity sweep --url https://store.example --json            # 1. run
# 2. (plugin) the `sweeper` agent reproduces findings, drops false positives, explores → sweeper-issues.json
# 2b. (plugin) the `card-reviewer` agent reads the dry-run cards against skills/board-task-writing
#     → card-review.json (rewrites; held cards with a reason, listed on the summary card)
parity sweep file --run <runId> --board studio --yes       # 3. file (merges both files)
```

`/parity:sweep <url>` in Claude Code does all three.

## Scheduling (control plane)

```sh
parity sweep schedule --url https://store.example --org acme --cron "0 6 1 * *" --json
```

prints the `JOB_CREATE` payload: a `cronjob` with a `k8s-job` target running
`ghcr.io/decocms/parity` (`packages/parity/Dockerfile`, published by the `docker` job in
`publish.yml` with the same version as npm) with args `sweep --url … --board studio --yes --json`,
secrets by reference (`secretRefs: ["parity-sweep-<host>"]`). `/parity:sweep schedule` calls
`JOB_SCHEDULE_PREVIEW` then `JOB_CREATE` on the `deco-control-plane` MCP.

Platform-side requirements, verified 2026-10-16 against a tenant identity:

| Requirement | Status |
| --- | --- |
| `jobs` feature enabled for the org | **off** for tenants (`FEATURES_GET` → `jobs: false`) — ask the control-plane team |
| image prefix `ghcr.io/decocms/` allowed (`allowed image prefixes` setting) | super-admin setting |
| cluster Secret `parity-sweep-<host>` with `PARITY_LOGIN_*`, `PARITY_STUDIO_*` mounted via `secretRefs` | `secretRefs` is super-admin only |

Until those land, the same command runs on any machine or CI runner with a browser. The
`@decocms/qa` journey (`E2E_RUN --schedule`) already runs as a monthly deterministic smoke on the
platform — it is the smoke, not the sweep.

## Local run

```sh
cd <store repo>            # where .parityrc.json lives
export PARITY_LOGIN_EMAIL=… PARITY_LOGIN_PASSWORD=…
bunx decocms auth login     # once; PARITY_STUDIO_ORG=<org>
parity sweep --url https://store.example --viewports desktop --max-pages 60 --board studio
parity sweep file --board studio --yes   # when the dry run looks right
```

A full sweep (two viewports, 150 pages, all flows) takes 20–60 minutes; the watchdog is derived
from the flows plus ~8s per crawl page (`--timeout <min>` overrides).

## Docker

```sh
docker build -t ghcr.io/decocms/parity:local packages/parity
docker run --rm -e PARITY_LOGIN_EMAIL -e PARITY_LOGIN_PASSWORD -e PARITY_STUDIO_URL -e PARITY_STUDIO_TOKEN \
  -v "$PWD/.parityrc.json:/work/.parityrc.json:ro" -v "$PWD/parity-output:/work/parity-output" \
  ghcr.io/decocms/parity:local sweep --url https://store.example --board studio --yes
```

## Regression tests: every fix leaves one in the store's repo

The sweeper writes a Playwright test for each bug it confirms (`<run>/specs/<slug>.spec.ts`), one
that fails on the site today. The card carries the whole test under "Teste de regressão", and the
board's agent commits it next to the fix, in `tests/qa/` of the **client's repository**:
read-only (no order, no account change), no credentials, `baseURL` only, a `test.skip` when the
catalog no longer has the product, its own `tests/qa/playwright.config.ts`, and no change to the
repo's `test` script or CI unless the client's team asks. `parity sweep --specs <checkout>` then
runs that suite every month, so a bug that comes back is a `high` "Regressão" card.

Validated on storefront-tanstack (card #29, variant photo): the test fails on production (bug
present) and passes on the fix's PR preview. A first version of it skipped every time — its
"product still offered?" guard ran before hydration — and the run correctly came out
`inconclusive` ("no test ran") instead of green.

## Browser tools for the sweeper (opt-in)

`sweeper` drives a real browser through the Playwright MCP. The plugin used to start one per Claude
session (`npx @playwright/mcp`, three processes each) although only `sweeper` uses it; it no longer
does, so no other session pays for it. Turn it on where you run sweeps:

```
# one server per session (simple; each session pays ~0.3 GB idle, one browser per session)
claude mcp add playwright -- npx -y @playwright/mcp@latest --headless --isolated

# or ONE server per host that every session shares
npx -y @playwright/mcp@latest --headless --isolated --port 8931     # keep it running
claude mcp add --transport http playwright http://localhost:8931/mcp
```

`--port` with `--isolated` keeps one browser and gives every connected client its own in-memory
context, so cookies and storage are not shared between sessions. Measured with four sessions each
opening a page: four stdio servers 3.0 GB / 36 processes, one shared server 1.6 GB / 15 processes
(idle 1.1 GB vs 0.4 GB). The port is a loopback capability with no auth: any local process can
connect, and a crash drops every client until you restart it. Stop it by its PID.

Without it `sweeper` says so and returns `blocked`: it confirms what `parity probe` can read,
reports the rest as `unattempted` and explores nothing. A sweep in that state is **not** a clean
sweep, and `/parity:sweep` and the migration `parity` phase report it as incomplete.

## `parity stress` — the sweeper's tool for "what if I click it ten times?"

```
parity stress --url <page> --text "Add to cart" --times 10 --json
```

Clicks one element N times through the mouse and reports requests, duplicates (same method + URL +
body), failed requests, console errors, whether the control disabled itself, and an optional final
screenshot. It judges nothing: the sweeper decides whether ten requests were intended and checks
the outcome (reload the cart), repeating 3–5 times because races are intermittent. On
storefront-tanstack, rapid clicks on "Add to cart" sometimes fire two identical adds: the cart holds
2 while the badge shows 1.

## Cadence: the agent monthly, the regression suite on every change

| When | What runs | Who judges |
|---|---|---|
| Monthly | `/parity:sweep`: the CLI gathers evidence, the `sweeper` navigates as a shopper and tries to break things (`parity stress`), the `card-reviewer` gates the cards | the agents |
| Daily / every deploy | `parity sweep regress --url <site> --specs <checkout> --json` — only the store's `tests/qa`, no crawl, no LLM; exit 0 passed, 1 regression, 2 nothing ran | the tests; on exit 1 or 2 the agent audits the output (reproduces, confirms, files) |

The suite is cheap enough to run on every PR preview; the agent is what finds the bugs worth a
test in the first place.

## `parity rerender` — what one interaction repaints

```
parity rerender --url <pdp> --text "Adult" --sheet rerender.png --json
```

Clicks one element and reports remounted sections (tagged before the click; a new element after
= unmounted and rebuilt), sections only updated, skeletons that appeared, white flashes in the
screencast (white coverage jumping ≥20 points over the frame before the click), the requests fired,
the main visible image before and after (painted: centre in the viewport and on top — a carousel
can reorder its slides while still showing the old one), and the settle time; `--sheet` writes
the key frames. On storefront-tanstack, choosing a size
remounted Header, Footer, Newsletter, the shelf and the product section, showed 8 skeletons and
blanked the page (98% white) behind a spinner and a placeholder header with another template's
logo — a full route navigation for a selection that changes one price. The sweeper judges which
regions should have changed for the action.


## Login accounts and modes

`login` and `account-area` run by default (`login.enabled: false` opts out). The account comes from, in order:
`PARITY_LOGIN_EMAIL`/`PARITY_LOGIN_PASSWORD`; a cached `~/.config/parity/accounts/<host>.json` (mode 600, outside
any repo, keyed by prod's host because prod and cand share the account backend); else, unless
`login.autoAccount` is `false`, a disposable account: a mail.tm inbox (fallback mail.gw), ONE access-code request on
the login, the code read from the inbox, the result cached. A store that asks for a document (CPF) to sign up, a 4xx
from the auth API or a lockout message ends the attempt as `inconclusive` with the reason, and a lockout is
remembered for an hour. Credentials never reach report.json, notes or stdout.

Each side's login is classified (`platform`, `site-code`, `none`, `unknown`, `broken-proxy`) without submitting
anything, from the login entry's host, the document's `x-vtex-*` headers, IO runtime markers and the IO login app's
bundles. The IO login opens on a choice of methods, so the flow first clicks its "email and password" option (pt-BR
and en wording) to make the inputs exist. Bundles alone are not platform evidence: a `/login` the storefront serves
itself that loads them and mounts no form is `broken-proxy`. `login-flow` judges the pair:

| prod / cand | verdict |
| --- | --- |
| platform / platform | smoke: logs in, returns to the site, session valid, account page opens |
| site-code / site-code | every step compared (wrong password, valid login, account area) |
| site-code / platform, target keeps the platform login (`faststore*`) | info, smoke only |
| site-code / platform, any other or unknown target | high: "login moved to the platform", needs a decision |
| prod's form opens, cand's `/login` is `broken-proxy` (no credentials needed) | high: users cannot log in |
| `broken-proxy`, prod's form did not open either | inconclusive |
| one side logged in, the other could not | high |
| neither could | inconclusive |

The target is `login.target` in `.parityrc.json`, else `platform` from `.parity/migration.json`; with none, the
mode difference is reported, never excused.
