# `parity capture` — phased, AI-ready migration capture

> Canonical name is `capture` (issue #415) — the command scrapes a site and
> writes a folder, it doesn't touch a line of code, and the old name `migrate`
> collided with `/parity:migrate`, the slash command that runs the whole
> 14-phase migration. `parity migrate` still works as a deprecated alias.

## Why

`parity extract` snapshots a site's components. `parity capture` goes further:
it runs a **phased migration capture** over one live storefront and produces a
**target-agnostic, token-lean bundle + prompt** for a migration agent — theme,
classified pages, and per-component detail (suggested Tailwind classes,
interaction hints, and e2e selectors).

Like `extract`, it does **not** compare prod × cand — it looks at one live URL,
and works whether or not the source code exists. Use it to migrate a storefront
to a new framework (e.g. VTEX IO → FastStore) when you want the agent to ground
its work in what the site actually renders.

## Usage

```bash
parity capture --url https://loja.com \
  [--pages /,category-auto,pdp-auto] \
  [--components header,footer,nav,shelf,minicart] \
  [--target faststore] \
  [--viewport mobile|desktop|tablet] \
  [--format md|json|both] \
  [--out ./parity-migrate] \
  [--storage-state .auth/prod.json] \
  [--refresh] \
  [--no-llm]
```

## Phases

1. **Theme + assets** — one in-page pass elects the primary/secondary/background/
   text colors (most-frequent non-neutral interactive backgrounds win primary)
   and builds the typography/spacing/radii scales + a token map (`theme.json`).
   The same pass captures **brand assets** — logo, favicon, apple-touch-icon,
   OG image, web app manifest, web fonts — and an **icon inventory** (inline
   SVGs, `<use>` symbol ids, icon-font glyphs). Logo/favicon/apple-touch-icon/
   OG image are **downloaded** to `assets/`; the rest are referenced
   (`assets.json`).
2. **Sitemap** — resolves the pages to capture (default: home + a PLP + a PDP
   via `category-auto`/`pdp-auto`) and saves the site's classified sitemap URLs
   for reference. Written to `sitemap.json`. Each page records its kind **and the
   evidence for it** (see [Page kinds](#page-kinds-and-the-site-profile)); when
   there is no usable sitemap and `--pages` was not given, the site's own links
   are the map (see [Route discovery without a sitemap](#route-discovery-without-a-sitemap)).
3. **Components** — per page, first **resolves deferred content** (see
   [Deferred sections](#deferred-sections)), then detects components (reusing
   `extract`'s detector), collapses structurally-identical repeats (a row of
   shelves → one + `×N`) **before** the expensive capture, then for each: rendered
   HTML, computed styles, screenshot, **deterministic Tailwind classes**, light
   interaction hints (declared `:hover`/`:focus` + transitions) and **suggested
   e2e selectors**. Global roles (header/footer/nav/minicart) are captured once.
   Written to `capture.json`.

### Deferred sections

Some stacks ship a placeholder per below-the-fold section and fill it in after
load; htmx `hx-get` with `hx-trigger="intersect"` / `revealed` / `load` (deco's
`Lazy` wrapper) is the common one. An inventory of the first paint lists the
placeholders and calls it a page, so Phase 3 resolves them first:

1. **Let the page do it** — the settle pass scrolls the whole page, then each
   still-pending placeholder is brought into view directly, within a budget.
2. **Ask for it** — whatever is still pending has its own `hx-get` URL requested
   (same origin only) and the response swapped in where `hx-target`/`hx-swap`
   say (`innerHTML` and `outerHTML`), nested deferrals followed to a depth of 3
   and at most 60 requests per page.

"Deferred" is decided by the trigger: only events that fire without a user
action count. A button with `hx-get` and `hx-trigger="click"` (or no trigger,
which htmx reads as click) is **not** a deferred section and is never requested.

Every component records how it arrived: `deferred: "rendered"` (the page's own
loader did it) or `"fetched"` (the capture requested it); absent means it was in
the first HTML (labelling starts before the page's own scripts run, so a section
the loader fills in at load is labelled too). Each page with deferred content gets a `deferral` record in the
plan: `found`, `resolvedByScroll`, `resolvedByFetch`, `unresolved[]` (selector,
URL, reason) and `complete`. **`complete: false` means the page's component list
is partial**: the unresolved selectors are placeholders whose content was never
obtained. The run prints a warning and `MIGRATION_PROMPT.md` repeats it.
`parity html` resolves the same way (`--no-resolve-deferred` to keep the
placeholders); a page without deferred content is unaffected.

Limit: a placeholder whose loader needs more than a GET to its `hx-get` URL
(other swap modes, `hx-select`, a POST) is reported unresolved, not guessed.

### What the page says about itself

A section root that carries `data-manifest-key` (deco puts the section's source
path there) or `data-section`/`data-deco-section` names itself. The component's
`liveType` is that value and its name comes from it
(`site/sections/TextImageSection.tsx` → `text-image-section`), with
`nameFrom: "manifest"`. A name guessed from tags, classes or geometry (and
optionally relabelled by the LLM pass) is `nameFrom: "heuristic"`: a lead, not a
fact. The LLM pass never sees a name the page declared. `data-section` names keep
the `section-<slug>` form they have always had. Two different types that share a
file name are lengthened with their folders so the plan does not merge them.

One component per live section: a wrapper that holds nothing but the section (a
lazy container) is not a component; it is recorded as `wrapperSelector`. Inner
structure the section swallows (a carousel's list and slides, the nav in a
header) is listed under `children` instead of becoming sibling rows, and the
evidence (`screenshot.png`, `component.html`, `styles.json`) is taken from the
section root. When the same type appears more than once, the plan row is the
type: first instance's selector, `pages` says on how many captured pages it
appears, and `pages[].instances` gives the per-page count where a page holds more
than one (a type that appears once on each of nine pages is `pages: 9`, not nine
things to port).

### A store that declares its sections (VTEX IO)

On a page whose platform declares its sections, the detector is not asked: the page's rows are its own sections
(`StructureAdapter.declared`, `src/engine/platforms/vtex.ts`; the rules in `src/migrate/declared-plan.ts`). On VTEX
IO the block tree comes from the page's `__RUNTIME__`, and each top-level section is matched to its element, the
surest way first: the render runtime's `vtex-render__container-id-<instance>` wrapper around every block of the
page's own list (in the list's order), the block's `blockClass` in its root's CSS handle, and for the header and
footer slots, the siblings the template renders before and after that list. What a plan made this way keeps:

- every declared section is listed on its page (`pages[].sections`, in page order) with what it is: `visual` (a
  row), `hidden` (rendered, nothing seen at load: a switch turned off, a closed modal), `head` (a head tag, meta
  tags), `tracking`, or `unmatched` (visual, no element found). None is dropped;
- an `unmatched` section is a row with `selector: null` and `unmatched: true`, never a made-up selector;
- **one row per port**: sections with the same implementation (`vendor.app/Component`) are one row, and for a
  layout block with no look of its own (flex rows, visibility and condition layouts, sliders, tabs) also the same
  structure of what it holds, content left out. Names never decide it: a FAQ under two ids on two pages is one row,
  `pages: 2`, `liveType` the first id and `aliases` the others; three banners of one structure on the home are one
  row with `instances`;
- an element inside another row's element, or the same element, is that row (a menu inside the header);
- the header and the footer are one global row each, their declared pieces (menu, minicart, search, login…) in
  `parts`; a section's pieces a visitor names (gallery, name, price, variations, buy, description, reviews, shelf)
  are its `parts` too, with a selector where the markup names them;
- `pages[].coverage`: the visual sections a row whose element is theirs holds (`sections: {visual, inRows}`,
  `missing`), and per viewport read with geometry the share of the page height the rows cover. A row whose element
  holds several sections (a whole app taken for a banner) holds none of them.

The capture reads the declared sections in its browser (the primary viewport) and cuts those elements instead of the
detector's. A deco page, and a store whose platform declares no sections, go through the detector as before.
`parity plan redo` rebuilds these rows later from the recording of production, at every recorded viewport, and
writes each row's capture at each of them (`docs/cli.md`).

### Page kinds and the site profile

`classifyPath` reads URL shape, and a single-segment slug fits a store
department as well as a content page (only the obvious ones, such as `/about` and
`/blog`, are `other` by name). A storefront kind (`plp`,
`pdp`) is only assigned when the site profile (the one `parity run` uses:
`commerce` / `content`, from the commerce backend, platform and cart/buy signals in the
home HTML) is `commerce`. On a `content` site those pages are `other`, and the
decision is written to `pages[].kindEvidence` so a reader can see what was
considered. On a content site `category-auto` and `pdp-auto` are skipped (there is
no category or product page to detect) and `discovery.autoPages.skipped` says so.
An auto-detected URL only becomes a page row if it is a real same-origin path that
answers 2xx; template syntax (`${`, `{{`, `%7B`, `<%`, as in a script's string
literal) is rejected. When nothing valid is found, `discovery.autoPages.notFound`
records the token, what was tried and why it failed, instead of a row.

### Route discovery without a sitemap

When `/sitemap.xml` is missing or empty and `--pages` was not given, capture
reads the rendered home page (after deferred content resolved, since a lazy
header/footer is where the links are) and collects same-origin links: header/nav
and footer first, then in-content. It reads a second level through a few of those
pages (at most 8 fetches, only while the cap has room), groups paths into
templates (`/blog/*` for a section; a single-segment page stands alone) and
captures **one representative per template**, in discovery order, up to 12
pages (and the overall cap of 15). Paths `robots.txt` disallows for `*` are
skipped. `migration-plan.json` → `discovery` records `pages`
(`sitemap` \| `links` \| `explicit`), the site profile and its evidence, and for
links: how many paths, the templates with example URLs, the depth read, the
robots exclusions, and the cap with how many templates it left out.

Limit: the second level is a plain fetch of each page, so links that exist only
in that page's lazy sections are not seen; the cap cuts the tail of the
navigation order.

### Per-viewport components (`--component-viewports`)

By default components are captured at the primary viewport only. With
`--viewports mobile,desktop --component-viewports`, Phase 3 reopens each page
at every other viewport and reads each captured component through the **same
selector** (no re-detection). Only what differs is kept, on the component as
`viewportVariants`:

```json
"viewportVariants": [
  { "viewport": "desktop", "html": "<header>…</header>", "screenshotPath": "components/header-1/desktop/screenshot.png" },
  { "viewport": "tablet", "absent": true }
]
```

- `html` is present only when it differs from the primary after normalisation
  (timestamps, dynamic ids, hashed asset names, whitespace) — identical HTML is
  stored once.
- `screenshotPath` is present only when the bytes differ from the primary.
- `absent` means the selector matched nothing at that viewport.
- `failed` (a reason string) means that viewport could not be read — the page
  did not load or the HTML read errored. It says nothing about whether the
  component is there, and it does not abort the capture.
- A viewport where nothing differs is not listed. Default output is unchanged.

Files land under `components/<dir>/<viewport>/`. The flag only applies when
Phase 3 runs — add `--refresh` if `capture.json` is already cached.

### Local copies of component images (`--download-component-assets`)

By default a component's images are recorded as URLs only (`assets.images`,
`assets.backgroundImages`). If prod later drops the component (a campaign
ends — plan status `vanished`) and the CDN purges its assets, the URLs are all
that is left. With `--download-component-assets`, Phase 3 saves every image a
component references into `components/<dir>/images/` and records the outcome
per URL on the component:

```json
"imageFiles": [
  { "url": "https://cdn.example.com/hero-1280.webp", "path": "components/banner-4/images/hero-1280.webp" },
  { "url": "https://cdn.example.com/hero-640.webp", "skipped": "smaller srcset width, not downloaded" },
  { "url": "https://cdn.example.com/old.webp", "error": "HTTP 404" },
  { "url": "https://cdn.example.com/x.webp", "error": "not downloaded: per-run cap reached (200 files / 50 MB)" }
]
```

- An entry has `path` **only** when the bytes were written; otherwise `error`
  says why. A failed or refused URL never reads as saved.
- Per `<img>`, only the **largest** `srcset` candidate is downloaded (`w`
  descriptors, else `x`), or `src` when there is no `srcset`. The other widths
  (and `src` beside a `srcset`) are listed with `skipped` — deliberate, not a
  failure. Background images (`url(...)`) are all downloaded.
- One file per URL across the run: a URL shared by several components is
  downloaded once, into the dir of the first one, and every component points
  at that path.
- Per-run cap of 200 files / 50 MB. Past it, URLs are not dropped: each gets the
  cap `error`, the console prints a warning, and `index.md` lists it under
  "Compaction notes".
- Downloads go through the capture's own browser context — in-page `fetch`
  first, then the context's request client (no CORS) — so `--storage-state`
  cookies apply and logged-in assets download. `data:` URIs are skipped (their
  bytes are already in the HTML).
- Cost, measured on a live store home page (mobile) whose banner carousel
  lists 348 image URLs: ~11 s and 29 files / 10.6 MB added to Phase 3
  (downloading every srcset width instead took ~106 s and hit the cap at
  200 files / 32 MB). The flag stays opt-in for ad-hoc captures; the
  migration orchestrator always passes it, since it cannot know in advance
  which components prod will drop.

## Resume

The output dir is **stable per host** (no timestamp), so a re-run skips any
phase whose artifact already exists. Pass `--refresh` to redo every phase.

## Flags

| Flag | Default | What it does |
| --- | --- | --- |
| `--url <url>` | _(required)_ | Site to migrate from |
| `--pages <list>` | `/,category-auto,pdp-auto` | Literal paths/URLs and/or `category-auto`/`pdp-auto` |
| `--components <list>` | all detected | Role allowlist (exact role or `<name>-*`) |
| `--target <name>` | none | Appends a target playbook to the prompt (e.g. `faststore`) |
| `--source <dir>` | none | Path to the source repo. Reads the component inventory from CODE and prepends the source playbook to the prompt |
| `--source-kind <kind>` | auto-detect | Force the source: `deco-fresh` \| `vtex-io` \| `wake` \| `live-only` |
| `--no-source-hunt` | hunt on | Skip the on-disk sweep for a source repo when `--source` is omitted (see below) |
| `--viewport <viewport>` | `mobile` | `mobile` \| `desktop` \| `tablet` |
| `--viewports <list>` | `--viewport` | Viewports for theme + site screenshots; the first is the primary for component capture |
| `--component-viewports` | off | Also capture each component at the non-primary `--viewports` (see below) |
| `--download-component-assets` | off | Save each component's images to `components/<dir>/images/` and record `imageFiles` (see above) |
| `--format <fmt>` | `both` | `md` \| `json` \| `both` |
| `--storage-state <file>` | anonymous | Playwright `storageState` (cookies + localStorage) for pages behind a login (my account, checkout) — without it they capture the `/login` redirect. Keep the file out of git |
| `--out <dir>` | `./parity-migrate` | Output directory (stable per host) |
| `--sample <spec>` | `plp=2,pdp=2,other=3,search=1` | Extra pages sampled from the sitemap by kind (`other` = institutional; institutional pages are preferred). Capped at 15 total pages. |
| `--refresh` | off | Re-run all phases even if cached |
| `--open` | off | Open the generated `index.html` visual report in the browser |
| `--no-llm` | LLM on (if configured) | Skip the optional component-relabel pass |
| `--json` | off | Emit one-line JSON to stdout |

## Output layout

```
parity-migrate/
  loja.com/
    theme.json          # Phase 1 (theme tokens + scales + breakpoints + motion)
    assets.json         # Phase 1 (platform + brand assets + icons + screenshots)
    assets/             # Phase 1 (downloaded logo, favicon, og-image, …)
    screenshots/        # Phase 1 (full-page site screenshot per viewport)
    sitemap.json        # Phase 2
    capture.json        # Phase 3 (resume checkpoint)
    manifest.json       # FULL tier: complete MigrationBundle (raw HTML + CSS)
    index.html          # human visual report (references screenshots/ + assets/)
    report.html         # SAME report, fully self-contained (images inlined) — shareable single file; `--open` opens this
    assets/fonts/       # downloaded web-font files (.woff2/.woff)
    index.md            # LEAN tier: theme + assets + component map + notes
    MIGRATION_PROMPT.md # LEAN tier: agent instructions (+ source & target playbooks)
    migration-plan.json # machine contract: source/target + reconciled components
    source-project.json # --source only: per-component file/imports/Props block, token files, CMS page compositions
    custom-theme.scss   # --target faststore: brand tokens → --fs-* (starter)
    blocks.json         # VTEX IO only: raw block tree from window.__RUNTIME__
    component-map.json  # VTEX IO only: block → FastStore component (+ custom-component)
    components/
      header-3/
        README.md       # LEAN: Tailwind, interactions, e2e selectors, compacted HTML
        component.html  # raw HTML
        styles.json     # raw computed styles
        screenshot.png
```

## Stack detection

Phase 1 classifies **what the site is built with** — the verdict that drives a
migration's path — and logs it (`stack: deco-fresh + htmx, commerce: vtex`). It's
stored in `assets.json` and on the bundle (`bundle.stack`):

- `frontend`: `deco-fresh` | `vtex-io` | `faststore` | `salesforce-commerce` | `wake` | `unknown`
  — a deco frontend on a **custom domain** is detected from markup, not the URL.
- `htmx`: deco-fresh only — `true` when the HTMX plugin is in use (`hx-*` attrs /
  `htmx.org`), the signal that a port needs an extra `hx-*` → React refactor pass.
- `commerce`: the backend the ported components keep calling (`vtex` can sit
  behind a `deco-fresh` frontend). `wake` comes from `fbitsstatic.net`, which a
  headless store on Wake serves too; only Wake's storefront SDK or theme bundler
  makes the FRONTEND `wake`.

Markers are calibrated against real stores; see `src/migrate/sources/classify.ts`.

The HTML report header surfaces this verdict (`deco-fresh + htmx · commerce: vtex`)
plus the paired source (`--source` repo or `live capture (no repo)`) instead of the
bare platform. Full-page screenshots render in a scrollable phone/desktop frame,
and logo detection rejects full-width banners/forms (picks the top, logo-shaped
image), preferring the downloaded `<img>` over a rendered-element screenshot.

## Token economy

The artifact an agent reads (`index.md` + `components/*/README.md` +
`MIGRATION_PROMPT.md`) is deliberately lean; the full raw data lives only in
`manifest.json` and is never meant to be fed to an LLM.

- **Tailwind instead of raw CSS** in the lean tier.
- **Repeated siblings collapsed** to one representative + `×N` marker.
- **Repeated components collapsed** before capture (role + structural signature).
- **Utility classes purged**, base64 data-URIs / scripts / styles stripped.
- **Theme by reference** — tokens defined once; components use `bg-primary`.
- **Per-component files** — the agent migrates one component at a time.
- Truncation/collapse is surfaced in `index.md`'s "Compaction notes" — never
  silent.

## Targets

`--target <name>` appends a short **playbook** (CLI commands + doc links +
structure map) to `MIGRATION_PROMPT.md`. `faststore` ships today. There is no
framework codegen in the core — the agent scaffolds with the target's CLI and
fills sections. Add a target by adding a string to `src/migrate/targets/`.

**Note on Tailwind vs the target.** The Tailwind classes in each component are a
target-agnostic convenience IR. Some targets don't use Tailwind — e.g. FastStore
v4 styles with **SCSS design tokens + `data-fs-*` attributes** and **Phosphor
icons**. For those, the extracted **theme tokens** map to the target's design
tokens and the **raw computed styles** (in `manifest.json`) are the exact-value
source of truth; the `faststore` playbook spells this out.

### Starter theme per target

Every target declares its own starter theme in `src/migrate/targets/index.ts`, and `capture` writes
whichever the `--target` resolves to:

| target | file | shape |
| --- | --- | --- |
| `faststore` / `faststore-v4` | `custom-theme.scss` | SCSS `--fs-*` tokens — `@faststore/cli` mandates that contract |
| `faststore-deco-file` | `theme.css` | Tailwind v4 `@theme` block |
| `faststore-next` | — | Deprecated spelling of `faststore-deco-file`; still resolves |
| `tanstack` / `tanstack-deco` | `theme.css` | Tailwind v4 `@theme` block |

The declaration lives in the registry rather than in the command on purpose: theme generation used
to be hardcoded to the v4 target, so `--target faststore-deco-file` and `--target tanstack-deco` produced
**no theme at all, silently** (#309). A target may legitimately have none — but then it says so in
the registry instead of a caller forgetting it, and a test asserts every registered target declares
one.

Both Tailwind targets share one builder; only the header comment differs, because what the agent
should do with the file differs. The Deco one says *reconcile* — a Deco site already declares tokens
in `tailwind.css` and possibly in a CMS-editable Theme block, and three parallel token sets is worse
than none.

Omitting `--target` still writes no theme: without a target there is no way to know which shape to
emit.

## Source & the migration plan

`--source <dir>` points at the original repo (the input mirror of `--target`).
The source is sniffed on disk — `deco-fresh` (a `deno.json` importing `@deco/deco`
+ `fresh.gen.ts`), `vtex-io` (a `manifest.json` with a `store` builder /
`vtex.store*` dep), `wake` (Wake's theme layout: `Configs/settings.json` next to
`Pages/`, `Components/` and `Queries/`), or `live-only` (the fallback when
`--source` is omitted or nothing matches). Override with `--source-kind`. When a source repo is present,
the component inventory comes from **code** (exhaustive, exact names) instead of
DOM heuristics, and the source's **playbook** (framework gotchas) is prepended to
`MIGRATION_PROMPT.md` ahead of the target playbook.

**`--source` is worth chasing before you settle for a capture.** When the live HTML
fingerprints as a known frontend (`classifyLiveStack`: `_frsh`/`island-*.js`/
`/live/invoke` → deco-fresh, `__RUNTIME__` + `render-runtime` → vtex-io, `data-fs-`
→ faststore, `storefront-sdk` / `sf/bundle` → wake) but no `--source` was passed, the run prints a red warning: the code
exists somewhere, and porting from it gives you the real class strings and
breakpoints instead of spacing reverse-engineered from computed styles. The warning
is advisory — the capture still completes — but a live-only plan costs 3-5x the fix
rounds and converges on "close" rather than correct. The plugin orchestrator turns
this into a hard gate (`skills/migration-discovery/SKILL.md`, "Source repo discovery
— a ladder, not a fallback"), where `live-only` is a mode the user opts into
explicitly rather than a fallthrough.

### `source-project.json` — what the source repo actually contains

`--source` used to contribute component NAMES and nothing else: the inventory is
`{name, file, role, scope}` plus some notes. The implementation, the exported
`Props` interface that IS the CMS schema, the import graph, the design-token
config and the published CMS content were all on disk and none of them were
read — so a porter with the source one directory away still worked from a
screenshot and a 35-key computed-style subset.

With `--source`, `migrate` now also writes `source-project.json`:

| Field | What |
| --- | --- |
| `components[name].file` | the file that defines it |
| `components[name].propsBlock` | the exported `Props` interface / type, **verbatim** |
| `components[name].imports` | local modules it pulls in, resolved to repo-relative paths |
| `components[name].externalImports` | package and framework specifiers (which the target replaces, not ports) |
| `tokenFiles` | the real token config (`tailwind.config.ts`, `styles/configs/*.json`, …) |
| `pages[]` | published CMS pages: route, section order, and each section's prop KEYS |
| `totals` | counts BEFORE any cap, so a truncated read cannot read as complete |

It does **not** parse TypeScript. It locates and surfaces: which file defines a
component, which local files that file pulls in, the verbatim text of its `Props`
block, where the tokens live, and what the CMS has published. The porter has Read
and Grep and is far better at reading code than a regex is — its problem was
never capability, it was not being told the files exist.

Two details that matter:

- **`propsBlock` is brace-counted, not regex-matched to the first `}`.** A schema
  with a nested object (every non-trivial deco section) ends at the first brace
  for a regex, and the truncated result LOOKS complete — so the porter silently
  designs the missing half itself.
- **Page sections record prop KEYS, never values.** The values are the client's
  content and run to megabytes; the keys are what a porter needs so the
  translated schema has somewhere to put them. The values move separately, via
  `parity cms`.

**On a `wake` source** the same fields have Wake's shapes. A Scriban theme has
no `Props` export and no ES imports, so the source supplies its own reader
(`Source.readProject`):

- **Rows** are the site-editor components (`components_registry` in
  `Configs/settings.json`, scope as declared), every component a `Pages/`
  template calls, and every `Snippets/` partial. A partial reached only through
  another component is an `import`, not a row. The site-editor dispatcher
  (`site_editor`, `site_editor_components`) is not listed: the target's CMS
  replaces it.
- **`imports`** are the components a template calls. Wake resolves
  `{{ spot p: x }}` to `Components/**/spot.html` by basename; a name with no
  file (`{{ title }}`) is a variable and is dropped. On a basename collision
  the shallowest path wins, so an e-mail partial in `Components/emails/` cannot
  take the storefront header's row.
- **`propsBlock`** is the registry entry's `props`, as JSON.
- **`pages[]`** comes from `layout` in `Configs/settings.json`: `home` → `/`,
  `global` → `*`, anything else → `/<key>`. It is the theme's development copy;
  the site-editor boilerplate renders the copy saved in the Wake admin, so take
  values from the live capture.
- The notes name the checkout/account/login templates. They are Wake-hosted
  flows, and proxying them or rebuilding them is the user's call.

It is a separate artifact rather than plan fields because the plan is committed
and has to stay small (a real 20-component plan is ~8 KB). The plan carries the
summary and the filename in `source.project`.

### The source hunt — `live-only` is no longer silent

Omitting `--source` falls back to `live-only`: every component reconstructed
from screenshots, computed styles and a suggested Tailwind translation. That is
a legitimate mode — plenty of sites have no source repo — and it used to be
indistinguishable from nobody having checked. One real run produced a plan
reading "Live site only (no source code)" while the original repo sat one
directory away with 137 sections and 1217 CMS content blocks in it.

So without `--source`, `migrate` now sweeps sibling directories for a repo whose
name matches the site's brand slug (`www.acme.com.br` → `acme`), runs the same
`detect` used by `--source-kind`, and prints what it found:

```
No --source given, but a candidate source repo was found. Searched:
  - /Users/me/Projects/deco-sites
  - /Users/me/Projects

Candidates, best first:
  - /Users/me/Projects/deco-sites/acme
      deco-fresh — exact name match; detected as deco-fresh

Re-run with --source <dir> to build the plan from code instead of the capture.
```

It reports; it never adopts. Choosing a source is a decision, and a wrong one
reconciles the plan against the wrong tree. A directory whose name ends in
`-tanstack`, `-faststore`, `-next` or `-cand` is ranked **last** and labelled as a
probable migration target — pointing `--source` at the candidate makes the plan
compare it to itself and report everything as already done.

Either way the result lands on the plan as `source.searched` (roots plus
candidates), so a plan claiming "no source code" can show that it looked.
`--no-source-hunt` skips it for scripted runs that already know.

`migration-plan.json` is the machine contract every orchestration phase reads
(instead of re-parsing `manifest.json`). It carries the source/target decision,
the page list, and one row per component reconciling code against the live
capture:

- `origin` — `both` (in code and seen live), `source-only` (in code, not
  observed live), or `live-only` (seen live, no source file).
- `status` — `pending` \| `partial` \| `done` \| `as-is` \| `upgrade` \|
  `skipped` \| `vanished`, all `pending` at creation; the orchestrator flips it via
  `parity plan set-status <name> <status> [--dir]` (default `.parity/`; case- and
  separator-insensitive name match) rather than hand-editing the JSON. `partial`
  is for a half-wired target: on FastStore a section needs component + CMS schema
  + whitelist entry, so a schema with no `index.tsx` registration (or the reverse)
  is neither pending nor done — reporting it as `pending` sends a porter to redo
  finished work. The plan lives at `<target>/.parity/migration-plan.json` — the
  single source of truth for components, so it survives a resume.
- `file` — repo-relative source path when the code defines the component.
- `selector` — the captured CSS selector, so a per-component validation command
  can be built without re-reading the capture.
- `liveType`, `nameFrom` (`manifest` \| `heuristic`), `deferred` (`rendered` \|
  `fetched`), `children`, `pages` — what the page declared the component to be
  and how it was obtained; see "What the page says about itself". All optional.
- `rendering` — `{ mode, pages? }`: whether the section's content is in the HTML prod's server sends (`server`), arrives
  later (`deferred`), or could not be told (`unknown`). Read by looking up the section's final text, link targets and
  images in the raw navigation response: at least 80% found is `server`, at most 20% is `deferred`, and what lies
  between, or fewer than two of them, is `unknown`. What the page has outside the section too (a link of the menu)
  counts only when the response has it in the section's own place; when more is left out than looked up, the
  section is `unknown`. `mixed` = not the same on every page, listed in `pages`. Absent =
  captured before this existed. While the run contract keeps the source's rendering (`rendering: "as-source"`, the
  default), the porter and the fixer get it with the rule to keep it, and the recorded `navigation` of every route.
- `reference` — `{ url, selector, note }` when this component is **not** measured
  against prod. See "Deliberate divergence" below.
- `verified` — `{ at, verdict, against, note? }`, the last recorded comparison. A
  `done` row with no `verified` only means the code exists.

### Deliberate divergence — `as-is` vs `upgrade`

Both mean "stop opening work for this", for opposite reasons, and the difference
is the whole point:

| status | What it says | Reference |
| --- | --- | --- |
| `as-is` | different from prod, accepted, not worth the work | still prod |
| `upgrade` | the target is deliberately **ahead** — a better component brought in from elsewhere | **not prod** |

`skipped` keeps its old meaning: not going to do it.

### `vanished` — live at capture, gone from prod now

A component prod showed at capture time and has since dropped (a campaign
banner that ended) is neither missing work nor skipped. The migration builds it
from the capture as CMS-editable section(s) and ships it **disabled** — a
reusable block not placed on the page, or behind an off flag — so editors can
turn it back on. The plan records that, with the date:

```bash
parity plan set-status <name> vanished --note "<capture date>: <why it is gone>"
```

`--note` is **required** for `vanished` (the CLI, the cockpit and the MCP
`SET_STATUS` tool all refuse without one, unless the row already carries a
reference note): a vanished row with no date reads as a forgotten gap later.
The note is stored as the row's `reference.note` with `url: ""` — there is no
reference site, and nothing on prod left to compare against. The row counts as
settled, never as remaining, and `planProgress` lists it under
`settledByStatus.vanished`. QA reports `vanished` only after the prod selector
matched zero elements on a page that loaded and a re-check after consent
dismissal and a scroll still found nothing. Unlike `as-is`/`upgrade` it is
applied by a standing rule rather than asked per row.

An `upgrade` is not a label nuance, it is a change of reference. Point the
component somewhere else and say why:

```bash
parity plan set-reference <name> --url https://other-site.example \
  --selector ".hero-v2" --note "brought over from the other storefront"
```

`--note` is required. An `upgrade` with no written reason is indistinguishable
from a forgotten gap six months later.

This works because `parity section --prod <url>` takes any URL — nothing forces
it to be the production site — so the component gets compared against where it
actually came from. The point is to keep *seeing* the component: suppressing it
from the diff would also stop a real regression in the improved component from
being reported. (`.parityignore` used to declare an `ignoreSelectorsVisual` key
that would have done exactly that blinding — it was removed in #306, since
nothing ever read it. `expectedDivergences` is the supported way to mark a
difference as intended, and it reclassifies rather than silences.)

Record the outcome of a comparison with:

```bash
parity plan verify <name> pass|fail|inconclusive --page <path> [--note "<what was seen>"]
```

`--page` is the page the component itself was compared on. Without it the verdict is kept as someone's judgement and
counts as no measurement: the row stays "ported, not measured" in the progress and in the `components` go-live item.

`against` is derived from the row (`reference` when one is set, otherwise
`prod`), so a caller cannot record a pass against the wrong thing.

Each `pages[]` row also carries a `status`, flipped via
`parity plan set-page-status <path> <status>`:

- `pending` — no route/sections for it yet.
- `code` — route + sections exist but the CMS has no published content, so the
  page renders empty. **On FastStore this is the most common real state** —
  code-complete is not page-complete.
- `done` — code AND content live. `skipped` — intentionally out of scope.

A row may carry `claim: {token, by, heartbeatAt}` — a worker's lease, so parallel workers
(`parity workers up`) never build the same page. `parity plan claim [path] --by <id>` prints a
token; the holder renews it with `parity plan heartbeat <path> <token>` every 15 s, writes
status with `set-page-status --token <token>`, and ends with `parity plan release`. A claim not
renewed for 90 s is expired: `parity watch` lists it and the next `plan claim` takes it over
(six missed beats, so one slow tool call does not hand a live worker's page away). The token is
the fence: once a row is taken over, the old holder's heartbeat, release and token-carrying
status writes all fail with exit 2 `claim-lost` instead of overwriting the new holder. A
re-capture merge (`plan merge`, `parity capture` over an existing plan) keeps `claim`.

`parity plan add-page <path> [--kind <kind>] [--dir <dir>]` puts a page the capture missed into the
plan, so extending a plan does not need a re-capture that may miss it again. It **merges**: a path
already in the plan (`/blog`, `blog`, `/blog/` and the full same-origin URL are the same row) is
left untouched, with its status, kind and components. A new row is `pending` with no `components`
(unknown, not none); its kind is decided the way capture decides it (URL shape, never a storefront
kind on a `content` plan) unless `--kind` is given, and `kindEvidence` records which.

On a site classified `content` (no commerce marker), `parity capture` never auto-samples a PLP or
PDP: `category-auto` / `pdp-auto` are skipped (recorded in `discovery.autoPages.skipped`), and
every path in `--pages` is captured as given.

Each `pages[]` row also carries `components[]` — the component names the capture
saw on that page. This is what turns a flat component list into per-page work;
without it there is no answer to "what is left on the PDP?". Plans written before
these edges existed have no `components` key, which reads as *unknown*, not
*none*.

### `parity plan page <path>` — the per-page worksheet

```bash
parity plan page /some-product/p --dir <target>/.parity --cand http://localhost:3000
parity plan page /some-product/p --dir <target>/.parity --json
```

Every component the capture saw on that page, grouped by what to do about it:

| disposition | Derived from | Task |
| --- | --- | --- |
| `build` | `pending` / `partial` | port it |
| `validate` | `done`, or `upgrade` **with** a reference, and never verified | run the printed `parity section` command |
| `upgrade` | `upgrade` with **no** reference | human review — there is nothing to compare against |
| `as-is` | `as-is` | none; listed so nobody re-raises it |
| `settled` | verified, `skipped`, or `vanished` | none |

Every row also carries `source` (`--json`) and prints a `source:` line before its
command: the component's implementation on disk, `source.dir` joined with the
component's repo-relative `file`. It is on `validate` rows as much as `build`
ones, because a defect on an already-ported component is still a porting task —
the command says where the target differs, the file says what the component is.
It is `null` for `live-only` components, which no file defines; only then are the
captures the specification. Additive: nothing that read the worksheet changes.

Dispositions are **derived, never stored**: a second task store drifts from the
plan on the first round and then neither is trustworthy. `--cand` is a flag
rather than a plan field because the plan describes the capture, not whichever
environment happens to be running.

`ready: true` means nothing is left to build or validate on that page — the
signal for `parity plan set-page-status <path> done`.

Note that **global components (header, footer, nav) are not page members** in the
capture, so they never appear in a page worksheet. Order globals first by
`scope`, before walking pages, or a global fix reopens pages already closed.

### `parity plan board` — the per-page kanban

```bash
parity plan board --dir <target>/.parity
parity plan board --dir <target>/.parity --json
```

Every sampled page in a lane, plus what blocks it. Lanes are **derived** from the
page's components (never stored), so a page cannot read as done while a component
it needs is still missing:

| lane | Derived from |
| --- | --- |
| `triage` | no page/component edges, or the capture saw no components — scope unconfirmed, which is **not** "nothing to do" |
| `backlog` | components to build, none started |
| `building` | components to build, some already moved |
| `review` | nothing left to build or validate (`ready`), page not closed yet |
| `done` / `skipped` | the page's explicit status |

Two lists sit outside the lanes:

- **`shell`** — global components still to build. They block every page at once,
  so they are reported once instead of repeated on each card.
- **`no page`** — components the code defines that no sampled page uses. Common on
  `deco-fresh`, whose source inventory walks `sections/*.tsx` with no page
  association. Listed rather than hidden: real work with no lane.

The board covers the pages the capture **sampled**, not every URL on the site.

Repeat `--dir` to merge scoped plans (one run dir per owner) into one board;
cards are tagged with their scope and a component the scopes disagree on is
listed under **conflicts** instead of picked. See "Parallel migrations on one
repo" in `docs/cli.md`.

#### Mirroring the board into the deco Studio

```bash
# Once per machine: log in with the Studio CLI. parity reads the session it saves
# (~/deco/session.<host>.json) and refreshes it when it expires.
bunx decocms auth login
export PARITY_STUDIO_ORG=<org>   # only when your login belongs to more than one org
parity plan board --dir <target>/.parity --board studio
```

`PARITY_STUDIO_URL` + `PARITY_STUDIO_TOKEN` still win when both are set: CI, or another
org's token. `PARITY_STUDIO_URL` alone picks the host and org and keeps the CLI session's
token. Use `decocms`, not the bare `deco` on your PATH: that is often the legacy
`deco-cli`, whose session Studio rejects.
Set `PARITY_STUDIO_PROJECT=vir_…` (the id in the project URL) to put the cards on that
project's board; without it they land on the org board only.

One card per page in the org's task board, so a client watches progress without a
terminal. Lanes map onto the board's five fixed columns — `triage`→`triage`,
`backlog`→`todo`, `building`→`in_progress`, `review`→`in_review`, `done`→`done`;
`skipped` gets no card.

- **The token decides the organization.** The task board tools take no org
  parameter and resolve it from the caller's auth, so pointing at another org means
  using that org's token.
- **The site goes in the card title** (`[host] /path`) because a task board item is
  org-scoped and has no site field — two migrations in one org would collide.
- **Re-running does not duplicate.** The sync lists first and matches on title, then
  updates instead of creating. The board has no upsert of its own.
- **It never fails the run.** Unset or unreachable Studio prints the terminal board
  with a warning and exits 0. A board is reporting, not a gate.

Cards carry `--repo <owner/name>` so the board knows where the work lives, and the
card id is stored back on the page in the plan — the link is an id, not a title
match, so it survives the client renaming a card and survives a re-capture.

Pass `--fixes <file>` to mirror the fixes a client would recognise, as their own
cards (`closed` renders as `done`):

```json
[{ "title": "Corrigido: CLS no banner", "prUrl": "https://github.com/o/r/pull/9", "state": "closed" }]
```

Mirror only what a client reads — lint, bundle and infra findings bury the board
that is supposed to show progress.

#### `parity plan notes` — the client's input channel

```bash
parity plan notes --dir <target>/.parity --json
parity plan notes --dir <target>/.parity --page /p --post "referência apontada para o site BR"
```

The board is not one-way. A client comments on a page's card — *"this product card
should match the Brazil site, not Ecuador"* — and `notes` reads it back so the
migration can act on it. The usual outcome is `set-reference` + `set-status upgrade`,
which is exactly what those exist for: the component stops being reported as a
defect and starts being compared against the right site.

Notes are **proposals**. `as-is` and `upgrade` mean "stop opening work for this",
and only the user decides that — a client comment raises the question. After
applying, `--post` a confirmation so the client sees their note became a decision.
Comments we write are prefixed and skipped on the next read, so a confirmation
never comes back as fresh input.

### What to commit

**Commit `migration-plan.json`. Ignore everything else parity writes.**

The plan is the only parity artifact that holds information no rerun can reproduce: what was
ported, which divergence was accepted, which component is deliberately ahead of prod and the
written reason why, what was verified against what. That is review material — "we marked the
footer `upgrade` because it came from the other storefront" belongs in a diff, not in someone's
memory. It is also small: a real 20-component / 10-page plan is **8 KB**.

Everything else is either machine-local run state or a regenerable capture, and two of them are
multi-megabyte:

```gitignore
# parity — commit .parity/migration-plan.json, ignore the rest
.parity/*
!.parity/migration-plan.json
.parity-cache/
parity-output/
learned-selectors.json
```

| Artifact | Size (real run) | Commit? |
| --- | --- | --- |
| `migration-plan.json` | 8 KB | **yes** — decisions + progress |
| `migration.json` (orchestrator state) | small | no — phase/round/budget, machine-local, conflicts on every run |
| `steps/<dispatchId>.jsonl` | grows | no — what agents read and ran in the target; see below |
| `manifest.json` | 7.1 MB | no — regenerable capture |
| `capture.json` | 7.0 MB | no — regenerable capture |
| `report.html` | 4.0 MB | no — regenerable, screenshots inlined |
| `learned-selectors.json`, `.parity-cache/` | — | no — caches |

### The step ledger (`.parity/steps/`)

One file per dispatch run over the Claude Agent SDK, one JSON line per step: text, reasoning, tool
start and end, permissions, API retries, rate limits, compaction, subagents, router decisions and the
result with its cost. `events.jsonl` keeps the milestones of the run; this is what an agent did
between two of them. The writer and the reader are `packages/parity/src/steps/ledger.ts`; no command
or hub screen reads it yet.

- **Identity.** Every step has `dispatchId`, a `seq` that only grows inside the dispatch (also after a
  restart), `toolUseId` and `parentAgent` (null on the main thread).
- **Secrets** are redacted before the write, and only then is a field cut to 64 K
  characters (counted after redaction). `truncated` names each cut field with its original size in
  bytes. Redaction prefers too much: a long hash or id in a command is replaced too.
- **Gaps are reported.** A failed write is queued and retried in order. What is given up becomes a
  `steps-lost {dispatchId, count}` line in the ledger and in `events.jsonl`; a corrupt or torn line and
  a jump in `seq` are reported as gaps by the reader. A message type the SDK adds later is an `unknown`
  step.
- **Never committed.** The rule above covers it, and the directory carries its own `.gitignore`.

### One dispatch from the hub (`src/hub/dispatch.ts`)

`dispatch()` runs one agent of `agents/` on one task, in one worktree, over the Claude Agent SDK. No
command or hub screen calls it yet, and it decides nothing about what comes next. The prompts and the
knowledge they name (`skills/…`) are read from the repository root in a checkout and from
`dist/agent-kit/` in an installed package (`src/agent-kit.ts`); the prompt tells the agent that root, so
the plugin-relative paths in it resolve from the target's worktree.

- **What the agent gets.** The prompt, model, effort and tools of its own file, a turn limit and a budget
  (both required), an explicit environment (no `GITHUB_TOKEN` or other secret of the hub unless the
  caller passes it), no user or project settings, and the hub's `MILESTONES`, `READINESS`, `ROUTES` and
  `STATE_GET` as in-process tools.
- **Which MCP servers.** Those its front matter names and `MCP_SERVERS` in `src/hub/agent-grants.ts` has: today
  Context7, for library documentation. A server is one line there. The control plane and Playwright are not in it, so
  `deployer` and `sweeper` have no use in a dispatch yet. The agent runs without a server that is not configured or did
  not connect by its first turn, and `mcpDown` in its `agent-stop` says which and why (`pending` = no answer yet).
- **What it may not do.** The table `LAYER` in `src/hub/dispatch-policy.ts` gives each action one owner.
  A `PreToolUse` hook refuses, for the agent and its subagents: a push to anything but the task's own
  branch, a merge, a write outside the worktree (its `$TMPDIR` and the agents' output directories under
  `.parity/` are open), navigation outside `routes.json`, a command it cannot read. The hook reads the
  text of a command: it does not see what a script does once it runs. Branch protection and a credential
  with few rights are the wall; this is the guard in front of it. `git config` is read-only for the
  agent, and `xargs` may not run a command that changes files (use `find … -exec … {} +`).
  With an organization's credentials, a command that takes one out of its tool is refused too
  ([hub.md](hub.md#git-cms-and-commerce-credentials-per-organization)).
- **What it may do when you say so.** A CMS publish and a deploy are parked as a question
  (`/parity:decide`, the hub). No answer is never a yes. `approve` covers one run of exactly that call,
  with all its arguments, in that directory. The policy refuses the commands by which an agent would
  answer itself, but the answer is a line in a file the agent's OS user can write: a script that writes it
  is not seen. So without sign-in a recorded yes is a guard, not a proof that a person gave it. With
  sign-in, a dispatch the hub runs takes only a yes the hub sealed for a signed-in admin, once, and
  `parity loop page --run` takes none (see "Who can say yes" in [hub.md](hub.md)).
- **How it ends.** `done` (only with a success result), `failed`, `limited` (budget, turns or the account's
  limit, with the reset time), `parked`, `aborted` or `lost` (no result at all). What was not finished is
  committed and pushed to the task's branch, without `.env*` and key files, and the session id is in
  `agent-stop`, so a later dispatch can resume it. That git runs without hooks and without the hub's
  secrets; the push gets the hub's `GH_TOKEN` only for an `https` remote, and not when the repository's
  own settings name a credential helper, a proxy or a URL rewrite. After a `kill -9` the work is only on the disk.
- **What it records.** `agent-start` / `agent-stop` / `review-verdict` in `events.jsonl`, every message in the
  step ledger, one line in `llm-usage.jsonl`.

### The worker (`src/hub/worker.ts`)

A loop hands a task to a worker and does not know which machine that is. A task names an isolation key and a
branch, never a path; git carries the work; the worker beats while it is on it, and stops when its signal
aborts. The local worker keeps one git worktree per key under `.parity/worktrees/`:

- **One at a time.** Tasks with the same key wait for each other, across processes too. A lock of a dead
  process is taken over.
- **Nothing is lost.** A writer starts from its branch on the remote, or from its own unfinished files when
  they are still there. Before another branch takes the worktree, loose work is committed and pushed; when
  that fails the task fails and the files stay. What a reading task changed (a build that rewrites generated
  files) goes to a local ref, `refs/parity/left/<sha>`.
- **Removed only when it is on a remote.** Otherwise it is kept and named with the reason.
- **Resume.** A paused session is resumed only by the same agent on the same work, in the same worktree, on
  the same machine. Anywhere else the task starts a new session from the pushed work.
- **It writes only where it may push.** A writer on `main`, `master`, `target.branch` of `migration.json` or a
  remote's default branch is refused before it starts.
- **Commands** (an install, a build) are code an agent may have written. They get none of the hub's variables
  and no SSH agent, and `HOME` is an empty directory of the task, so nothing is found through it: the hub's
  machine token, the Claude login, `~/.npmrc`, `~/.ssh`. A private registry or a private git dependency
  therefore does not install. The hub's own commands (`parity`, `gh`) do not go through the worker.
- **What that does not stop.** The command runs as your OS user. It can still open your files by absolute path,
  and read the hub's process, the clone's git settings and a password in a proxy URL. All commands of one
  migration share one package cache, `.parity/worktrees/.cache/` (never your own): one that writes to it
  changes what a later one installs. When a command ends, its process group is stopped, but a child that
  called `setsid` is in another group and goes on. Another OS user or a sandbox is the wall for all of these.

### One page's loop (`src/hub/page-loop.ts`)

```bash
parity loop page /            # what the router would do next; starts nothing
parity loop page / --run      # do it: paid sessions, branches, PRs, cards
```

Experimental, and nothing starts it on its own. The loop holds the page's lease in the plan, reads the state,
asks `route()`, carries the answer out, writes down what happened, and asks again after every start and every
end. A second loop on the same page waits for the first.

- **The record is the state.** Agents write their start and stop as before; a command writes `step-start` and
  `step-stop {outcome}`. Outcomes are `ok`, `changes`, `inconclusive`, `failed`, `lost`; a command that could
  not run, or that exits 0 or 1 without its result, is `failed`, and never `ok`. `route check` and `qa file`
  count by the event they write, not by their exit code. The measurement counts by its new reading.
- **What a person does.** The hub does not sign in, check out, run the break-it probes or the benchmark, and it
  merges only where the contract lets it (`docs/hub.md`, "Who merges"). It parks a question that names the step,
  with the reason a merge was refused, and the loop ends `waiting`. The answer is the step's outcome: `done` passes it,
  `failed` sends it back, and any other text counts as no verdict. A gate or a QA whose PR has no deploy of its
  current head after 15 minutes is asked for in the same way. A deploy whose status is `failure` or `error` is not
  waited for: the step counts as refused, and the writer gets the deploy's log URL.
- **What the triager is told.** The loop runs `parity summary` itself and puts the answer in the brief, with the
  page's own issues and its score (the run's score is about every page). It is framed as data. A summary that
  cannot be read is a failed step: no triager is sent without one.
- **A page that did not change.** It is triaged again once when the last triage filed no card; after a second empty
  one the loop asks a person, and the question names the measured issues that no open card names. When its cards
  are all accepted or deferred, the loop stops and names them, with the issues they do not cover. A card covers an
  issue when its finding quotes the issue's id.
- **How it ends.** `stop` (the router's reason), `waiting` (a question is open), `paused` (the usage limit, a
  shutdown, a lost lease), `stuck` (the same decision came again with nothing changed: it parks
  `page <path>: loop`; the answer `retry` lets the next start go on, and any other keeps it stopped), `failed`. After any of them the next start reads the record and goes on. A pause does
  not count as an attempt.
- **Whose Claude account.** A migration with an `orgId` in `~/.config/parity/hub.json` runs on its organization's
  key, from the hub's store, and stops before it claims the page when there is none. So does any migration while
  `PARITY_HUB_SIGN_IN_ORG` is set. The command cannot see a hub started with the `--sign-in-org` flag or with
  another `--config`. Otherwise it is the machine's pool or login, as for every other command.
- **Whose GitHub, CMS and commerce accounts.** The same rule: with an organization, each agent gets that organization's
  credentials for its own tools and no other, and the loop does not start without the GitHub one. See
  [hub.md](hub.md#git-cms-and-commerce-credentials-per-organization). The next item is for a migration without one.
- **Whose GitHub account.** With `GH_TOKEN` in the environment of `parity loop page`, its agents use that token
  too, for `gh` and for `git push` to `https://github.com` remotes. Without it they use the account `gh` is
  logged in to on the machine. The token goes to the agent's process and to no file, argument or URL of parity,
  and the step ledger redacts it. Claude Code's own session file does not: an agent that prints it leaves it there.
- **Limits.** Turns and dollars per agent are one table, `AGENT_LIMITS` in `page-loop-steps.ts`. They are
  provisional until measured (#911).
- **Not the sign-off.** Its measurement walks no flow. Run the full `parity run` before go-live.

### Porting and the green build (`src/hub/porting.ts`)

`runPortingIn(dir, options)` ports what the active milestone needs. Nothing starts it on its own, and the run
loop does not call it yet. It holds `.parity/porting.lock` while its process lives, asks `routePorting()`
(`src/hub/porting-router.ts`), carries the answer out and asks again.

- **Scope.** The global components, then the ones on the active milestone's pages that `routes.json` allows, where
  the plan says `pending`. A page with no component list, a name with no row, or no page at all is a question.
- **Order.** Globals first, one by one: they set the patterns. A row that is only an opening (a minicart, a side
  menu) sets none, so it is ported beside the rest. Then a component after the ones its source imports, up to
  `budget.maxParallel` at once, and never two that bring the same shared file over.
- **What a porter gets.** Its source file and every local file that one imports, its props, its entry of the
  newest capture, the file to write in the target, the target's rules and gates, and what the last attempts came
  back with.
- **Facts made before the porter starts (`src/hub/port-facts.ts`).** What every porter used to rebuild with throwaway
  scripts, made by code in `.parity/briefs/facts/<component>/` and named in the brief under "Read these first", one
  line each, never pasted: `tree-mobile.txt` and `tree-desktop.txt` (its markup as an indented tree, svg and long
  inline styles cut, VTEX IO's repeated class prefix aliased in a legend, a run of more than four siblings of one
  markup shown by two and a count; one file when both viewports have the same markup), `links.json` (links and labels grouped by
  list, under the list's heading), `images.json` (intrinsic size from the saved file's header, else the tag's
  `width`/`height`), `styles.css` (production's rules whose subject names only the component's classes and that
  match in it as it stands in the recorded page, each once, grouped by media query, the sheet's `<link media>`
  included, with the viewports each applies to, plus the `@font-face` of the families they use; a rule for a state a
  script sets is kept and marked, the rest are counted) and `code.txt`
  (where the store's published JS names its form's `action`, input names and ids; on VTEX IO, the app's bundle by
  URL). Markup comes from the recording for both viewports when it holds the page, else from the capture, and each
  file says which; a viewport neither holds is a `not made:` line with the `parity html --viewport` command that reads
  it live. Stylesheets and scripts are in neither: they are read live, once per migration, into
  `briefs/facts/cache/` (a failure is tried again after 30 minutes), and without a recording their list comes from
  production's served HTML. No model; capped at 150 stylesheets, 80 scripts, 4 MB a file and 45 s, and every cap and
  unreadable file is said in the file it would have filled. The same inputs reuse the files, unless something was not read then.
- **Ported is a fact.** Each component has a branch of its own. Code checks that its file is in the commits and
  not empty, merges it into the batch's branch, runs `conventions.gates` there one by one (`<pm> run build` when
  none is recorded), and only then moves the batch's branch and sets the row `done`. One lands at a time. A gate
  that fails with the port and passed on the batch before it rejects the port. A gate that failed on the batch
  already (a tree right after the transpiler) cannot judge it: the port lands, its `land` event names those gates
  in `redBefore`, and the PR lists them. Wherever gates run, all of them run, in order: a gate can read what an
  earlier one writes (a code generator, then the type check), and alone it would fail on the batch too and excuse
  the port. Each gate's exit is recorded per git tree (`port-gates`, `full: true`; a record without it is from
  before that rule and is not read), so the batch is asked only when a gate fails, once per tree, and a landing
  killed after its check is not judged again. Every exit is printed again on the script's last line, so a
  container that gives back only the tail of the output still has them all.
- **Two ports on one registry (#1078).** On some targets every port of a section writes the same files: an import
  and an entry in a list, and a file a generator writes from them. Two ports landed in parallel then always conflict,
  and a conflict sends the port back to a new porter session (on its own branch, with its work, told to merge the
  batch), which is paid for again. A target declares those files in `src/migrate/targets/index.ts` (`landing`), and
  the landing settles them by code: in a registry where each side only added lines, both sides' lines are kept, the
  same import or `"key":` entry once; a side that changed or removed a line there, the same key added with two
  different lines, or a conflict in any other file stays a `conflict`. A generated file is never merged: when
  something landed since the port began and the port touched a registry or that file, the check's task runs the
  generator (`landing.generated.run`, with `conventions.packageManager`) on the merged tree before the gates, prints
  the file back, and the landing commits that copy, so the batch's branch never holds a stale one. A generator that
  fails, changes a tracked file it does not declare, writes nothing where the tree has the file, or whose copy did not
  come back in the output refuses the landing with the reason. The landed commit keeps its `Parity-Port` trailer. A
  target that declares nothing lands as before. Declared: `faststore-deco-file` (`.deco/index.ts`,
  `src/sdk/deco/sections.ts`; `<pm> run generate` → `.deco/schema.gen.json`) and `tanstack-deco` (`.deco/index.ts`,
  `src/views.ts`; `deco schema` → `.deco/schema.gen.json`). `faststore-v4` declares none: its components map and
  whitelists are not lists a port only adds lines to.
- **The build is green, or a person looks.** With nothing left to port, code runs `<pm> run build` on the batch's
  branch, or on the target's when no batch holds work (after a merge), then every gate, in order, unless all of them
  were already seen passing on that tree. Green is exit 0 on that very commit with files written, and every gate passing; a build that wrote
  nothing gives no verdict, and a failing gate is red like the build. A red one goes to `builder` with its log, three
  times at most, and a fix that drops a ported file is red too. Twice no verdict (an install that fails) is a
  question, not the builder's work.
- **One PR per batch.** With nothing left and the build and gates green, the batch (`parity/port-<n>-<id>`) becomes one PR to `target.branch`,
  and a person merges it: the hub's own merge refuses a batch nothing reviewed or QA'd, and the question says so.
  GitHub says that it is merged, not the answer.
- **Questions.** A component with no known source (`retry`, `from-capture`, `skip`), or with two failed attempts
  (`retry`, `skip`). The others go on; the PR waits for all of them.
- **Limits.** Each dispatch has its own, and all of them together `budget.porting` `{usd, turns, dispatches}`
  (80, 2400, 60 when absent; provisional; none when the contract has a total, `budget.maxUsd`), and `budget.tokens`. A dispatch nobody can price counts as its whole
  ceiling. At a limit it asks; `retry` allows as much again.
- **Killed.** The next start closes what was running as `lost`, which is no attempt, and goes on in the same
  checkout.

### A whole migration's loop (`src/hub/run-loop.ts`)

```bash
parity loop run               # what the run router would do next; starts nothing
parity loop run --run         # do it, page after page
```

Experimental, and nothing starts it on its own. It holds the run's lease (`.parity/run-loop.lock`, for as long
as its process lives), asks `runRoute()` (`src/hub/run-router.ts`), carries the answer out, writes it down and
asks again. One answer at a time: run a page's loop, move the phase, park a question, wait, or stop.

- **Pages.** In the loop phases (`triage`, `fix`, `parity`), one page at a time: the active milestone's pages,
  then the other milestones', then the rest of the plan by kind (`home`, `plp`, `pdp`, the rest). A page is
  closed when its loop stopped at its target, or the plan says `done` or `skipped`. A page whose loop ended on a
  question waits for that answer while the next page runs. Two failed loops of one page in a row ask a person.
  An empty plan, or one wholly outside the routes, is a question and never a finished run.
- **A page at its target is written `done`.** When a page's loop stopped at its target and its newest
  measurement on record shows it (the score its loop stops on, at or above the page's milestone or contract
  target), the run loop sets that row `done` in `migration-plan.json` under the plan's lock, with `closed`
  (score, target, the run that measured it, the page loop, the run loop): nothing else of the plan is written.
  `currentPage` moves to the next open page; the milestone stays until it is verified. Then `page-closed`. A
  loop that says target with no measurement to show it is a question, never a `done`.
- **The round's verification.** When every page of the active milestone in scope is closed (before any page of
  another milestone), and at the end of the pages, the run runs `verifyRound` (`src/hub/round-hunt.ts`) over
  the active milestone, or the whole plan with none, and reads `nextAfterVerification` from its `verify-end`
  and its round's `hunt-end`, once its `round-summary` is written too. `advance` moves `activeMilestone` to the
  next milestone with a page open, in the owner's order, and `round` with it (`milestone-change {reason:
  "verified"}`); with none, to `null` when pages outside the milestones are open (worked, then verified as the
  site); with nothing open, the phase goes to `go-live`, or `stack-review` when `budget.stackPrs`. `round`
  reopens each `done` page it sent back (by the closing run's reading when it fell, by the cards otherwise:
  `closed.reopened.cards`), then writes `round-start {round, pages}` and `round`: those pages' loops from before
  it are the last round's, so each runs again. `ask` parks `run: verification r<round>`, which only `advance`
  (accept the round as it is) or `stop` answers. The verification is found by round number and milestone, and
  `round` only moves forward, so an older round's never answers for a new one. A try killed halfway (no
  summary), or one that measured nothing, is never a pass: it runs once more, and two in a row park
  `run: verification`.
- **A `done` page that falls is reopened.** When a run newer than the one in `closed` measures the page below
  its target (a merge for another page moved a shared component), the row goes back to its status before
  `done`, `closed.reopened` names that run, `page-reopened` is written, and the page's loop runs again on that
  measurement. A `done` a person set has no `closed`: it is a decision, and is not reopened, by a measurement or
  by the verification's cards; a measurement below target is said next to it in the verification's reason, and
  it is not counted at target.
- **Discovery.** It waits, and asks nobody, until the owner confirms the run contract in the hub ("Contrato da
  execução"): discovery spends the budget the contract states. Then it runs `runDiscovery` (`src/hub/discovery.ts`)
  and reads its `discovery-end`: `discovered` moves the phase to `reconcile`; `waiting` waits for the question it
  parked, and runs discovery again once it is answered; a failure runs it once more, and two in a row park
  `run: discovery`, which only `retry` goes on from. A discovery killed before its end left none, so it runs
  again. Only this visit's ends count: setting the phase back to `discovery` starts it over.
- **Plan and target repository.** `reconcile` and `repo-setup` are steps the same way: `reconcile` runs
  `runPlan` once the inventory is there (`plan-end`, `planned` moves to `repo-setup`), and `repo-setup` runs `runTargetRepo`
  (`target-repo-end`, `ready` moves to `template-bootstrap`, or to `framework-upgrade` when `state.kind` is
  `framework-upgrade`). The same rules hold: the contract first, a parked question waited on by its id, two
  failures in a row ask a person. Each step runs on the organization's credentials when people sign in; with no
  GitHub credential the step fails with the reason. `client-notes` is a step too (docs/hub.md, "The
  client-notes phase"), and a client's note stays a proposal only a person turns into a decision.
- **Porting by slices (#1078).** A run enters `porting` for one slice at a time: the shared components and the first
  page (the active milestone's, else home), then the pages of one kind (product, listing, search), then the rest;
  a milestone's pages come before the site's. Each slice is a batch and a PR of its own; once it is merged and
  builds, `content`, `catalog` and `nav-strategy` run again (what they did already is not repeated) and its pages
  go through their loop, and only then does the next page send the run back to `porting`. The record is the
  `phase-change` into `porting` with `slice: [paths]` (`src/hub/slices.ts`): there is no second plan. A run that
  entered porting without it, or whose pair has a transpiler, keeps the old order: the milestone at once.
- **Porting and the green build.** `porting` and `build-green` run `runPorting` (`src/hub/porting.ts`), after the
  preflight, and read its `porting-end` (only this visit's): `stop/ported` moves `porting` to `build-green`; in
  `build-green` the same loop builds the target at its head, and `ported` there parks `run: phase build-green` for
  a person to name the fork, `content` or `framework-upgrade` (never guessed). `waiting` waits on the questions it
  left open (`questions` on its end) and its own (`porting: ...`), and runs it again once one is answered after it
  ended. `paused/usage-limit` waits until its `resetAt`, or the probe, as a page loop does. `failed`, `stuck` and
  any other `paused` count as failures: two in a row park `run: porting`, which only `retry` goes on from. A
  shutdown (`paused/stopped`) or a kill goes on from the record. `stop/owner` stops the run until porting's own
  question is answered again.
- **Template bootstrap.** `template-bootstrap` runs `runTemplateBootstrap` (`src/hub/template-bootstrap.ts`,
  `template-end`). In a worktree of its own it copies the target's template (`bootstrap.template` in
  `src/migrate/targets/index.ts`, its current default branch) and the starter theme the capture wrote (to
  `bootstrap.themeAt`), commits, and fast-forwards `target.branch` with a plain push; then it records
  `conventions.packageManager` from the template's lockfile. It never writes the default branch: when
  `target.branch` is the default branch it pushes `parity/template-bootstrap`, opens a PR into it and waits for a
  person to merge it. Some templates are private repositories: the GitHub credential the run uses (the
  organization's, or the machine's login without sign-in) needs read access to the template's contents, checked
  before the copy, and the failure names the repository to grant. A branch that already holds code (anything but a README, a licence, `.github`, git files)
  is `adopted` as it is, and the end says what it found. A pair with a transpiler (`deco-fresh` →
  `tanstack-deco`) is `skipped`: `deco-migrate` scaffolds it. Then the phase's second step, `runConventions` (`src/hub/conventions.ts`,
  `conventions-end`): `scout` with `find-conventions` on a worktree of `target.branch`, its answer read with zod
  (files read, `rules`, `gates`, `packageManager`), recorded only where nothing is. No file, no rule or no gate
  is a failure. With both steps through, the phase moves to `workflows`.
- **Workflows, the transpiler and the script.** `workflows` runs `runWorkflows` (`workflows-end`, `done`),
  `transpile` runs the pick, `runTranspile` (`transpile-end`, `transpiled` or `none`), and `migrate-script` runs
  the transpiler. Both work on the migration branch ([hub.md](hub.md#workflows-and-previews)). The order depends
  on the pair (`transpilerFor` in `src/migrate/targets/index.ts`). A pair without a transpiler goes `workflows`
  → `transpile` (which records `none`) → `porting`. A pair with one (`deco-fresh` → `tanstack-deco`) has no
  target tree before the transpiler ran, so its `workflows` and `transpile` visits run no step, and
  `migrate-script` runs the transpiler, then `scaffold` (`runScaffold`, `src/hub/scaffold.ts`, `scaffold-end`),
  then `conventions` (skipped in `template-bootstrap` for that pair), then `workflows`, then moves to `build-green`.
  `scaffold` is the "Post-`deco-migrate` checklist" of `phases/porting.md`: code writes `public/_headers`
  (`/assets/*` immutable) and tells which other item is there at all; one `builder` dispatch renames a `Deco` theme
  block to `Theme`, flattens the Google Fonts loader, and makes the costly scaffolded workflows opt-in when Actions
  is on; the rename and the workflow edits are checked on disk. Every item ends as a `decision` event
  (`surface: "scaffold"`, `done` or `not-needed`, with why); one nobody did fails the step by name. It runs once:
  a done `scaffold` counts on every later visit, as a transpiler that went through does. A pair nobody recorded runs the pick, which fails with the reason
  instead of going to porting. A transpiler that went through is never run again, even when the run comes back to
  `migrate-script`. Each step that writes asks the preflight first, which refuses a GitHub credential that says it
  has no `workflow` scope (the template copy and the transpiler's output carry workflow files).
- **Navigation strategy.** `nav-strategy` runs `runNavStrategy` (`src/hub/nav-strategy.ts`, `nav-strategy-end`):
  by default (`autonomy.contract.navigation: "as-source"`) each route keeps what production does. `parity nav-modes`
  measures it (`qa/nav-strategy/measured.json`), what the owner recorded wins, and a route nothing could tell is
  asked in one parked question (`spa`, `reload`, or `/a=spa, /b=reload`), never guessed. One word covers the routes
  that question lists (`routes`); the ones left, or too many to list, are asked next, and every answer is kept. The plan step already takes
  this measurement and records it, so the first porters have it: a route with a reading is not clicked again here,
  and a failed measurement does not fail the plan (`plan-end` carries `navigation {recorded, left, reason?}`).
  `spa-strategist` is then
  asked only for links: a plain `<a>` to a `spa` route, and a client-side link to a `reload` route. With `"decide"`,
  or with no production URL (the end's `reason` says so),
  `spa-strategist`, on a worktree of `target.branch`, decides `spa` or `reload` for every plan page in scope. A
  missing, repeated, unknown or out-of-scope route is a failure and records nothing. The decision is `navigation
  {mode, reason}` on the page's row of `migration-plan.json`; a row that has one keeps it, and a re-capture carries
  it. The files whose links have to change become one card per page that shows them, and a catch-all
  that answers 200 becomes one too (`qa/nav-strategy/findings.json`, `parity qa file`), so the candidate URL has to
  be recorded. The page loops fix them. A later visit (the plan grew) keeps the findings of the cards still open in
  that file; a file one of them holds stays on that card, with the new routes added. The end lists the routes whose
  links were looked at (`checked`): a route added later gets that look too, also when its mode is already recorded,
  and an end from before the list was kept costs one more look when the source's navigation is kept (`as-source`)
  and a production URL is recorded; otherwise that end counts as a look, and a route added since is looked at only
  when its mode is not recorded. A choice the agent leaves to
  the owner is parked, each one once and five at most, and the agent gets every answer; the same question again is
  a failure. A plan with one
  route is `skipped`. Then the phase moves to `triage`.
- **Go-live.** `go-live` runs three steps in order, each read from its own end. First `runGoLiveSources`
  (`src/hub/go-live-sources.ts`: drift, the benchmark, the QA sweep, the automated scenarios; `golive-sources-start` / `-end` / `-error`
  under `g<round>`), read by `nextAfterGoLiveSources`: `advance` goes on; `round` reopens the `done` pages its cards
  are on and opens the next round on them, as a verification's does, and the phase goes back to `fix` (the round
  is verified again before go-live); `ask` waits on a question a source parked itself (the drift's files no
  component is built from: `ported` or `deferred` moves `reconciledTo`) and reads the sources again once it is
  answered, and otherwise parks `run: go-live r<round>`: `retry` reads them again, `advance` accepts the round as
  it is (readiness still judges every item), `stop`. A try that ended nothing (killed, or a source that could
  not judge) runs once more; two in a row park that question. Then the run's one `runPerfOptimization`
  (`perf-opt-end`; a try that could not end it is `inconclusive`, two in a row park `run: perf-optimization`);
  any final status goes on, `unmeasured` included. Then `runGoLive` (`golive-end`): `done` moves to `done`;
  with a migration that lands on the default branch it opens no PR; `waiting` waits on the hand-over's questions (deploy, Actions, DNS) and runs the gate again once one is
  answered; with all of them answered and the cutover items still not passing it parks `run: go-live cutover`
  (record them with `parity qa checklist record`, then `retry`); a hand-over answered anything but `done` stops
  the run; `not-ready`, `inconclusive` and `failed` run once more, then park `run: go-live`. A candidate on
  `localhost` parks `run: go-live candidate` before any of it: nothing times a dev server.
- **Preflight.** Before a page loop (or a step) writes to the target, the loop asks `targetPreflight`: a run that
  would write to an unprotected default branch, or that cannot tell, parks `run: preflight` and waits; it is
  asked again at the next write, and never passes on a refusal.
- **The pages of a live-only run into decofiles.** When the target keeps its content as decofiles
  (`faststore-deco-file`) and there is no source repository, the `content` step writes the pages. With the section keys
  decided before porting (`sectionKeys`, a live VTEX IO store) it writes them from the capture
  ([hub.md](hub.md)). Without them the components are in the target under their own names, and it composes each page
  from what the porters saved, in the plan's order: `.deco/blocks/<Section>-<page slug>.json`, else
  `<Section>.json`, else the section alone when `.deco/index.ts` registers it. The header, the footer and what only
  opens on a click are on no page's list. A page file that exists keeps all it has, and only the missing sections go
  in; one still as the template brought it is replaced. Every product of the plan is one file (`/:slug/p`). A porter
  saves its block (`content_block` in its brief) and never writes a `pages-*.json`. A component not ported, or
  registered nowhere, is an item of `content-open.json`; each slice composes again, a closed page too while it has
  such an item. A second run commits nothing, and no page composed is `unsourced`, with why.
- **Phases with no code yet.** `framework-upgrade`, `catalog` and `stack-review` are
  parked as a hard-stop naming the phase and its file under `skills/migration-orchestrator/phases/`. The person does the
  work and answers with the next phase (where the phase machine forks, both are offered); the loop then writes
  `phase` and a `phase-change`. An answer from before the run entered the phase does not count.
- **The record is the state.** The page loops' `page-loop-start` / `page-loop-end`, the questions and the
  phase are all it reads, so a killed loop goes on where its record stops. The same decision on an unchanged
  record is not carried out again: the loop parks `run: loop` and ends `stuck`.
- **The usage limit.** A page loop that ends on the account's limit does not end the run: it waits, holding the
  lease, until the reset time the refusal gave (the pool's earliest free account included, else an open
  usage-limit halt's), or with none, 30 minutes after that loop ended, when the next page loop is the probe. It
  writes `run-loop-wait {for: "limit", until}` once per wait, for the screens. Killed while waiting, the next
  start finds the same time in the same record. Twelve page loops in a row on the limit park `run: limit`, and
  only `retry` goes on. A page loop that lost its page's lease counts as a failed one (two in a row ask a
  person); one stopped by a shutdown stops this loop too, and is run again by the next start.
- **From the hub.** With sign-in, an admin starts and pauses it on the migration's overview, in the hub's process
  ([hub.md](hub.md#starting-the-run-in-the-hub-965-e)). It does not run beside a plugin session that conducts the
  same migration, nor the other way round.
- **What it does not do yet.** Merge (a person, as in the page loop).

#### Taking over a run the plugin started

The plugin and the run loop share `migration.json`, `migration-plan.json`, `events.jsonl` and
`questions.jsonl`, so `parity loop run --run` (or the hub's start) goes on from a `.parity/` the plugin wrote,
without a converter: it reads the plugin's records where they are, and rewrites none of them.

- **The contract holds.** One the plugin confirmed (`autonomy.mode: "autonomous"`, `autonomy.confirmedAt`) is
  not asked again. The settings younger than it read as their documented defaults: `scope.navigation` and
  `scope.rendering` keep the source's (`as-source`); the budgets are what the plugin wrote.
- **Work on record is not done again.** The phase goes on where `phase` says: a run confirmed at the end of
  discovery starts with the plan, not with scout. Porting skips every `done` component and ports `pending` and
  `partial` ones (half-wired is not finished). The fix loop works the plugin's queue in place: no new triage, a
  PR's recorded gates are not asked again, `done` and `deferred` cards stay, a page the plugin closed is not run
  again, and `golden/` is the recording the gates use. The plugin's one perf optimization
  is not run a second time, once its cards are in the queue or the summary of its round (`perf.optimizeRound`) is on
  record, or the round before it says both `performance` sources (perf regression and the optimization) found nothing; taken over before that, the hub runs its own. Before go-live the sources are measured again: the plugin's
  readings are not taken as the hub's pass.
- **End the plugin's session first.** The loop ends `paused`, before it routes anything, while a plugin session
  lives in the tmux pane `pane.json` names; the plugin's main thread, in turn, dispatches nothing while the loop's
  lease is live. A pane back at its shell is no session: end Claude and run the command in the same terminal. Three
  cases are not detected, and there both would work on the same pages: a session still in its first turn, one outside
  tmux, and agents the plugin had already dispatched when the loop started.
- **What cannot be taken over is one question.**
  - A contract the plugin confirmed as `supervised` cannot be confirmed again in the hub: the run parks
    `run: contract`, naming the one command that hands it over
    (`parity state merge autonomy --json '{"mode":"autonomous"}' --dir <.parity>`), then `retry`.
  - Questions still open from before the first run loop (validated or typed by hand) are listed once in
    `run: questions before the hub`, and the run goes on: no step reads their answers, so a person does or
    records what each asks, and answers it so it leaves the list.
  - A phase the run does not know parks `run: phase <name>`; the verification sources an older plugin saved
    as phases (`parity`, `performance`, `benchmark`, `qa-sweep`, `source-drift`) fold into the fix loop.

### Re-capturing does not revert decisions

`buildMigrationPlan` writes every row `pending`, because the capture is all it knows. Running
`parity capture` again therefore **would** wipe every recorded decision — and with the plan
committed, that wipe lands as a diff nobody wrote.

`capture` now merges instead: the fresh capture owns the row *set*, the previous plan owns the
*decisions*. It prints how many were carried, and warns by name when a component that had a
decision is no longer in the capture — a decision disappearing should never be silent.

Copying the plan between directories has the same hazard, so use the merge instead of `cp`:

```bash
parity plan merge <migrate output dir> --dir <target>/.parity
```

### Recording whether the next migration will be cheaper

Two numbers the plan cannot derive from component statuses, and that decide
whether a multi-store rollout actually gets cheaper:

```bash
parity plan set-provenance <name> library|built   # where the shipped component came from
parity plan touch <page>                          # one human intervention on that page
```

`set-status` takes `--create global|page` for the case where the capture never
found a component that exists. Detection is heuristic and can miss: a
zero-height overlay `<header>` with absolutely-positioned children was dropped
by an area filter on a real migration, leaving a plan with a `footer` row and no
`header` row — so the one global whose difference was deliberate and permanent
was the one component the plan could not record a decision about. A created row
carries `origin: "manual"`, keeping it visible that somebody added it rather
than the capture observing it. Without the flag a name that matches nothing
still fails, so a typo cannot invent a row.

`set-provenance` marks a component as reused from the shared target template
(`library`) or written for this migration (`built`). Rollouts are priced on
store N costing less than store N-1, and reuse is the only mechanism that
delivers that; unrecorded, "the next one is cheaper" is an assertion nobody can
check. `parity plan status` reports the split, and counts **unrecorded**
separately from `built` — "nobody said" is not evidence of either.

`touch` counts one occasion where a person had to point at a defect the tooling
did not surface. One real page took fourteen. It is deliberately a counter and
not a log: the plan is committed and the magnitude is the signal. Only the
user's findings count — padding it with the tool's own output destroys exactly
the thing it measures.

### `parity plan status` — the inventory

```bash
parity plan status --dir <target>/.parity      # human-readable
parity plan status --dir <target>/.parity --json
```

Prints what is settled (components needing no further work), what remains
(`pending` + `partial`, with scope/origin), and which pages are awaiting CMS
content. `as-is` and `upgrade` are reported on their own lines rather than folded
into "settled": "we tolerated a difference" and "we did it better" are the two
lines a stakeholder asks about, and both look identical to a visual diff. **Read this before triaging.** Without a plan there is no record of what
is missing, so a survey silently reports zero missing components and degenerates
into a lint pass over whatever the repo happens to contain — filing polish issues
(CSS tokens, bundle size, analytics) while unbuilt components and unpublished
pages go unreported.

`source-only` components also join the lean artifact as **synthetic** entries
(empty capture, flagged in the component's README and prompt row) so an agent
reading only the capture still sees them and ports them from the source code.

## VTEX IO stores (block tree)

When the site is a VTEX IO storefront, `capture` reads the store's **real
declarative block tree** from `window.__RUNTIME__` (the render-runtime
serialized into the page) **on every captured page** (home + PLP + PDP +
institutional), merging them by treePath — so the whole store's content is
captured, not just the home page. It writes:

- `blocks.json` — every block instance (treePath, block id, resolved component,
  parent) from the runtime, **including each block's `props` — the CMS content
  the merchant registered** (banner images, texts, links, shelf config, …). This
  captures the storefront's actual content, not just its structure. Image
  references in props are **resolved to absolute URLs** (VTEX stores use
  site-relative pointers like `/arquivos/ids/…` and `/img/…`).
- `content-assets.json` + `assets/content/` — the content images from block
  props, **downloaded** locally with a `url → local file` map (so the migration
  ships the store's actual content imagery).
- `component-map.json` — each unique block id → a FastStore component with a
  confidence hint (e.g. `product-summary→ProductCard`, `flex-layout.row→
  FlexLayout`, `rich-text→RichText`). Unknown/`custom.*` blocks get
  `strategy: "custom-component"` (build from the captured DOM/CSS/assets).

Layout slots (`$before_*`/`$around_*`) are dropped. The map is deterministic and
additive — DOM capture still runs and remains the target-agnostic fallback.

## Relationship to `extract`

`capture` reuses `extract`'s capture primitives (`detectComponents`,
`extractComponent`, `section-capture`) and adds the theme phase, the Tailwind
IR, interaction/e2e capture, page classification, resume, and the target
playbook. `extract` stays the lower-level, single-snapshot command.
